// 助手的一问一答：AI 说要查什么 → App 查好发回去 → 再查或者回答。和界面、网络无关（ask 从外面传进来），好测。
//   · 最多查 MAX_LOOKS 轮，超时（SLOW_MS）或最后一轮会告诉它「直接回答」。
//   · 回答里的钱和百分比先过 check.unverified：对不上就让它重来一次；还对不上，把那几个数标给用户看，不悄悄放过。
//   · 查到的东西跟着那一句话存进对话里，追问「81%？？」时它看得见刚才的数；只留最近 DATA_TURNS 句的。
import { unverified } from './check'
import { lookLabel, runLooks, type Look, type LookCtx } from './lookup'
import { parseIntent, type Intent } from './protocol'
import type { ChatMsg } from './prompt'

export const MAX_LOOKS = 4
export const SLOW_MS = 30_000
export const DATA_TURNS = 2
/** 服务端一次最多收 96KB（supabase/functions/assistant 的 MAX_BODY_BYTES），留一点余量 */
export const MAX_BYTES = 88 * 1024

/** 存在对话里的一条；data = 这一句查到的东西（发出去时接在这句话后面） */
export interface Turn extends ChatMsg {
  data?: string
}

type Ask = (stage: 'intent' | 'analysis', msgs: ChatMsg[]) => Promise<{ content: string }>

export interface RunResult {
  intent: Intent | null
  /** 存进对话历史的两条（intent 为 null 时没有） */
  turns: Turn[]
  /** 重来过还对不上的数 */
  doubts: string[]
  looks: Look[]
}

/** 算式里的数是 AI 自己写的，不能拿来证明它自己 */
const proofOf = (s: string) => s.replace(/"(算式|expr)":"[^"]*"/g, '')

const bytes = (m: readonly ChatMsg[]) => new TextEncoder().encode(JSON.stringify(m)).length

/** 历史 → 要发的话：只有最近 DATA_TURNS 句带着查到的东西 */
export function historyOf(turns: readonly Turn[], keep = DATA_TURNS): ChatMsg[] {
  const withData = turns.flatMap((t, i) => (t.data ? [i] : [])).slice(keep ? -keep : turns.length)
  return turns.map((t, i) => ({ role: t.role, content: t.data && withData.includes(i) ? `${t.content}\n\n【App 为这句话查到的】${t.data}` : t.content }))
}

/** 装不下时：先丢以前几句查到的，再丢这一句里最早查到的 */
function fit(system: ChatMsg, turns: readonly Turn[], cur: readonly ChatMsg[]): ChatMsg[] {
  for (let keep = DATA_TURNS; keep >= 0; keep--) {
    const m = [system, ...historyOf(turns, keep), ...cur]
    if (bytes(m) <= MAX_BYTES) return m
  }
  const c = cur.map((m) => ({ ...m }))
  for (let i = 1; i < c.length - 1 && bytes([system, ...c]) > MAX_BYTES; i++) if (c[i].role === 'user') c[i].content = '（这一轮的结果太长，已略去，需要就再查）'
  return [system, ...c]
}

export async function runTurn(o: {
  ask: Ask
  system: string
  turns: readonly Turn[]
  msg: string
  look: LookCtx
  onLook?: (label: string) => void
  now?: () => number
}): Promise<RunResult> {
  const now = o.now ?? (() => Date.now())
  const t0 = now()
  const system: ChatMsg = { role: 'system', content: o.system }
  const cur: ChatMsg[] = [{ role: 'user', content: o.msg }]
  const data: object[] = []
  const looks: Look[] = []
  let rounds = 0
  let blank = false
  let fixed = false
  for (;;) {
    const r = await o.ask(rounds || fixed ? 'analysis' : 'intent', fit(system, o.turns, cur))
    const it = parseIntent(r.content, o.look.todayYmd)
    if (!it) {
      // JSON 模式偶尔回空的、截断的：再要一次，还不行就算了
      if (blank) return { intent: null, turns: [], doubts: [], looks }
      blank = true
      cur.push({ role: 'assistant', content: r.content.slice(0, 200) || '（空）' }, { role: 'user', content: '【App】没收到完整的 json，请重新回一个 json 对象，说短一点。' })
      continue
    }
    if (it.looks.length) {
      // 让它直接回答了还要查：不陪着转圈
      if (rounds >= MAX_LOOKS + (fixed ? 1 : 0)) return { intent: it.reply || it.actions.length ? it : null, turns: [], doubts: [], looks }
      o.onLook?.([...new Set(it.looks.filter((l) => l.do !== 'calc' || it.looks.length === 1).map(lookLabel))].slice(0, 2).join('，'))
      const res = runLooks(it.looks, o.look)
      rounds++
      looks.push(...it.looks)
      const got = it.looks.map((l, i) => ({ 查: l, 结果: res[i] }))
      data.push(...got)
      const last = rounds >= MAX_LOOKS || now() - t0 > SLOW_MS
      cur.push({ role: 'assistant', content: JSON.stringify({ look: it.looks }) }, { role: 'user', content: `【App 查到的】${JSON.stringify(res)}${last ? '\n不要再查了，用已经查到的直接回答。' : ''}` })
      if (last) rounds = Math.max(rounds, MAX_LOOKS)
      continue
    }
    const cards = it.actions.some((a) => a.op === 'new' || a.op === 'replace' || a.op === 'meter')
    const said = [o.msg, ...o.turns.flatMap((t) => (t.role === 'user' ? [t.content, proofOf(t.data ?? '')] : [])), proofOf(JSON.stringify(data))]
    const doubts = cards ? [] : unverified(it.reply, said)
    if (doubts.length && !fixed) {
      fixed = true
      cur.push({ role: 'assistant', content: r.content }, { role: 'user', content: `【App 核对】这几个数在查到的结果里找不到：${doubts.join('、')}。要凑的数用 calc 算，没查过的先查；说错了就改掉，重新回答用户刚才那句。用户没看到你上一版回答，别提核对、更正这回事。` })
      continue
    }
    return {
      intent: it,
      turns: [
        { role: 'user', content: o.msg, ...(data.length ? { data: JSON.stringify(data).slice(0, 12000) } : {}) },
        { role: 'assistant', content: r.content },
      ],
      doubts,
      looks,
    }
  }
}
