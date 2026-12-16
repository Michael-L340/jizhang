// 「你记的原价」和「App 计入的数」之间差在哪，逐项拆开（2026-12-16，用户：「万一抵扣呢，摊销呢？要解决的是一类问题」）。
// 账本里现在有六种换算：退款、垫付、摊销充值、扣储值、白条按还款日算、还款差额。**不在各处单独处理**，统一在这里：
// 每条原始记录比一下「原价」和「计入」，不一样就归到一种里；认不出来的归「其他」，照样列出来，不吞掉。
// 守的等式：原价合计 + 各项差 = 计入合计（bridge.test.ts 拿乱账撞，而且「其他」必须是空的——以后加了新换算忘了在这里起名，测试会红）。
import { offsetLinkOf } from '../compute'
import { prepaidIdOf } from '../prepaid'
import type { Transaction } from '../../types'

export const WHYS = ['退款', '垫付', '摊销充值', '扣储值', '白条按还款日算', '还款差额', '其他'] as const
export type Why = (typeof WHYS)[number]

/** 按还款日拆开的几片指回原来那条，没拆的就是它自己 */
export const originOf = (t: Transaction): string => t.split?.id ?? t.id

export interface Piece {
  id: string
  /** 原始那条记录 */
  raw: Transaction
  /** 在这段里按原价算多少（抵消、差额本来不是一笔花销，原价算 0；下单不在这段里的也是 0） */
  list: number
  /** 在这段里实际计了多少 */
  counted: number
  /** 计在哪几天 */
  days: string[]
  why: Why | null
  /** 抵的、扣的是哪一笔（原始记录） */
  link: Transaction | null
}

/** rows = 这段里挑出来的账本行（统计口径）；raws = 同样条件、按原始记录挑出来的。rawById 整本原始记录；splitIds 被甲拆过的单 */
export function piecesOf(rows: readonly Transaction[], raws: readonly Transaction[], rawById: ReadonlyMap<string, Transaction>, splitIds: ReadonlySet<string>): Piece[] {
  const out = new Map<string, Piece>()
  const at = (id: string, raw: Transaction): Piece => {
    let p = out.get(id)
    if (!p) out.set(id, (p = { id, raw, list: 0, counted: 0, days: [], why: null, link: null }))
    return p
  }
  for (const r of raws) if (r.is_offset !== true) at(r.id, r).list = r.amount
  for (const t of rows) {
    const id = originOf(t)
    const p = at(id, rawById.get(id) ?? t.split ?? t)
    p.counted += t.amount
    if (!p.days.includes(t.date)) p.days.push(t.date)
  }
  for (const p of out.values()) {
    p.days.sort()
    const used = prepaidIdOf(p.raw, rawById)
    const link = used ?? offsetLinkOf(p.raw)
    p.link = link ? (rawById.get(link) ?? null) : null
    if (p.list !== p.counted)
      p.why =
        p.raw.is_offset === true ? (p.raw.type === 'income' ? '退款' : '垫付')
        : p.raw.type === 'adjust' ? '还款差额'
        : p.raw.prepaid_face != null ? '摊销充值'
        : used ? '扣储值'
        : splitIds.has(p.id) ? '白条按还款日算'
        : '其他'
  }
  return [...out.values()].filter((p) => p.list !== 0 || p.counted !== 0)
}

/** 原价 → 计入，差在哪几种、每种哪几笔。差得多的排前面 */
export function bridgeOf(pieces: readonly Piece[]): { list: number; counted: number; parts: { why: Why; cents: number; pieces: Piece[] }[] } {
  const by = new Map<Why, Piece[]>()
  for (const p of pieces) if (p.why) by.set(p.why, [...(by.get(p.why) ?? []), p])
  const gap = (p: Piece) => p.counted - p.list
  const parts = [...by].map(([why, ps]) => ({ why, cents: ps.reduce((s, p) => s + gap(p), 0), pieces: [...ps].sort((a, b) => Math.abs(gap(b)) - Math.abs(gap(a))) }))
  return { list: pieces.reduce((s, p) => s + p.list, 0), counted: pieces.reduce((s, p) => s + p.counted, 0), parts: parts.sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents)) }
}
