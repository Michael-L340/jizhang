// 助手的一次对话（2026-11-25 和用户定的上下文规矩）：
//   · 只在这一次对话里记：屏幕上的气泡、卡片，以及发给 AI 的最近几轮。
//   · 关掉弹层不清（出去看一眼流水再回来接着问）。
//   · 切换里外、退出登录、30 分钟不用、点「新对话」→ 清空。不存长期记录（只在内存里，刷新也没了）。
// 卡片、查账结果都是在这里登记的「数据」，金额等到渲染时再用当前那本账现算（记了新账，数字跟着变）。
import { create } from 'zustand'
import type { Draft } from './drafts'
import type { MeterDraft } from './meterDraft'
import type { Query } from './facts'
import type { Part } from './fill'
import { Registry } from './registry'
import type { Turn } from './run'
import { useStore } from '../store'
import type { Mode } from '../facade'
import type { Transaction } from '../../types'

export const IDLE_CLEAR_MS = 30 * 60 * 1000
/** 发给 AI 的历史最多几条（一问一答算两条） */
export const MAX_TURNS = 12

export type Block =
  | { kind: 'cards'; keys: string[] }
  | { kind: 'query'; q: Query; chart: boolean }
  | { kind: 'oneoff'; from: string; to: string }
  | { kind: 'ask'; options: string[] }
  /** 没网、网慢、连不上：给「去记一笔」 */
  | { kind: 'fallback' }

export interface Bubble {
  id: number
  who: 'me' | 'bot'
  text: string
  blocks: Block[]
  /** 还在等 AI */
  waiting?: boolean
  /** 等的时候写「正在查：…」 */
  doing?: string
  /** 填好的话：数是可以点的（看由哪几笔组成）。有它就按它画，text 是同一句的纯文字 */
  parts?: Part[]
}

interface SessionState {
  /** 这次对话是哪个模式开的：模式一变整段作废 */
  mode: Mode
  /** 每清一次 +1：在途的请求回来时对一下，对不上就扔掉 */
  gen: number
  lastActive: number
  bubbles: Bubble[]
  drafts: Draft[]
  /** 用电卡片（2026-11-28 读数，2026-12-11 起按天），和记账卡片分开放，代号共用一个计数（d1、m2、d3…） */
  meters: MeterDraft[]
  turns: Turn[]
  /** App 查到的每个数（代号 a1、a2…）。真实 id 不出手机 */
  facts: Registry
  /** 这段对话里问话时看得见的记录 */
  seen: Set<string>
  nextId: number
  nextDraft: number
}

const fresh = (mode: Mode, gen: number): SessionState => ({ mode, gen, lastActive: Date.now(), bubbles: [], drafts: [], meters: [], turns: [], facts: new Registry(), seen: new Set(), nextId: 1, nextDraft: 1 })

export const useAssistant = create<SessionState>(() => fresh('outer', 0))

export function resetSession(mode: Mode = useStore.getState().mode): void {
  useAssistant.setState((s) => fresh(mode, s.gen + 1))
}

/** 打开弹层、发消息前调用：模式不一样、或者闲了 30 分钟，先清空 */
export function ensureFresh(mode: Mode, now = Date.now()): void {
  const s = useAssistant.getState()
  if (s.mode !== mode || now - s.lastActive > IDLE_CLEAR_MS) resetSession(mode)
}

export function touch(): void {
  useAssistant.setState({ lastActive: Date.now() })
}

export function addBubble(b: Omit<Bubble, 'id'>): number {
  const id = useAssistant.getState().nextId
  useAssistant.setState((s) => ({ bubbles: [...s.bubbles, { ...b, id }], nextId: s.nextId + 1 }))
  return id
}

export function patchBubble(id: number, patch: Partial<Bubble>): void {
  useAssistant.setState((s) => ({ bubbles: s.bubbles.map((b) => (b.id === id ? { ...b, ...patch } : b)) }))
}

export function newDraftKey(): string {
  const n = useAssistant.getState().nextDraft
  useAssistant.setState({ nextDraft: n + 1 })
  return `d${n}`
}

export function putDraft(d: Draft): void {
  useAssistant.setState((s) => (s.drafts.some((x) => x.key === d.key) ? { drafts: s.drafts.map((x) => (x.key === d.key ? d : x)) } : { drafts: [...s.drafts, d] }))
}

export function getDraft(key: string): Draft | undefined {
  return useAssistant.getState().drafts.find((d) => d.key === key)
}

export function newMeterKey(): string {
  const n = useAssistant.getState().nextDraft
  useAssistant.setState({ nextDraft: n + 1 })
  return `m${n}`
}

export function putMeter(m: MeterDraft): void {
  useAssistant.setState((s) => (s.meters.some((x) => x.key === m.key) ? { meters: s.meters.map((x) => (x.key === m.key ? m : x)) } : { meters: [...s.meters, m] }))
}

export function getMeter(key: string): MeterDraft | undefined {
  return useAssistant.getState().meters.find((m) => m.key === key)
}

export function pushTurns(...t: Turn[]): void {
  useAssistant.setState((s) => ({ turns: [...s.turns, ...t].slice(-MAX_TURNS) }))
}

/** 记下问这一句时看得见的全部记录：余额、上期、算出来的数都牵着整本账，不能只看查到的那几笔 */
export function remember(pool: readonly Pick<Transaction, 'id'>[]): void {
  const { seen } = useAssistant.getState()
  for (const t of pool) seen.add(t.id)
}

// 切换里外、退出登录：不管弹层开没开，整段清掉（在途请求回来对不上 gen，自然作废）
useStore.subscribe((s, prev) => {
  if (s.mode !== prev.mode || (s.auth !== 'in' && prev.auth === 'in')) return resetSession(s.mode)
  // 外页面开着对话时，别的设备把聊到过的一笔设成了「外面隐藏」：旧气泡里还有它的名字和数，整段清掉
  if (s.mode === 'outer' && s.transactions !== prev.transactions) {
    const { bubbles, seen } = useAssistant.getState()
    if (!bubbles.length) return
    const before = new Set(prev.transactions.flatMap((t) => (t.hidden === true ? [] : [t.id])))
    // 中间可能先整个消失、再以藏起来的样子同步回来：所以还要对整段对话见过的
    if (s.transactions.some((t) => t.hidden === true && (before.has(t.id) || seen.has(t.id)))) resetSession(s.mode)
  }
})
