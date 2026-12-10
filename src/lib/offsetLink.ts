// 「抵消」指定抵哪一笔（用户 2026-12-01）：页面要用的几样小东西。纯函数。
// 存法和统计口径在 compute.ts（offsetLinkOf / offsetOriginOf / netBook），这里只管「挑哪一笔」和「标签」。
//
// 一律只吃**当前模式那本账的列表**（里页面 = 原始流水，外页面 = outerList）：外页面下藏起来的那笔
// 不能出现在候选里，原来那一笔上的「已退」也不能把藏起来的退款算进去（CLAUDE.md 里外页面死规则）。
import { offsetOriginOf } from './compute'
import { searchTx, type SearchNames } from './search'
import type { Transaction } from '../types'

export interface OffsetLinks {
  /** 抵消那一笔的 id → 它抵的那一笔 */
  originOf: Map<string, Transaction>
  /** 被抵的那一笔的 id → 已经抵掉多少（分，几次退款加起来） */
  takenOf: Map<string, number>
}

export function offsetLinks(list: readonly Transaction[]): OffsetLinks {
  const byId = new Map(list.map((t) => [t.id, t]))
  const originOf = new Map<string, Transaction>()
  const takenOf = new Map<string, number>()
  for (const t of list) {
    const o = offsetOriginOf(t, byId)
    if (!o) continue
    originOf.set(t.id, o)
    takenOf.set(o.id, (takenOf.get(o.id) ?? 0) + t.amount)
  }
  return { originOf, takenOf }
}

/**
 * 「抵哪一笔」的候选：另一边的普通收支（退款挑支出、垫付挑收入），自己是抵消的不算。
 * 有搜索词就在这些里搜（和流水页搜索一个规矩：备注、分类、账户、金额）；没有就按分类收窄
 * （catIds 为 null = 全部）。最近的在上面，同一天后记的在上面。
 * selfId：编辑一笔抵消时把它自己排除（它不会是另一边的，这里只是保险）。
 */
export function offsetCandidates(
  list: readonly Transaction[],
  side: 'expense' | 'income',
  opts: { catIds: ReadonlySet<string> | null; query: string; names: SearchNames; selfId?: string },
): Transaction[] {
  // 储值和扣储值不能被抵（用户 2026-12-10：两样别同时开）。扣储值 = 不挂账户、settles 指着别的记录的收支
  const pool = list.filter((t) => t.type === side && t.is_offset !== true && t.id !== opts.selfId && t.prepaid_face == null && !(t.account_id === null && t.settles?.length))
  const q = opts.query.trim()
  const hit = q ? searchTx(pool, q, opts.names) : opts.catIds ? pool.filter((t) => t.category_id !== null && opts.catIds!.has(t.category_id)) : pool
  return [...hit].sort((a, b) => (a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.created_at < b.created_at ? 1 : -1))
}
