// 助手的一问一答：AI 说要查什么 → App 查好发回去 → 再查或者回答。和界面、网络无关（ask 从外面传进来），好测。
//   · 最多查 MAX_LOOKS 轮，超时（SLOW_MS）或最后一轮会告诉它「直接回答」。
//   · 回答里只有字和代号，数字由 fill.ts 填；有一句不对就让它重来一次，还不对就**整句不要**，绝不把没来源的数给用户看。
//   · 查到的东西跟着那一句话存进对话里，追问「81%？？」时它看得见刚才的数；只留最近 DATA_TURNS 句的。
import { fill, textOf, userNumbers, type FillCtx, type Part } from './fill'
import { stampOf } from './stamp'
import { lookLabel, runLooks, type Look, type LookCtx } from './lookup'
import { HELP, type ChatMsg } from './prompt'
import { parseIntent, type Intent } from './protocol'
import { md, rangeText, type Fact, type Registry } from './registry'

export const MAX_LOOKS = 4
export const SLOW_MS = 30_000
export const DATA_TURNS = 2
/** 服务端一次最多收 96KB（supabase/functions/assistant 的 MAX_BODY_BYTES），留一点余量 */
export const MAX_BYTES = 88 * 1024

/** 存在对话里的一条；data = 这一句查到的东西（发出去时接在这句话后面） */
export interface Turn extends ChatMsg {
  data?: string
  /** 查的是第几份账本（Registry.epoch） */
  epoch?: number
  /** 助手那一条：代号填好之后用户看到的话 */
  shown?: string
}

type Ask = (stage: 'intent' | 'analysis', msgs: ChatMsg[]) => Promise<{ content: string }>

export interface RunResult {
  intent: Intent | null
  /** 存进对话历史的两条（intent 为 null 时没有） */
  turns: Turn[]
  /** 填好的话：字和一个个可以点的数 */
  parts: Part[]
  text: string
  looks: Look[]
  /** 登记表连同这一问新查的；intent 为 null 时不要用 */
  facts: Registry
}

const bytes = (m: readonly ChatMsg[]) => new TextEncoder().encode(JSON.stringify(m)).length

/** 历史 → 要发的话：只有最近 DATA_TURNS 句带着查到的东西 */
export function historyOf(turns: readonly Turn[], keep = DATA_TURNS): ChatMsg[] {
  const withData = turns.flatMap((t, i) => (t.data ? [i] : [])).slice(keep ? -keep : turns.length)
  return turns.map((t, i) => ({ role: t.role, content: t.data && withData.includes(i) ? `${t.content}\n\n【App 为这句话查到的】${t.data}` : t.shown ? `${t.content}\n\n【填好后用户看到的】${t.shown}` : t.content }))
}

/** 装不下时：先丢以前几句查到的，再丢这一句里最早查到的 */
function fit(system: ChatMsg, turns: readonly Turn[], cur: readonly ChatMsg[]): ChatMsg[] {
  for (let keep = DATA_TURNS; keep >= 0; keep--) {
    const m = [system, ...historyOf(turns, keep), ...cur]
    if (bytes(m) <= MAX_BYTES) return m
  }
  const c = cur.map((m) => ({ ...m }))
  // 历史全丢了还装不下：从最早查到的开始略去；最后一条也太长就一起略去，宁可让它重查，也不发一个会被服务端拒掉的请求
  for (let i = 1; i < c.length && bytes([system, ...c]) > MAX_BYTES; i++) if (c[i].role === 'user') c[i].content = '（这一轮的结果太长，已略去，需要就再查）'
  return [system, ...c]
}

interface TurnOpts {
  ask: Ask
  system: string
  turns: readonly Turn[]
  msg: string
  look: LookCtx
  onLook?: (label: string) => void
  now?: () => number
  /** 关了弹层、切了里外、点了新对话：到此为止，不再发请求、不再登记 */
  stopped?: () => boolean
}

/** 一问一答。登记在副本上，回答了才由调用方把 facts 换上去 */
export async function runTurn(o0: TurnOpts): Promise<RunResult> {
  const reg = o0.look.facts.fork()
  const o = { ...o0, look: { ...o0.look, facts: reg } }
  const now = o.now ?? (() => Date.now())
  const t0 = now()
  const system: ChatMsg = { role: 'system', content: o.system }
  // 账本变过（记了新账、别的设备同步过来）：以前查的数作废，要用得重新查
  reg.expire(stampOf(o.look))
  const turns = o.turns.map((t) => ((t.data || t.shown) && (t.epoch ?? 0) !== reg.epoch ? { ...t, data: undefined, shown: t.shown && `${t.shown}（账本后来有变化，这些数和代号都作废了，要用重新查）` } : t))
  // 用户说的数也登记：要算、要复述都用代号，显示成「你说的231」，不会混成账本里的数
  const mine = userNumbers(o.msg)
  const uf = mine.map((x) => reg.add({ kind: 'calc', name: '', names: [], side: 'user', main: { n: parseFloat(x), unit: x.endsWith('%') ? '%' : '', text: x, json: x } }))
  const cur: ChatMsg[] = [{ role: 'user', content: uf.length ? `${o.msg}\n（这句话里的数的代号：${uf.map((f) => `${f.key}=${f.main.text}`).join('，')}）` : o.msg }]
  const firstFact = reg.list.length
  const data: object[] = []
  const looks: Look[] = []
  let rounds = 0
  let blank = false
  let fixed = false
  const none: RunResult = { intent: null, turns: [], parts: [], text: '', looks, facts: reg }
  for (;;) {
    const r = await o.ask(rounds || fixed ? 'analysis' : 'intent', fit(system, turns, cur))
    if (o.stopped?.()) return none
    const it = parseIntent(r.content, o.look.todayYmd)
    if (!it) {
      // JSON 模式偶尔回空的、截断的：再要一次，还不行就算了
      if (blank) return none
      blank = true
      cur.push({ role: 'assistant', content: r.content.slice(0, 200) || '（空）' }, { role: 'user', content: '【App】没收到完整的 json，请重新回一个 json 对象，说短一点。' })
      continue
    }
    const stuck = it.looks.length > 0 && rounds >= MAX_LOOKS + (fixed ? 1 : 0)
    if (it.looks.length && !stuck) {
      o.onLook?.([...new Set(it.looks.filter((l) => l.do !== 'calc' || it.looks.length === 1).map(lookLabel))].slice(0, 2).join('，'))
      const res = runLooks(it.looks, o.look)
      rounds++
      looks.push(...it.looks)
      data.push(...it.looks.map((l, i) => ({ 查: l, 结果: res[i] })))
      const last = rounds >= MAX_LOOKS || now() - t0 > SLOW_MS
      cur.push({ role: 'assistant', content: JSON.stringify({ look: it.looks }) }, { role: 'user', content: `【App 查到的】${JSON.stringify(res)}${last ? '\n不要再查了，用已经查到的直接回答（数字放代号）。' : ''}` })
      if (last) rounds = Math.max(rounds, MAX_LOOKS)
      continue
    }
    const cards = it.actions.some((a) => a.op === 'new' || a.op === 'replace' || a.op === 'meter')
    // 可以自己写的数只有两种：解释功能时「功能说明」里的例子、记账卡片那句里用户刚说的数（卡片上本来就写着）
    const explain = !cards && !looks.length && !/\{[au]\d/.test(it.reply)
    const ctx: FillCtx = { facts: reg, todayYmd: o.look.todayYmd, catNames: o.look.cats.map((x) => x.name), accNames: o.look.accounts.flatMap((a) => [a.name, ...a.name.split('/').map((x) => x.trim())]).filter(Boolean), free: cards ? { mode: 'card', numbers: mine } : explain ? { mode: 'explain', help: HELP } : undefined }
    const problems = fill(it.reply, ctx).problems
    if (problems.length && !fixed && !cards && !stuck) {
      fixed = true
      cur.push({ role: 'assistant', content: r.content }, { role: 'user', content: `【App 核对】这几句不对：\n${problems.join('\n')}\n改好重新回答用户刚才那句：数字一律放代号，没有的数用 calc 算或者再查。用户没看到你上一版，别提核对、更正这回事。` })
      continue
    }
    const ok = fill(it.reply, ctx, true)
    // 整段都不能用：直接把查到的数列给用户，不让他白等
    const left = textOf(ok.parts) || it.actions.length ? ok.parts : plainFacts(reg.list.slice(firstFact))
    const parts: Part[] = left.length || !it.reply ? left : ['未能核对，请换个问法。']
    const text = textOf(parts)
    if (!text && !it.actions.length) return none
    return {
      intent: it, parts, text, looks, facts: reg,
      turns: [
        { role: 'user', content: cur[0].content, epoch: reg.epoch, ...(data.length ? { data: JSON.stringify(data).slice(0, 14000) } : {}) },
        { role: 'assistant', content: JSON.stringify({ reply: it.reply, actions: it.actions }), epoch: reg.epoch, ...(text ? { shown: text } : {}) },
      ],
    }
  }
}

/** AI 的话一句都不能用时：App 自己把查到的几个合计列出来 */
function plainFacts(fs: readonly Fact[]): Part[] {
  const real = fs.filter((f) => f.side !== 'user')
  const groups = real.filter((f) => f.kind !== 'item' && f.name !== '算出来')
  // 只查了明细的（「最大一笔」）就列明细
  const top = (groups.length ? groups : real).slice(0, 6)
  return top.length ? ['查到的：', ...top.flatMap((f): Part[] => ['\n', { text: `${f.range ? `${rangeText(f.range)} ` : f.date ? `${md(f.date)} ` : ''}${f.name}${f.main.text}${f.note ? `（${f.note}）` : ''}`, key: f.key }])] : []
}
