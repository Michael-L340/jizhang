import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { CatIcon } from './CatIcon'
import { catMapOf, catPathOf, childrenOf, lastAccountByParent } from '../lib/assistant/book'
import { catSideOf, draftProblem, draftToTx, makeDraft, ppNameOf, ppOpenCards, ppSimOf, type Draft, type DraftCtx } from '../lib/assistant/drafts'
import { prepaidCards } from '../lib/prepaid'
import { dailySeries, factsOf, ledgerLinkOf, queryOf, type Query } from '../lib/assistant/facts'
import { safeOptions, safeReply } from '../lib/assistant/guard'
import { makeMeterDraft, meterDayRow, meterDoubt, meterExisting, meterProblem, type MeterDraft } from '../lib/assistant/meterDraft'
import type { Part } from '../lib/assistant/fill'
import { sourceRows } from '../lib/assistant/source'
import { oneoffNet } from '../lib/assistant/lookup'
import { normNote } from '../lib/assistant/oneoff'
import { intentSystem } from '../lib/assistant/prompt'
import type { QueryInput } from '../lib/assistant/protocol'
import { md, rangeText, type Fact } from '../lib/assistant/registry'
import { runTurn } from '../lib/assistant/run'
import { addBubble, ensureFresh, getDraft, getMeter, newDraftKey, newMeterKey, patchBubble, pushTurns, putDraft, putMeter, remember, resetSession, touch, useAssistant, type Block } from '../lib/assistant/session'
import { fmtDateRel, fmtDateZh, nowIso, today } from '../lib/date'
import { outerBook, outerList } from '../lib/facade'
import { guessIcon } from '../lib/icons'
import { newId } from '../lib/id'
import { fmtKwh2, parseKwh, type MeterSpec } from '../lib/powerDays'
import { metersOf, numPref } from '../lib/prefs'
import { useDictation } from '../lib/voice'
import { fmtYuan, parseYuan, yuanPlain } from '../lib/money'
import { useKeyboardViewport, useRepayOpts } from '../lib/hooks'
import { AssistantError, useActiveAccounts, useStore } from '../lib/store'
import type { Account, Category, MeterDay, Transaction } from '../types'

// 只放平时真会问、问完能做决定的（用户 2026-12-16：记账的例子没用；「不仅要答得好，还要的确是实用的问题」）。
// 别的页面一眼就能看到的（最大的几笔）、太泛的（哪里能省）不放
const STARTERS = ['这个月钱都花哪了', '和上个月比，差在哪', '照这样花，月底一共多少', '白条要还多少，钱够不够', '最近两个月有哪些一次性开支']

/**
 * 记账助手（2026-11-25）：首页标题右边「助手」点开。AI 要看什么账就点单，App 在手机上查好发给它，可以来回几轮
 * （2026-12-16，lib/assistant/run.ts）；记账照旧出卡片、用户点了才存。规矩见 lib/assistant/*。
 * 只吃当前模式那本账（otxs）；外页面下 AI 的话再过一道 safeReply。切换里外时弹层自己关、对话清空。
 */
export function AssistantSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  // 没发出去的字留在外面这层：关掉再开还在
  const [text, setText] = useState('')
  // 关着的时候什么都不算：以前每一页都放着一个关着的弹层，每次账本一变就在后台把整本账算好几遍
  return open ? <OpenSheet onClose={onClose} text={text} setText={setText} /> : null
}

function OpenSheet({ onClose, text, setText }: { onClose: () => void; text: string; setText: (s: string) => void }) {
  const nav = useNavigate()
  const txs = useStore((s) => s.transactions)
  const cats = useStore((s) => s.categories)
  const fadj = useStore((s) => s.facade_adjusts)
  const mode = useStore((s) => s.mode)
  const accounts = useActiveAccounts()
  const allAccounts = useStore((s) => s.accounts)
  const byRepay = useRepayOpts()
  const otxs = useMemo(() => outerBook(txs, accounts, fadj, mode, byRepay), [txs, accounts, fadj, mode, byRepay])
  const bubbles = useAssistant((s) => s.bubbles)
  const drafts = useAssistant((s) => s.drafts)
  const meters = useAssistant((s) => s.meters)
  // 用电不分里外（用电页两边一样），直接用原始那份
  const meterDays = useStore((s) => s.meter_days)
  const prefs = useStore((s) => s.prefs)
  const meterSpecs = useMemo(() => metersOf(prefs), [prefs])
  const avgDays = numPref(prefs, 'power.avgDays')
  // 语音输入：识别出的字边说边填进输入框（原来有字就接在后面），不自动发送
  const textRef = useRef(text)
  textRef.current = text
  const taRef = useRef<HTMLTextAreaElement>(null)
  const fit = () => {
    const el = taRef.current
    if (!el) return
    el.style.height = '44px'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 120)}px`
    el.style.overflowY = el.scrollHeight > 120 ? 'auto' : 'hidden'
  }
  const voice = useDictation(
    () => textRef.current,
    (t) => {
      setText(t)
      requestAnimationFrame(fit)
    },
    (msg) => useStore.getState().showToast(msg),
  )
  const [busy, setBusy] = useState(false)
  const ctlRef = useRef<AbortController | null>(null)
  const sending = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  // 键盘弹起时整个弹层摆进键盘上面看得见的那块，输入框贴着键盘；最新的消息跟着露出来
  const kb = useKeyboardViewport(true)
  useEffect(() => {
    if (kb) requestAnimationFrame(() => listRef.current?.scrollTo({ top: listRef.current.scrollHeight }))
  }, [kb])
  const td = today()

  // 打开时：模式变了或闲了 30 分钟就先清空
  useEffect(() => {
    ensureFresh(mode)
  }, [mode])
  // 里外一切换，开着的弹层自己收场（CLAUDE.md「里外页面」第一条）
  const modeRef = useRef(mode)
  useEffect(() => {
    if (modeRef.current !== mode) {
      ctlRef.current?.abort()
      onClose()
    }
    modeRef.current = mode
  }, [mode, onClose])
  // 关掉弹层：在途的问题取消（已经记上的账不受影响）
  // 还在听的语音也作废
  const cancelVoice = useRef(voice.cancel)
  cancelVoice.current = voice.cancel
  useEffect(
    () => () => {
      ctlRef.current?.abort()
      cancelVoice.current()
    },
    [],
  )
  useEffect(() => {
    requestAnimationFrame(() => listRef.current?.scrollTo({ top: listRef.current.scrollHeight }))
  }, [bubbles])

  // 扣储值用原始流水（和记一笔页的 vtxs 一样）：otxs 已经把储值那行换成了留下的数
  const pool = useMemo(() => outerList(txs, accounts, mode), [txs, accounts, mode])
  const ctx: DraftCtx = useMemo(() => ({ cats, accounts: allAccounts, lastAcc: lastAccountByParent(otxs, cats), todayYmd: td, pool }), [cats, allAccounts, otxs, td, pool])

  const toQuery = (q: QueryInput): Query => queryOf(q, cats)

  async function send(raw: string) {
    const msg = raw.trim()
    // 用 ref 锁：busy 要等重画才生效，同一下点两次会发两遍
    if (!msg || sending.current) return
    // 语音填进来的不受输入框长度限制：说一声，不悄悄截掉后半段
    if (msg.length > MSG_MAX) return useStore.getState().showToast(`一次最多${MSG_MAX}字`)
    ensureFresh(mode)
    touch()
    // 还在听就作废：不然发出去之后晚到的字又填回输入框
    voice.cancel()
    setText('')
    requestAnimationFrame(fit)
    addBubble({ who: 'me', text: msg, blocks: [] })
    // 明确断网：马上说，不发请求、不转圈
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      addBubble({ who: 'bot', text: '未联网，助手暂不可用。', blocks: [{ kind: 'fallback' }] })
      return
    }
    const gen = useAssistant.getState().gen
    const bid = addBubble({ who: 'bot', text: '', blocks: [], waiting: true })
    remember(pool)
    const ctl = new AbortController()
    ctlRef.current = ctl
    sending.current = true
    setBusy(true)
    const alive = () => useAssistant.getState().gen === gen && !ctl.signal.aborted
    try {
      const cards = prepaidCards(pool)
      const names = (side: 'expense' | 'income') => [...new Set(ppOpenCards(ctx, side).flatMap((c) => c.parts.map((p) => ppNameOf(p.r, cats))))]
      const prepaid = { expense: names('expense'), income: names('income'), nameOf: (id: string) => { const c = cards.get(id); return c ? ppNameOf(c.r, cats) : '' } }
      const system = intentSystem({ cats, accounts: allAccounts, drafts: useAssistant.getState().drafts, meters: useAssistant.getState().meters, meterSpecs, prepaid, inner: mode === 'inner', todayYmd: td })
      const { intent, turns, parts, text: said, facts } = await runTurn({
        ask: (stage, msgs) => useStore.getState().askAssistant(stage, msgs, ctl.signal),
        system,
        turns: useAssistant.getState().turns,
        msg,
        look: { book: otxs, pool, cats, accounts: allAccounts, meterDays, meterSpecs, avgDays, todayYmd: td, facts: useAssistant.getState().facts, byRepay: byRepay !== null },
        stopped: () => !alive(),
        onLook: (label) => {
          if (alive()) patchBubble(bid, { doing: safeReply(label, mode) === label ? `正在查：${label}` : '正在查账' })
        },
      })
      if (!alive()) return
      if (intent) useAssistant.setState({ facts })
      if (!intent) {
        patchBubble(bid, { waiting: false, text: '未能理解，请换个说法。' })
        return
      }
      pushTurns(...turns)
      const blocks: Block[] = []
      const cardKeys: string[] = []
      for (const a of intent.actions) {
        if (a.op === 'new' || a.op === 'replace') {
          if (a.op === 'replace') {
            const old = getDraft(a.id)
            if (!old || old.status !== 'pending') continue // 已经记上的卡片，对话改不了
            putDraft({ ...old, status: 'void' })
          }
          const d = makeDraft(a.draft, ctx, newDraftKey(), newId())
          putDraft(d)
          cardKeys.push(d.key)
        } else if (a.op === 'meter') {
          if (a.m.id) {
            const old = getMeter(a.m.id)
            if (old && old.status === 'pending') putMeter({ ...old, status: 'void' })
          }
          const m = makeMeterDraft(a.m, meterSpecs, newMeterKey(), td)
          putMeter(m)
          cardKeys.push(m.key)
        } else if (a.op === 'query') blocks.push({ kind: 'query', q: toQuery(a.q), chart: a.q.chart })
        else if (a.op === 'oneoff') blocks.push({ kind: 'oneoff', from: a.from, to: a.to })
        else if (a.op === 'ask') {
          const options = safeOptions(a.options, mode)
          if (options.length) blocks.push({ kind: 'ask', options })
        }
      }
      if (cardKeys.length) blocks.unshift({ kind: 'cards', keys: cardKeys })
      const safe = safeReply(said, mode)
      patchBubble(bid, { waiting: false, text: safe, parts: safe === said ? parts : undefined, blocks })
    } catch (e) {
      if (useAssistant.getState().gen !== gen) return
      const k = e instanceof AssistantError ? e.kind : 'upstream'
      const say = ctl.signal.aborted && k === 'network' ? '已停止。' : k === 'timeout' ? '响应超时。' : k === 'network' ? '连接失败。' : k === 'auth' ? '登录已过期，请重新登录。' : k === 'busy' ? '助手暂不可用，请稍后重试。' : '出错了，请重试。'
      patchBubble(bid, { waiting: false, text: say, blocks: k === 'timeout' || k === 'network' ? [{ kind: 'fallback' }] : [] })
    } finally {
      if (ctlRef.current === ctl) ctlRef.current = null
      sending.current = false
      setBusy(false)
    }
  }

  async function save(key: string) {
    const d = getDraft(key)
    // 同步锁：第一下就把卡片标成「保存中」，双击、回车都进不来；流水 id 建卡时就定了，不会变两条
    if (!d || d.status !== 'pending' || draftProblem(d, ctx)) return
    putDraft({ ...d, status: 'saving' })
    const ok = await useStore.getState().addTx(draftToTx(d, allAccounts, nowIso()))
    const cur = getDraft(key)
    if (cur) putDraft({ ...cur, status: ok ? 'saved' : 'pending' })
    touch()
  }

  // 用电：同样先锁成「保存中」；id 由表和日期推出，再点一次是同一行（这天记过的就是改成新的数）
  async function saveMeter(key: string) {
    const m = getMeter(key)
    if (!m || m.status !== 'pending' || meterProblem(m, meterSpecs, td)) return
    const row = meterDayRow(m, useStore.getState().meter_days, nowIso())
    if (!row) return
    putMeter({ ...m, status: 'saving' })
    const ok = await useStore.getState().saveMeterDay(row)
    const cur = getMeter(key)
    if (cur) putMeter({ ...cur, status: ok ? 'saved' : 'pending' })
    touch()
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center" style={kb ? { top: kb.top, height: kb.height, bottom: 'auto' } : undefined} onClick={onClose}>
      <div className="absolute inset-0 bg-black/35" />
      <div className="relative w-full max-w-[430px] bg-card rounded-t-2xl h-[86dvh] flex flex-col" style={kb ? { height: Math.max(kb.height - 24, 200) } : undefined} onClick={(e) => e.stopPropagation()}>
        <div className="shrink-0 pt-2 pb-2 px-4 border-b border-line">
          <div className="mx-auto h-1 w-10 rounded-full bg-line" />
          <div className="flex items-center justify-between pt-2">
            <span className="text-base font-semibold">记账助手</span>
            {bubbles.length ? (
              <button
                type="button"
                className="text-xs text-muted border border-line rounded-full px-2.5 py-1"
                onClick={() => {
                  ctlRef.current?.abort()
                  resetSession(mode)
                }}
              >
                新对话
              </button>
            ) : null}
          </div>
        </div>
        <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3 flex flex-col gap-2.5">
          {bubbles.length === 0 ? (
            <div className="text-sm text-muted leading-relaxed">
              一句话记账，或查询账本。
              <div className="flex flex-wrap gap-1.5 mt-2">
                {STARTERS.map((s) => (
                  <button key={s} type="button" className="chip" style={{ padding: '6px 11px', fontSize: 13 }} onClick={() => void send(s)}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {bubbles.map((b) =>
            b.who === 'me' ? (
              <div key={b.id} className="self-end max-w-[80%] rounded-2xl rounded-br-md bg-brand-soft border border-brand/30 px-3.5 py-2 text-[15px] whitespace-pre-wrap break-words">
                {b.text}
              </div>
            ) : (
              <div key={b.id} className="self-start w-[94%] rounded-2xl rounded-bl-md bg-bg px-3.5 py-2.5 text-[15px] leading-relaxed">
                {b.parts ? <Said parts={b.parts} pool={pool} cats={cats} accounts={allAccounts} go={(to) => { onClose(); nav(to) }} /> : b.text ? <div className="whitespace-pre-wrap break-words">{b.text}</div> : null}
                {b.waiting ? (
                  <div className="text-xs text-muted mt-1 flex items-center gap-2">
                    {b.doing ?? '思考中'}…
                    <button type="button" className="underline" onClick={() => ctlRef.current?.abort()}>
                      停止
                    </button>
                  </div>
                ) : null}
                {b.blocks.map((blk, i) => (
                  <BlockView key={i} blk={blk} drafts={drafts} meters={meters} meterDays={meterDays} meterSpecs={meterSpecs} avgDays={avgDays} ctx={ctx} otxs={otxs} cats={cats} accounts={allAccounts} todayYmd={td} onSave={(k) => void (k.startsWith('m') ? saveMeter(k) : save(k))} onSay={(s) => void send(s)} go={(to) => { onClose(); nav(to) }} />
                ))}
              </div>
            ),
          )}
        </div>
        <form
          className="shrink-0 border-t border-line px-4 pt-2 flex items-end gap-2"
          style={{ paddingBottom: kb ? 10 : 'max(10px, env(safe-area-inset-bottom))' }}
          onSubmit={(e) => {
            e.preventDefault()
            void send(text)
          }}
        >
          {voice.supported ? (
            <button
              type="button"
              aria-label={voice.listening ? '停止' : '语音输入'}
              className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 border ${voice.listening ? 'bg-expense text-white border-expense animate-pulse' : 'bg-card text-ink border-line'}`}
              onClick={() => {
                if (voice.listening) voice.stop()
                else voice.start()
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
              </svg>
            </button>
          ) : null}
          <textarea
            ref={taRef}
            rows={1}
            placeholder={voice.listening ? '正在听，说完会自动停止' : ''}
            aria-label="对助手说"
            className="flex-1 rounded-xl border border-line px-3 resize-none bg-card"
            style={{ height: 44, lineHeight: '22px', paddingTop: 10, paddingBottom: 10, overflowY: 'hidden' }}
            maxLength={MSG_MAX}
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              fit()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send(text)
              }
            }}
          />
          <button type="submit" aria-label="发送" disabled={busy || !text.trim()} className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 ${busy || !text.trim() ? 'bg-line text-card' : 'bg-brand text-on-brand'}`}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 19V5M6 11l6-6 6 6" />
            </svg>
          </button>
        </form>
      </div>
    </div>,
    document.body,
  )
}

/** 一次最多说多少字：服务端单条有上限，语音、粘贴一大段会被拒 */
const MSG_MAX = 2000

/** 助手的话：里面的数都是 App 填的，点一下看它由哪几笔组成（再点一下收起） */
function Said({ parts, ...p }: { parts: Part[]; pool: Transaction[]; cats: Category[]; accounts: Account[]; go: (to: string) => void }) {
  const [on, setOn] = useState<number | null>(null)
  const facts = useAssistant((s) => s.facts)
  const sel = on === null ? null : parts[on]
  const f = sel && typeof sel !== 'string' ? facts.get(sel.key) : undefined
  return (
    <>
      <div className="whitespace-pre-wrap break-words">
        {parts.map((x, i) =>
          typeof x === 'string' ? (
            x
          ) : (
            <span key={i} role="button" className={`underline decoration-dotted decoration-brand decoration-1 underline-offset-4 ${on === i ? 'bg-brand-soft rounded' : ''}`} onClick={() => setOn(on === i ? null : i)}>
              {x.text}
            </span>
          ),
        )}
      </div>
      {f && typeof sel === 'object' ? <Source f={f} facet={sel?.facet} {...p} /> : null}
    </>
  )
}

const SOURCE_MAX = 20

function Source({ f, facet, pool, cats, accounts, go }: { f: Fact; facet?: string; pool: Transaction[]; cats: Category[]; accounts: Account[]; go: (to: string) => void }) {
  const byId = catMapOf(cats)
  const v = facet ? f.facets[facet] : undefined
  // 明细是主数的；点「上期」「原价」「总欠款」这些时只写这一项，不拿主数的明细充数
  const own = !facet || ['占', '日均', '笔数', '天数'].includes(facet)
  const { rows, gone } = useMemo(() => (own ? sourceRows(f, pool, accounts) : { rows: [], gone: 0 }), [own, f, pool, accounts])
  const rest = rows.slice(SOURCE_MAX)
  const line = 'pt-1.5 mt-1.5 border-t border-line num flex justify-between gap-2'
  return (
    <div className="rounded-xl border border-line bg-card px-2.5 py-2 mt-2 text-xs">
      {/* 点的是「占比」「上期」「原价」：先写这一项，底下才是主数和它的明细 */}
      {v ? (
        <div className="flex justify-between gap-2 num pb-1.5 mb-1.5 border-b border-line">
          <span className="text-muted">
            {facet === '占' ? `占${v.of}` : facet}
            {v.range ? ` · ${rangeText(v.range)}` : v.diff && f.vs ? ` · ${rangeText(f.vs)}` : ''}
          </span>
          <span className="shrink-0">
            {v.diff && v.n ? (v.n > 0 ? '多' : '少') : ''}
            {v.text}
          </span>
        </div>
      ) : null}
      <div className="flex justify-between gap-2 num">
        <span className="text-muted">
          {f.side === 'user' && !f.note ? '你说的数' : f.name}
          {f.range ? ` · ${rangeText(f.range)}` : f.date ? ` · ${md(f.date)}` : ''}
        </span>
        <span className="shrink-0">{f.main.text}</span>
      </div>
      {f.note ? <div className="text-muted mt-1 num">{f.note}</div> : null}
      {rows.slice(0, SOURCE_MAX).map(({ key, t, acc, day, cents }) => {
        const c = t ? catPathOf(t, byId) : null
        const name = acc ?? (normNote(t!.note) || c?.child?.name || c?.parent.name || (t!.type === 'transfer' ? '转账' : '未分类'))
        const text = (
          <>
            <span className="truncate">
              {day ? `${md(day)} ` : ''}
              {name}
              {t?.is_offset ? ` · ${t.type === 'income' ? '退款' : '垫付'}` : ''}
              {t && day && t.date !== day && !t.is_offset ? ` · ${md(t.date)}下单` : ''}
            </span>
            <span className="shrink-0">
              {fmtYuan(cents)}
              {t ? ' ›' : ''}
            </span>
          </>
        )
        return t ? (
          <button key={key} type="button" className={`w-full text-left ${line}`} onClick={() => go(`/ledger?date=${t.date}`)}>
            {text}
          </button>
        ) : (
          <div key={key} className={line}>
            {text}
          </div>
        )
      })}
      {rest.length ? (
        <div className={`${line} text-muted`}>
          <span>其余{rest.length}笔</span>
          <span>{fmtYuan(rest.reduce((s, x) => s + x.cents, 0))}</span>
        </div>
      ) : null}
      {gone ? (
        <div className={`${line} text-muted`}>
          <span>后来改过或删掉的</span>
          <span>{fmtYuan(gone)}</span>
        </div>
      ) : null}
    </div>
  )
}

interface BlockProps {
  blk: Block
  drafts: Draft[]
  meters: MeterDraft[]
  meterDays: MeterDay[]
  meterSpecs: MeterSpec[]
  avgDays: number
  ctx: DraftCtx
  otxs: Transaction[]
  cats: Category[]
  accounts: Account[]
  todayYmd: string
  onSave: (key: string) => void
  onSay: (s: string) => void
  go: (to: string) => void
}

function BlockView(p: BlockProps) {
  const { blk } = p
  if (blk.kind === 'fallback')
    return (
      <button type="button" className="mt-2 w-full py-2 rounded-xl bg-ink text-white text-sm" onClick={() => p.go('/add')}>
        去记一笔
      </button>
    )
  if (blk.kind === 'ask')
    return (
      <div className="flex flex-wrap gap-1.5 mt-2">
        {blk.options.map((o) => (
          <button key={o} type="button" className="chip" style={{ padding: '6px 11px', fontSize: 13 }} onClick={() => p.onSay(o)}>
            {o}
          </button>
        ))}
      </div>
    )
  if (blk.kind === 'oneoff') return <OneoffCard {...p} from={blk.from} to={blk.to} />
  if (blk.kind === 'query') return <QueryCard {...p} q={blk.q} chart={blk.chart} />
  // 记账卡片（d几）和用电卡片（m几）按 AI 出的顺序排在一起
  const list = blk.keys.flatMap((k): ({ kind: 'tx'; d: Draft } | { kind: 'meter'; m: MeterDraft })[] => {
    if (k.startsWith('m')) {
      const m = p.meters.find((x) => x.key === k)
      return m ? [{ kind: 'meter', m }] : []
    }
    const d = p.drafts.find((x) => x.key === k)
    return d ? [{ kind: 'tx', d }] : []
  })
  const savable = list.flatMap((x) => (x.kind === 'tx' ? (x.d.status === 'pending' && !draftProblem(x.d, p.ctx) ? [x.d.key] : []) : x.m.status === 'pending' && !meterProblem(x.m, p.meterSpecs, p.todayYmd) && !meterDoubt(x.m, p.meterDays, p.meterSpecs, p.todayYmd, p.avgDays) ? [x.m.key] : []))
  return (
    <div className="flex flex-col gap-2 mt-2">
      {list.map((x) => (x.kind === 'tx' ? <DraftCard key={x.d.key} d={x.d} ctx={p.ctx} onSave={() => p.onSave(x.d.key)} /> : <MeterCard key={x.m.key} m={x.m} rows={p.meterDays} specs={p.meterSpecs} avgDays={p.avgDays} todayYmd={p.todayYmd} onSave={() => p.onSave(x.m.key)} />))}
      {savable.length > 1 ? (
        <button type="button" className="w-full py-2 rounded-xl bg-ink text-white text-sm" onClick={() => savable.forEach((k) => p.onSave(k))}>
          这几笔都记上
        </button>
      ) : null}
    </div>
  )
}

function iconOf(d: Draft, cats: readonly Category[]): string {
  if (d.kind === 'transfer') return '🔁'
  const c = cats.find((x) => x.id === (d.childId ?? d.parentId))
  const parent = d.parentId ? cats.find((x) => x.id === d.parentId) : undefined
  return c?.icon ?? guessIcon(c?.name ?? '') ?? parent?.icon ?? '🧾'
}

function DraftCard({ d, ctx, onSave }: { d: Draft; ctx: DraftCtx; onSave: () => void }) {
  const [openEdit, setOpenEdit] = useState(false)
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const addCategory = useStore((s) => s.addCategory)
  const accName = (id: string | null) => (id ? ctx.accounts.find((a) => a.id === id)?.name ?? '？' : '未指定账户')
  const byId = catMapOf(ctx.cats)
  const path = d.parentId ? catPathOf({ category_id: d.childId ?? d.parentId }, byId) : null
  const title = d.kind === 'transfer' ? '转账' : path ? (path.child ? `${path.parent.name} · ${path.child.name}` : `${path.parent.name}${d.noChild ? '（不细分）' : ''}`) : '请选择分类'
  const sim = ppSimOf(d, ctx)
  const sub =
    d.kind === 'transfer'
      ? `${accName(d.accountId)} → ${d.toAccountId ? accName(d.toAccountId) : '？'}`
      : d.pp === 'use'
        ? sim
          ? `扣${ppNameOf(sim.card.r, ctx.cats)}储值`
          : '扣储值 · 未选'
        : `${accName(d.accountId)}${d.installments > 1 ? ` · 分${d.installments}期` : ''}`
  const amt = d.amount === null ? '—' : d.kind === 'transfer' ? fmtYuan(d.amount) : `${d.kind === 'expense' ? '-' : '+'}${fmtYuan(d.amount)}`
  const color = d.kind === 'transfer' ? 'text-transfer' : d.kind === 'expense' ? 'text-expense' : 'text-income'
  const problem = draftProblem(d, ctx)
  const set = (patch: Partial<Draft>) => putDraft({ ...d, ...patch })
  if (d.status === 'void')
    return (
      <div className="rounded-xl border border-dashed border-line px-3 py-2 flex items-center gap-2 opacity-60 text-[13px]">
        <span className="flex-1 truncate line-through">{title} · {sub}</span>
        <span className="num line-through">{amt}</span>
        <span className="text-[11px] text-muted shrink-0">已作废</span>
      </div>
    )
  const pickChild = d.kind !== 'transfer' && d.parentId && d.needChild && !d.childId && !d.noChild && d.status === 'pending'
  const side = catSideOf(d)
  return (
    <div className={`rounded-xl border bg-card overflow-hidden ${openEdit ? 'border-2 border-brand' : 'border-line'} ${d.status === 'saved' ? 'opacity-75' : ''}`}>
      <button type="button" className="w-full flex items-center gap-3 px-3 py-2.5 text-left" onClick={() => d.status === 'pending' && setOpenEdit(!openEdit)}>
        <span className="w-9 h-9 rounded-full bg-brand-soft flex items-center justify-center text-[20px] leading-none shrink-0">
          <CatIcon icon={iconOf(d, ctx.cats)} size={26} />
        </span>
        <span className="flex-1 min-w-0">
          <span className="block truncate text-[15px]">
            {title}
            {d.offset ? <span className="ml-1.5 align-[1px] text-[10px] text-brand-ink border border-brand rounded px-1">{d.kind === 'income' ? '抵支出' : '抵收入'}</span> : null}
            {d.pp === 'charge' ? <span className="ml-1.5 align-[1px] text-[10px] text-brand-ink border border-brand rounded px-1">摊销</span> : null}
          </span>
          <span className="block truncate text-xs text-muted">
            {sub} · {fmtDateRel(d.date, ctx.todayYmd)}
            {d.note ? ` · ${d.note}` : ''}
          </span>
        </span>
        <span className={`num text-[16px] font-medium shrink-0 ${color}`}>{amt}</span>
      </button>
      {pickChild ? (
        <div className="px-3 pb-2.5">
          <div className="text-xs text-muted mb-1.5">选择{path?.parent.name}的二级分类</div>
          <div className="flex flex-wrap gap-1.5">
            {childrenOf(ctx.cats, d.parentId!).map((c) => (
              <button key={c.id} type="button" className="chip" style={{ padding: '6px 11px', fontSize: 13 }} onClick={() => set({ childId: c.id })}>
                {c.name}
              </button>
            ))}
            <button type="button" className="chip" style={{ padding: '6px 11px', fontSize: 13 }} onClick={() => set({ noChild: true })}>
              不细分
            </button>
            <button type="button" className="chip" style={{ padding: '6px 11px', fontSize: 13, borderStyle: 'dashed' }} onClick={() => setAdding(!adding)}>
              ＋ 新增
            </button>
          </div>
          {adding ? (
            <form
              className="flex gap-2 mt-2"
              onSubmit={async (e) => {
                e.preventDefault()
                if (!newName.trim() || !side) return
                const c = await addCategory(side, d.parentId, newName)
                const cur = getDraft(d.key)
                if (c && cur) putDraft({ ...cur, childId: c.id })
                setAdding(false)
                setNewName('')
              }}
            >
              <input className="flex-1 min-w-0 rounded-lg border border-line px-2.5 py-1.5" maxLength={12} placeholder="二级分类名称" aria-label="二级分类名称" value={newName} onChange={(e) => setNewName(e.target.value)} />
              <button type="submit" className="rounded-full bg-ink text-white text-xs px-3">
                添加
              </button>
            </form>
          ) : null}
        </div>
      ) : null}
      {d.pp === 'use' && !sim && d.status === 'pending' && !openEdit ? (
        <div className="px-3 pb-2.5">
          <div className="text-xs text-muted mb-1.5">选择扣哪一笔储值</div>
          <PpChips d={d} ctx={ctx} set={set} />
        </div>
      ) : null}
      {d.status === 'pending' && sim && d.amount && sim.over === 0 ? (
        <div className="px-3 pb-1 text-[12px] text-muted num">
          {sim.counted !== d.amount ? `计¥${fmtYuan(sim.counted)} · ` : ''}扣后余¥{fmtYuan(sim.left)}
        </div>
      ) : null}
      {d.status === 'pending' && d.pp === 'charge' && d.face != null && d.amount !== null && d.face !== d.amount ? <div className="px-3 pb-1 text-[12px] text-muted num">到账¥{fmtYuan(d.face)}</div> : null}
      {openEdit && d.status === 'pending' ? <DraftEditor d={d} ctx={ctx} set={set} /> : null}
      <div className={`flex items-center justify-between gap-2 px-3 pb-2.5 ${openEdit ? 'pt-2.5 border-t border-line' : ''}`}>
        {d.status === 'saved' ? (
          <span className="text-xs text-income">已记上 ✓</span>
        ) : (
          <>
            <span className={`text-[11px] ${problem ? 'text-expense' : 'text-muted'}`}>{problem ?? ''}</span>
            <span className="flex gap-2 shrink-0">
              {openEdit ? (
                <button type="button" className="rounded-full border border-line text-xs px-3 py-1" onClick={() => setOpenEdit(false)}>
                  收起
                </button>
              ) : null}
              <button type="button" disabled={Boolean(problem) || d.status !== 'pending'} className={`rounded-full text-xs font-medium px-3.5 py-1 ${problem || d.status !== 'pending' ? 'bg-line text-muted' : 'bg-brand text-on-brand'}`} onClick={onSave}>
                {d.status === 'saving' ? '记账中…' : '记上'}
              </button>
            </span>
          </>
        )}
      </div>
    </div>
  )
}

/** 扣储值：这一边能扣的几笔（名字 · 余额），点一下选上；没有就说一声 */
function PpChips({ d, ctx, set }: { d: Draft; ctx: DraftCtx; set: (p: Partial<Draft>) => void }) {
  const side = d.kind === 'transfer' ? null : d.kind
  const cards = side ? ppOpenCards(ctx, side) : []
  // 组里任意一笔的 id 都算选中这一组（每次 prepaidCards 出来的是新对象，不能按对象比）
  const on = (c: (typeof cards)[number]) => Boolean(d.ppId && c.parts.some((p) => p.r.id === d.ppId))
  if (!cards.length) return <div className="text-[12px] text-muted">暂无可扣的储值</div>
  return (
    <div className="flex flex-wrap gap-1.5">
      {cards.map((c) => (
        <button key={c.r.id} type="button" className={`chip ${on(c) ? 'on' : ''}`} style={{ padding: '6px 11px', fontSize: 13 }} onClick={() => set({ ppId: c.r.id })}>
          {ppNameOf(c.r, ctx.cats)}
          <span className="num text-[11px] opacity-70 ml-1">余¥{fmtYuan(c.left)}</span>
        </button>
      ))}
    </div>
  )
}

function DraftEditor({ d, ctx, set }: { d: Draft; ctx: DraftCtx; set: (p: Partial<Draft>) => void }) {
  const [amountText, setAmountText] = useState(d.amount === null ? '' : yuanPlain(d.amount))
  const side = catSideOf(d)
  const roots = side ? ctx.cats.filter((c) => c.kind === side && !c.parent_id && !c.is_archived).sort((a, b) => a.sort - b.sort) : []
  const kids = d.parentId ? childrenOf(ctx.cats, d.parentId) : []
  const live = ctx.accounts.filter((a) => !a.is_archived).sort((a, b) => a.sort - b.sort)
  const onCredit = d.kind === 'expense' && !d.offset && ctx.accounts.find((a) => a.id === d.accountId)?.kind === 'credit'
  const row = (label: string, node: React.ReactNode) => (
    <label className="flex items-center justify-between gap-3 py-2 border-t border-line text-sm">
      <span className="text-muted shrink-0">{label}</span>
      {node}
    </label>
  )
  const accChips = (cur: string | null, onPick: (id: string) => void, skip?: string | null) => (
    <div className="flex flex-wrap gap-1.5">
      {live
        .filter((a) => a.id !== skip)
        .map((a) => (
          <button key={a.id} type="button" className={`chip ${a.id === cur ? 'on' : ''}`} style={{ padding: '6px 11px', fontSize: 13 }} onClick={() => onPick(a.id)}>
            {a.name}
          </button>
        ))}
    </div>
  )
  const switchKind = (patch: Partial<Draft>) => {
    const next = { ...d, ...patch }
    // 换类型、开关抵消：分类那一边变了，储值也清掉（扣哪一笔要同一边的；抵消和储值互斥）
    set({ ...patch, parentId: null, childId: null, needChild: false, noChild: false, installments: 1, toAccountId: next.kind === 'transfer' ? d.toAccountId : null, pp: null, ppId: null, face: null, accountId: next.accountId ?? (d.pp === 'use' && d.parentId ? ctx.lastAcc.get(d.parentId) ?? null : null) })
  }
  /** 储值三档：不用 / 扣储值（不挂账户、关掉抵消）/ 充值。从扣储值换回来时账户回到这一类上次用的 */
  const setPp = (k: 'use' | 'charge' | null) => {
    if ((d.pp ?? null) === k) return
    const back = d.pp === 'use' ? (d.parentId ? ctx.lastAcc.get(d.parentId) ?? null : null) : d.accountId
    const wasOffset = d.offset
    if (k === 'use') set({ pp: 'use', ppId: null, face: null, offset: false, accountId: null, installments: 1, ...(wasOffset ? { parentId: null, childId: null, needChild: false, noChild: false } : {}) })
    else if (k === 'charge') set({ pp: 'charge', ppId: null, face: null, offset: false, accountId: back, installments: 1, ...(wasOffset ? { parentId: null, childId: null, needChild: false, noChild: false } : {}) })
    else set({ pp: null, ppId: null, face: null, accountId: back })
  }
  const [faceText, setFaceText] = useState(d.face == null ? '' : yuanPlain(d.face))
  return (
    <div className="px-3 pb-1">
      {row(
        '类型',
        <span className="flex items-center gap-2">
          <span className="inline-flex rounded-full bg-bg p-0.5">
            {(['expense', 'income', 'transfer'] as const).map((k) => (
              <button key={k} type="button" className={`px-2.5 py-1 rounded-full text-xs ${d.kind === k ? 'bg-ink text-white' : 'text-muted'}`} onClick={() => d.kind !== k && switchKind({ kind: k, offset: false })}>
                {k === 'expense' ? '支出' : k === 'income' ? '收入' : '转账'}
              </button>
            ))}
          </span>
        </span>,
      )}
      {/* 抵消、摊销、扣储值三样互斥（同记一笔页「⋯」里那几个开关），再点一下关掉 */}
      {d.kind !== 'transfer'
        ? row(
            '其他',
            <span className="flex gap-1.5">
              <button type="button" className={`chip ${d.offset ? 'on' : ''}`} style={{ padding: '5px 10px', fontSize: 12 }} onClick={() => switchKind({ offset: !d.offset })}>
                抵消
              </button>
              <button type="button" className={`chip ${d.pp === 'charge' ? 'on' : ''}`} style={{ padding: '5px 10px', fontSize: 12 }} onClick={() => setPp(d.pp === 'charge' ? null : 'charge')}>
                摊销
              </button>
              <button type="button" className={`chip ${d.pp === 'use' ? 'on' : ''}`} style={{ padding: '5px 10px', fontSize: 12 }} onClick={() => setPp(d.pp === 'use' ? null : 'use')}>
                扣储值
              </button>
            </span>,
          )
        : null}
      {d.offset ? <div className="text-[11px] text-muted pb-2">{d.kind === 'income' ? '退款：冲减支出分类' : '垫付：冲减收入分类'}</div> : null}
      {row(
        '金额',
        <input
          inputMode="decimal"
          className="num w-28 text-right rounded-lg border border-line px-2 py-1"
          value={amountText}
          onChange={(e) => setAmountText(e.target.value)}
          onBlur={() => {
            const c = parseYuan(amountText)
            set({ amount: c !== null && c > 0 ? c : null })
          }}
        />,
      )}
      {d.kind !== 'transfer' ? (
        <>
          {row(
            '一级',
            <select className="rounded-lg border border-line px-2 py-1 bg-card" value={d.parentId ?? ''} onChange={(e) => set({ parentId: e.target.value || null, childId: null, noChild: false, needChild: Boolean(e.target.value && childrenOf(ctx.cats, e.target.value).length) })}>
              <option value="">选择一级</option>
              {roots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>,
          )}
          {kids.length
            ? row(
                '二级',
                <select className="rounded-lg border border-line px-2 py-1 bg-card" value={d.childId ?? ''} onChange={(e) => set({ childId: e.target.value || null, noChild: !e.target.value })}>
                  <option value="">不细分</option>
                  {kids.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>,
              )
            : null}
          {d.pp === 'use' ? (
            <div className="py-2 border-t border-line">
              <div className="text-sm text-muted mb-1.5">扣哪一笔储值</div>
              <PpChips d={d} ctx={ctx} set={set} />
            </div>
          ) : (
            <div className="py-2 border-t border-line">
              <div className="text-sm text-muted mb-1.5">账户</div>
              {accChips(d.accountId, (id) => set({ accountId: id, installments: 1 }))}
            </div>
          )}
          {d.pp === 'charge'
            ? row(
                '到账（选填）',
                <input
                  inputMode="decimal"
                  className="num w-28 text-right rounded-lg border border-line px-2 py-1"
                  placeholder="同实付"
                  value={faceText}
                  onChange={(e) => setFaceText(e.target.value)}
                  onBlur={() => {
                    const c = faceText.trim() === '' ? null : parseYuan(faceText)
                    set({ face: c !== null && c > 0 ? c : null })
                  }}
                />,
              )
            : null}
          {onCredit
            ? row(
                '分期',
                <select className="rounded-lg border border-line px-2 py-1 bg-card" value={d.installments} onChange={(e) => set({ installments: Number(e.target.value) || 1 })}>
                  {[1, 3, 6, 12, 24].map((n) => (
                    <option key={n} value={n}>
                      {n === 1 ? '一次还清' : `${n} 期`}
                    </option>
                  ))}
                </select>,
              )
            : null}
        </>
      ) : (
        <>
          <div className="py-2 border-t border-line">
            <div className="text-sm text-muted mb-1.5">转出账户</div>
            {accChips(d.accountId, (id) => set({ accountId: id, toAccountId: d.toAccountId === id ? null : d.toAccountId }))}
          </div>
          <div className="py-2 border-t border-line">
            <div className="text-sm text-muted mb-1.5">转入账户</div>
            {accChips(d.toAccountId, (id) => set({ toAccountId: id }), d.accountId)}
          </div>
        </>
      )}
      {row('日期', <input type="date" className="rounded-lg border border-line px-2 py-1" value={d.date} max={ctx.todayYmd} onChange={(e) => e.target.value && set({ date: e.target.value })} />)}
      {row('备注', <input className="w-40 rounded-lg border border-line px-2 py-1" maxLength={40} value={d.note} onChange={(e) => set({ note: e.target.value })} />)}
    </div>
  )
}

/**
 * 用电卡片（按天）：哪块表、哪天、几度。用电页「这天用了几度」会提醒的情况这里一样标红（比日均多好几倍 → 按钮改「照样记上」）；
 * 这天已经记过的写出原来的数，记上后改成新的。表名对不上、多块表没说哪块：卡片上直接列出几块表点选。
 */
function MeterCard({ m, rows, specs, avgDays, todayYmd, onSave }: { m: MeterDraft; rows: MeterDay[]; specs: MeterSpec[]; avgDays: number; todayYmd: string; onSave: () => void }) {
  const [openEdit, setOpenEdit] = useState(false)
  const [text, setText] = useState(m.centi === null ? '' : fmtKwh2(m.centi))
  const spec = specs.find((x) => x.no === m.meter) ?? null
  const problem = meterProblem(m, specs, todayYmd)
  const doubt = m.status === 'pending' ? meterDoubt(m, rows, specs, todayYmd, avgDays) : ''
  const had = m.status === 'pending' ? meterExisting(m, rows) : null
  const set = (patch: Partial<MeterDraft>) => putMeter({ ...m, ...patch })
  const rel = fmtDateRel(m.day, todayYmd)
  const zh = fmtDateZh(m.day)
  const when = rel === fmtDateZh(m.day, false) ? zh : `${rel} · ${zh}`
  const name = spec ? (specs.length > 1 ? `${spec.name}用电` : '用电') : '用电 · 未选电表'
  const amount = m.centi === null ? '—' : `${fmtKwh2(m.centi)}度`
  const pickMeter = (
    <div className="flex flex-wrap gap-1.5">
      {specs.map((x) => (
        <button key={x.no} type="button" className={`chip ${m.meter === x.no ? 'on' : ''}`} style={{ padding: '3px 12px', fontSize: 13 }} onClick={() => set({ meter: x.no })}>
          {x.name}
        </button>
      ))}
    </div>
  )
  if (m.status === 'void')
    return (
      <div className="rounded-xl border border-dashed border-line px-3 py-2 flex items-center gap-2 opacity-60 text-[13px]">
        <span className="flex-1 truncate line-through">
          {name} · {when}
        </span>
        <span className="num line-through">{amount}</span>
        <span className="text-[11px] text-muted shrink-0">已作废</span>
      </div>
    )
  return (
    <div className={`rounded-xl border bg-card overflow-hidden ${openEdit ? 'border-2 border-brand' : 'border-line'} ${m.status === 'saved' ? 'opacity-75' : ''}`}>
      <button type="button" className="w-full flex items-center gap-3 px-3 py-2.5 text-left" onClick={() => m.status === 'pending' && setOpenEdit(!openEdit)}>
        <span className="w-9 h-9 rounded-full bg-brand-soft flex items-center justify-center text-[20px] leading-none shrink-0">⚡</span>
        <span className="flex-1 min-w-0">
          <span className="block truncate text-[15px]">{name}</span>
          <span className="block truncate text-xs text-muted num">{when}</span>
        </span>
        <span className="block num text-[16px] font-medium shrink-0">{amount}</span>
      </button>
      {m.status === 'pending' && !spec && !openEdit ? <div className="px-3 pb-2">{pickMeter}</div> : null}
      {doubt ? <div className="px-3 pb-1 text-[12px] leading-snug text-expense">{doubt}</div> : null}
      {had ? (
        <div className="px-3 pb-1 text-[12px] leading-snug text-muted">
          这天已记{fmtKwh2(had.centi_kwh)}度{m.centi !== null && m.centi !== had.centi_kwh ? '，记上后改成新的数' : ''}
        </div>
      ) : null}
      {openEdit && m.status === 'pending' ? (
        <div className="px-3 pb-1">
          {specs.length > 1 || !spec ? (
            <div className="flex items-center justify-between gap-3 py-2 border-t border-line text-sm">
              <span className="text-muted shrink-0">电表</span>
              {pickMeter}
            </div>
          ) : null}
          <label className="flex items-center justify-between gap-3 py-2 border-t border-line text-sm">
            <span className="text-muted shrink-0">日期</span>
            <input type="date" className="rounded-lg border border-line px-2 py-1" value={m.day} max={todayYmd} onChange={(e) => e.target.value && set({ day: e.target.value })} />
          </label>
          <label className="flex items-center justify-between gap-3 py-2 border-t border-line text-sm">
            <span className="text-muted shrink-0">度数</span>
            <input inputMode="decimal" className="num w-32 text-right rounded-lg border border-line px-2 py-1" value={text} onChange={(e) => setText(e.target.value)} onBlur={() => set({ centi: parseKwh(text) })} />
          </label>
        </div>
      ) : null}
      <div className={`flex items-center justify-between gap-2 px-3 pb-2.5 ${openEdit ? 'pt-2.5 border-t border-line' : ''}`}>
        {m.status === 'saved' ? (
          <span className="text-xs text-income">已记上 ✓</span>
        ) : (
          <>
            <span className={`text-[11px] ${problem ? 'text-expense' : 'text-muted'}`}>{problem ?? ''}</span>
            <span className="flex gap-2 shrink-0">
              {openEdit ? (
                <button type="button" className="rounded-full border border-line text-xs px-3 py-1" onClick={() => setOpenEdit(false)}>
                  收起
                </button>
              ) : null}
              <button type="button" disabled={Boolean(problem) || m.status !== 'pending'} className={`rounded-full text-xs font-medium px-3.5 py-1 ${problem || m.status !== 'pending' ? 'bg-line text-muted' : 'bg-brand text-on-brand'}`} onClick={onSave}>
                {m.status === 'saving' ? '记录中…' : doubt ? '照样记上' : '记上'}
              </button>
            </span>
          </>
        )}
      </div>
    </div>
  )
}

/** 按实付写（指定了抵哪一笔的退款扣掉），旁边注明退了多少 */
function TxLinks({ items, cats, go }: { items: { t: Transaction; net: number; back: number }[]; cats: Category[]; go: (to: string) => void }) {
  const byId = catMapOf(cats)
  return (
    <div className="flex flex-col gap-1.5 mt-2">
      {items.map(({ t, net, back }) => {
        const p = catPathOf(t, byId)
        return (
          <button key={t.id} type="button" className="flex items-center justify-between rounded-lg bg-card border border-line px-2.5 py-1.5 text-xs text-left" onClick={() => go(`/ledger?date=${t.date}`)}>
            <span className="text-muted truncate num">
              {fmtDateZh(t.date, false)} · {normNote(t.note) || p?.child?.name || p?.parent.name || '未分类'}
              {back ? ` · 已退${fmtYuan(back)}` : ''}
            </span>
            <span className="num shrink-0 ml-2">
              <span className="text-expense">-{fmtYuan(net)}</span>
              <span className="text-brand-ink"> ›</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

function QueryCard(p: BlockProps & { q: Query; chart: boolean }) {
  const { q } = p
  const f = useMemo(() => factsOf(p.otxs, p.cats, q, p.todayYmd), [p.otxs, p.cats, q, p.todayYmd])
  const series = useMemo(() => (p.chart ? dailySeries(p.otxs, p.cats, q, p.todayYmd) : null), [p.chart, p.otxs, p.cats, q, p.todayYmd])
  const name = [q.parentId ? p.cats.find((c) => c.id === q.parentId)?.name : q.kind === 'income' ? '收入' : '支出', q.childId ? p.cats.find((c) => c.id === q.childId)?.name : '', q.keyword ?? ''].filter(Boolean).join(' · ')
  const color = q.kind === 'income' ? 'text-income' : 'text-expense'
  const diff = f.total - f.prev.total
  const good = q.kind === 'income' ? diff >= 0 : diff <= 0
  const max = series ? Math.max(...series.map((x) => x.total), 1) : 1
  return (
    <div className="rounded-xl border border-line bg-card px-3 py-2.5 mt-2">
      <div className="text-xs text-muted">
        {name} · {md(q.from)}–{md(q.to)}
      </div>
      <div className="flex items-baseline justify-between mt-0.5">
        <span className={`num text-[22px] font-semibold ${color}`}>{fmtYuan(f.total)}</span>
        <span className="text-xs text-muted">{f.count}笔</span>
      </div>
      <div className="text-[11px] text-muted num">
        较上期{diff >= 0 ? '多' : '少'}<span className={good ? 'text-income' : 'text-expense'}>{fmtYuan(Math.abs(diff))}</span>
        {q.kind === 'expense' ? ` · 日均 ${fmtYuan(f.dailyAvg)}` : ''}
      </div>
      {f.parts.length > 1 ? (
        <div className="mt-2 pt-2 border-t border-line flex flex-col gap-1.5">
          {f.parts.slice(0, 5).map((x) => (
            <div key={x.id}>
              <div className="flex justify-between text-xs">
                <span>
                  {x.name} <span className="text-muted num">{x.sharePct}%</span>
                </span>
                <span className="num">{fmtYuan(x.total)}</span>
              </div>
              <div className="h-1 rounded-full bg-bg mt-1 overflow-hidden">
                <div className={`h-full rounded-full ${q.kind === 'income' ? 'bg-income' : 'bg-expense'} opacity-70`} style={{ width: `${x.sharePct}%` }} />
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {series ? (
        <div className="mt-2 pt-2 border-t border-line">
          <div className="flex items-end gap-px h-16" role="img" aria-label="每日金额">
            {series.map((x) => (
              <div key={x.date} className={`flex-1 rounded-t-sm ${q.kind === 'income' ? 'bg-income' : 'bg-expense'}`} style={{ height: `${Math.max(0, (x.total / max) * 100)}%`, opacity: x.total > 0 ? 0.8 : 0 }} />
            ))}
          </div>
          <div className="flex justify-between text-[10px] text-muted num mt-0.5">
            <span>{md(series[0].date)}</span>
            <span>{md(series[series.length - 1].date)}</span>
          </div>
        </div>
      ) : null}
      <button type="button" className="mt-2 w-full flex items-center justify-between rounded-lg bg-brand-soft px-3 py-2 text-xs text-brand-ink" onClick={() => p.go(ledgerLinkOf(q))}>
        <span>查看流水</span>
        <span>›</span>
      </button>
    </div>
  )
}

function OneoffCard(p: BlockProps & { from: string; to: string }) {
  const items = useMemo(() => oneoffNet(p.otxs, p.cats, p.from, p.to), [p.otxs, p.cats, p.from, p.to])
  const total = items.reduce((s, x) => s + x.net, 0)
  return (
    <div className="rounded-xl border border-line bg-card px-3 py-2.5 mt-2">
      <div className="text-xs text-muted">
        一次性开支 · {md(p.from)}–{md(p.to)}
      </div>
      <div className="flex items-baseline justify-between mt-0.5">
        <span className="num text-[22px] font-semibold text-expense">{fmtYuan(total)}</span>
        <span className="text-xs text-muted">{items.length}笔</span>
      </div>
      {items.length ? <TxLinks items={items.slice(0, 12)} cats={p.cats} go={p.go} /> : <div className="text-xs text-muted mt-1">此时段无一次性开支</div>}
      {items.length > 12 ? <div className="text-[11px] text-muted mt-1">仅列出金额最大的12笔</div> : null}
    </div>
  )
}
