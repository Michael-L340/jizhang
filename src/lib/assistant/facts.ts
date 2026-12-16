// 助手查账、分析用的数：全部在手机上用当前模式那本账算（首页的 otxs），AI 只拿结果说话。纯函数。
// 口径和统计页一样：只算收支（转账、校准不算），抵消过 netFlow（退款从那一类支出里扣）。
import { catMapOf, catPathOf, findCat } from './book'
import { originOf } from './bridge'
import { normNote } from './oneoff'
import { isFlow, netFlow, offsetLinkOf } from '../compute'
import { addDays, daysBetween, monthOf, monthRange, shiftMonth } from '../date'
import { rangeDays } from '../range'
import type { Category, CatKind, Transaction } from '../../types'

export interface Query {
  kind: CatKind
  from: string
  to: string
  parentId: string | null
  childId: string | null
  keyword: string | null
}

export interface Part {
  id: string
  name: string
  total: number
  count: number
}

export interface Facts {
  q: Query
  /** 合计（分，净额：退款已扣） */
  total: number
  /** 几笔：只数真的花（收）的，退款不算一笔；按还款日拆开的几片算一笔 */
  count: number
  /** 其中抵掉的（退款、垫付还回来）有几条 */
  refunds: number
  /** 天数（含两头；到今天为止） */
  days: number
  dailyAvg: number
  /** 没限定一级时按一级拆；限定了一级就按它的二级拆（「不细分」= 直接记在一级上的） */
  parts: (Part & { sharePct: number })[]
  prev: { from: string; to: string; total: number }
}

export { originOf }

/**
 * 「指定了抵哪一笔」的退款跟着那一笔走：按关键词、金额、账户挑的时候看的是原来那笔。
 * 不然搜「聚餐」只搜到 460 那笔，退回来的 380 备注写的是别的字，合计就成了 460 而不是 80。
 */
export function followOrigin(book: readonly Transaction[]): (t: Transaction) => Transaction {
  const want = new Set(book.flatMap((t) => offsetLinkOf(t) ?? []))
  if (!want.size) return (t) => t
  const at = new Map<string, Transaction>()
  for (const t of book) if (want.has(originOf(t)) && t.is_offset !== true) at.set(originOf(t), t)
  return (t) => {
    const id = t.amount < 0 ? offsetLinkOf(t) : null
    const o = id ? at.get(id) : undefined
    return o && o.type === t.type ? o : t
  }
}

/** 每一笔被指定抵掉了多少（分）：原来那笔的 id → 退款合计。book 用统计口径那本（otxs），没指定抵哪一笔的不在里面 */
export function refundsByOrigin(book: readonly Transaction[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const raw of book) {
    const t = netFlow(raw)
    const to = t.amount < 0 ? offsetLinkOf(t) : null
    if (to) out.set(to, (out.get(to) ?? 0) - t.amount)
  }
  return out
}

const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0)

/**
 * AI 给的分类名 → 查询条件。对不上的名字**当关键词搜**，绝不当「没限定」：以前「奶茶」不在分类表里，
 * 就悄悄变成查全部支出，卡片上的合计、占比全是错的，也不提示。
 */
export function queryOf(q: { kind: CatKind; parent: string; child: string; keyword: string; from: string; to: string }, cats: readonly Category[]): Query {
  const base = { kind: q.kind, from: q.from, to: q.to, parentId: null, childId: null, keyword: q.keyword || null }
  if (!q.parent && !q.child) return base
  const c = findCat(cats, q.kind, q.parent, q.child)
  if (!c.ok) return { ...base, keyword: q.child || q.parent }
  if (q.child && !c.child) return { ...base, parentId: c.parent.id, keyword: q.child }
  return { ...base, parentId: c.parent.id, childId: c.child?.id ?? null }
}

/** 上一段同样长的时间：同一个月里的一段比上个月同样的几号；其余往前挪同样天数 */
export function prevRange(from: string, to: string): { from: string; to: string } {
  if (from.slice(0, 7) === to.slice(0, 7)) {
    // 整月比整月：各到各的月底（11 月比的是 10/1–10/31，不是 10/1–10/30）
    const full = monthRange(monthOf(from))
    if (from === full.start && to === full.end) {
      const p = monthRange(shiftMonth(monthOf(from), -1))
      return { from: p.start, to: p.end }
    }
    const back = (d: string) => {
      const [y, m, day] = d.split('-').map(Number)
      const last = new Date(Date.UTC(y, m - 1, 0)).getUTCDate()
      const pm = new Date(Date.UTC(y, m - 2, 1))
      return `${pm.getUTCFullYear()}-${String(pm.getUTCMonth() + 1).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`
    }
    return { from: back(from), to: back(to) }
  }
  const n = daysBetween(from, to) + 1
  return { from: addDays(from, -n), to: addDays(from, -1) }
}

/** 这一笔（统计口径）在不在查询里 */
function matcher(q: Query, byId: ReadonlyMap<string, Category>, origin: (t: Transaction) => Transaction) {
  const kw = q.keyword ? normNote(q.keyword).toLowerCase() : ''
  return (t: Transaction): boolean => {
    if (!isFlow(t) || t.type !== q.kind || t.date < q.from || t.date > q.to) return false
    if (!q.parentId && !q.childId && !kw) return true
    const at = origin(t)
    const p = catPathOf(at, byId)
    if (q.parentId && p?.parent.id !== q.parentId) return false
    if (q.childId && p?.child?.id !== q.childId) return false
    if (kw && ![normNote(at.note), p?.child?.name ?? '', p?.parent.name ?? ''].some((s) => s.toLowerCase().includes(kw))) return false
    return true
  }
}

export function factsOf(txs: readonly Transaction[], cats: readonly Category[], q: Query, todayYmd: string): Facts {
  const byId = catMapOf(cats)
  const flows = txs.map(netFlow)
  const origin = followOrigin(flows)
  const hit = matcher(q, byId, origin)
  const cur = flows.filter(hit)
  const total = cur.reduce((s, t) => s + t.amount, 0)
  const end = q.to < todayYmd ? q.to : todayYmd
  // 没开始记账的日子不摊薄日均：和助手正文、统计页同一个算法
  const first = flows.reduce((m, t) => (isFlow(t) && t.date < m ? t.date : m), todayYmd)
  const days = rangeDays(q.from, end, first)
  const parts = new Map<string, Part>()
  const ids = new Map<string, Set<string>>()
  const all = new Set<string>()
  let refunds = 0
  for (const t of cur) {
    const p = catPathOf(t, byId)
    const key = q.parentId ? p?.child?.id ?? 'none' : p?.parent.id ?? 'none'
    const name = q.parentId ? p?.child?.name ?? '不细分' : p?.parent.name ?? '未分类'
    const x = parts.get(key) ?? { id: key, name, total: 0, count: 0 }
    x.total += t.amount
    if (t.amount > 0) {
      const seen = ids.get(key) ?? new Set<string>()
      seen.add(originOf(t))
      ids.set(key, seen)
      x.count = seen.size
      all.add(originOf(t))
    } else if (t.amount < 0) refunds++
    parts.set(key, x)
  }
  const sorted = [...parts.values()].filter((p) => p.total > 0).sort((a, b) => b.total - a.total)
  const pr = prevRange(q.from, q.to)
  const prevTotal = flows.filter(matcher({ ...q, ...pr }, byId, origin)).reduce((s, t) => s + t.amount, 0)
  return {
    q,
    total,
    count: all.size,
    refunds,
    days,
    dailyAvg: Math.round(total / days),
    parts: sorted.map((p) => ({ ...p, sharePct: pct(p.total, total) })),
    prev: { ...pr, total: prevTotal },
  }
}

/** 每天一个数（走势小柱子用）。超过 62 天不画（柱子太细） */
export function dailySeries(txs: readonly Transaction[], cats: readonly Category[], q: Query, todayYmd: string): { date: string; total: number }[] | null {
  const end = q.to < todayYmd ? q.to : todayYmd
  const n = daysBetween(q.from, end) + 1
  if (n < 2 || n > 62) return null
  const hit = matcher(q, catMapOf(cats), followOrigin(txs.map(netFlow)))
  const sums = new Map<string, number>()
  for (const raw of txs) {
    const t = netFlow(raw)
    if (hit(t)) sums.set(t.date, (sums.get(t.date) ?? 0) + t.amount)
  }
  return Array.from({ length: n }, (_, i) => {
    const date = addDays(q.from, i)
    return { date, total: sums.get(date) ?? 0 }
  })
}

/**
 * 「在流水里看」跳到哪：日期范围 + 分类（流水页 filterFromQuery 认 from / to / type / cat / sub）。
 * 限定了分类时不带 type：退款那笔原始类型是收入、分类却是支出那边的，带了 type=expense 就被筛掉了。
 */
export function ledgerLinkOf(q: Query): string {
  const p = new URLSearchParams({ from: q.from, to: q.to })
  if (q.parentId) {
    p.set('cat', q.parentId)
    if (q.childId) p.set('sub', q.childId)
  } else {
    p.set('type', q.kind)
    p.set('cat', 'all')
  }
  if (q.keyword) p.set('q', q.keyword)
  return `/ledger?${p.toString()}`
}
