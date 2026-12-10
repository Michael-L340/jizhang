// 所有余额与统计的纯函数。不依赖任何其他模块（date.ts 除外），方便单测。
import type { Account, Category, CatKind, Transaction, TxType } from '../types'
import { addDays, dayInMonth, lastMonths, monthOf, monthRange, shiftMonth, today } from './date'

/** 收支统计只看这两种类型；transfer / adjust 永远不进收支 */
export function isFlow(t: Transaction): t is Transaction & { type: 'expense' | 'income' } {
  return t.type === 'expense' || t.type === 'income'
}

/**
 * 「抵消」（0012，用户 2026-10-09）：勾上的收入不算收入、从它所选的支出分类里扣（退款）；
 * 勾上的支出不算支出、从它所选的收入分类里扣（垫付）。
 *
 * 统计口径 = 换成另一边的负数：收入 +299 抵消 → 支出 −299（分类本来就是支出分类）。
 * 这么换**余额不变**（applyTx：+299 和 −(−299) 一样），所以 facade.outerBook 两种模式都整本换，
 * 余额、曲线、账户页「本月 ±」照吃不误；收入、支出、饼图、趋势、进阶分析自动都是抵消后的数。
 * 换过的那笔 amount 是负的；只看「一笔多大」的图（大额、金额分布、记账天数）要跳过 amount ≤ 0 的。
 *
 * 只换 amount > 0 的，所以换两次和换一次一样（原始流水的收支金额一定是正的）。
 * 白条账单要的是原始流水，creditBill 入口用 rawFlow 换回来。
 */
export function netFlow(t: Transaction): Transaction {
  if (t.is_offset !== true || !isFlow(t) || t.amount <= 0) return t
  return { ...t, type: t.type === 'income' ? 'expense' : 'income', amount: -t.amount }
}

/** netFlow 的反操作：换过的那笔换回原始的样子（被 netBook 挪过日子、分类的也还原）。原始流水原样返回 */
export function rawFlow(t: Transaction): Transaction {
  if (t.is_offset !== true || !isFlow(t) || t.amount >= 0) return t
  const { booked, ...rest } = t
  const back: Transaction = { ...rest, type: t.type === 'income' ? 'expense' : 'income', amount: -t.amount }
  return booked ? { ...back, date: booked.date, category_id: booked.category_id } : back
}

/**
 * 「抵消」可以指定抵的是哪一笔（用户 2026-12-01：「被抵消的那一天流水就平滑了」）。
 * 借用 `settles` 这一列存那一笔的 id（不加列、不迁移）：settles 本来只认「转进白条的转账」
 * （compute.settledIds / creditBill 都只读转账上的），收支上的 settles 它们一律不看，两边不打架。
 * 回退到旧版本：旧代码不认这个，就当没指定（算在退款当天）。
 */
export function offsetLinkOf(t: Pick<Transaction, 'type' | 'is_offset' | 'settles'>): string | null {
  return t.is_offset === true && (t.type === 'expense' || t.type === 'income') && t.settles?.length ? t.settles[0] : null
}

/**
 * 指定的那一笔，而且对得上才算：在这本账里（外页面下藏起来的不算）、是另一边的普通收支
 * （退款抵的是支出、垫付抵的是收入），自己不是抵消。对不上（删了、改了类型）就当没指定。
 * t 是原始那笔（没换过的）。
 */
export function offsetOriginOf(t: Transaction, byId: ReadonlyMap<string, Transaction>): Transaction | null {
  const id = offsetLinkOf(t)
  if (!id) return null
  const o = byId.get(id)
  if (!o || o.id === t.id || o.is_offset === true) return null
  return o.type === (t.type === 'income' ? 'expense' : 'income') ? o : null
}

/** 钱真正进出账户的那天：被 netBook 挪过的抵消读 booked，其余就是 date。余额曲线、记账延迟用它 */
export const bookedDate = (t: Pick<Transaction, 'date' | 'booked'>): string => t.booked?.date ?? t.date

/**
 * 整本换成统计口径。没有抵消的记录时原样返回同一个数组。
 * 指定了抵哪一笔的抵消，再挪到那一笔的日子和分类上（统计、日历、趋势、月合计都跟着算回那一天）；
 * 真正的日子留在 booked 里。余额不受影响（金额不变），余额曲线按 bookedDate 排。
 */
export function netBook(txs: Transaction[]): Transaction[] {
  if (!txs.some((t) => netFlow(t) !== t)) return txs
  const byId = new Map(txs.map((t) => [t.id, t]))
  return txs.map((t) => {
    const n = netFlow(t)
    if (n === t) return t
    const o = offsetOriginOf(t, byId)
    return o ? { ...n, date: o.date, category_id: o.category_id ?? n.category_id, booked: { date: t.date, category_id: t.category_id } } : n
  })
}

/** 这一笔该挂哪一边的分类：普通收支 = 自己的类型，抵消的那笔 = 另一边。转账、校准没有分类 */
export function categoryKindOf(t: Pick<Transaction, 'type' | 'is_offset'>): CatKind | null {
  if (t.type !== 'expense' && t.type !== 'income') return null
  if (t.is_offset !== true) return t.type
  return t.type === 'income' ? 'expense' : 'income'
}

export function inMonth(t: Transaction, ym: string): boolean {
  return monthOf(t.date) === ym
}

/** 每个账户的当前余额（分） */
/** 把一笔流水累加进余额表。未指定账户的流水计入收支统计，但不影响任何账户余额。 */
export function applyTx(t: Transaction, out: Record<string, number>): void {
  if (!t.account_id) return
  switch (t.type) {
    case 'income':
    case 'adjust':
      out[t.account_id] = (out[t.account_id] ?? 0) + t.amount
      break
    case 'expense':
      out[t.account_id] = (out[t.account_id] ?? 0) - t.amount
      break
    case 'transfer':
      out[t.account_id] = (out[t.account_id] ?? 0) - t.amount
      if (t.to_account_id) out[t.to_account_id] = (out[t.to_account_id] ?? 0) + t.amount
      break
  }
}

export function balances(txs: Transaction[], accounts: Account[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const a of accounts) out[a.id] = 0
  for (const t of txs) applyTx(t, out)
  return out
}

export function totalOf(b: Record<string, number>): number {
  return Object.values(b).reduce((s, v) => s + v, 0)
}

export interface MonthSummary {
  income: number
  expense: number
  net: number
  /** 储蓄率 0-1；收入为 0 时 null */
  savingRate: number | null
}

export function monthSummary(txs: Transaction[], ym: string): MonthSummary {
  let income = 0
  let expense = 0
  for (const t of txs) {
    if (!isFlow(t) || !inMonth(t, ym)) continue
    if (t.type === 'income') income += t.amount
    else expense += t.amount
  }
  const net = income - expense
  return { income, expense, net, savingRate: income > 0 ? net / income : null }
}

/**
 * 分类查不到时用的兜底桶。
 *
 * 每笔账存的是分类编号不是名字，画饼图时要拿编号去分类表里查。查不到就跳过的话，
 * 这笔钱在「本月支出」里算了、在饼图里却没了，两个数字对不上而且毫无提示。
 * 数据库有外键挡着，正常情况下不会出现孤儿记录；但正确性不该押在别处，
 * 万一出现（手改过的备份、内存里短暂不一致、以后新增的写入路径），
 * 要让用户一眼看见「有一笔钱没归类」，而不是钱悄悄少了。
 */
export const UNCATEGORIZED_ID = '__uncategorized__'
export const UNCATEGORIZED_NAME = '未分类'

export interface CatAgg {
  id: string
  name: string
  icon: string | null
  amount: number
  count: number
  children: { id: string; name: string; amount: number; count: number }[]
}

/** 某月某类型按一级分类汇总（二级挂在 children），按金额降序 */
export function byCategory(
  txs: Transaction[],
  cats: Category[],
  ym: string,
  type: 'expense' | 'income',
): CatAgg[] {
  const byId = new Map(cats.map((c) => [c.id, c]))
  const agg = new Map<string, CatAgg>()
  const ensure = (id: string, name: string, icon: string | null): CatAgg => {
    let a = agg.get(id)
    if (!a) {
      a = { id, name, icon, amount: 0, count: 0, children: [] }
      agg.set(id, a)
    }
    return a
  }
  const addTo = (a: CatAgg, childId: string, childName: string, amount: number) => {
    a.amount += amount
    a.count += 1
    let ch = a.children.find((x) => x.id === childId)
    if (!ch) {
      ch = { id: childId, name: childName, amount: 0, count: 0 }
      a.children.push(ch)
    }
    ch.amount += amount
    ch.count += 1
  }
  for (const t of txs) {
    if (t.type !== type || !inMonth(t, ym)) continue
    // 分类查不到就归入「未分类」，绝不能 continue 当它不存在——
    // 那样这笔钱在「本月支出」里算了、在饼图里却没有，两个数字对不上且没有任何提示。
    // 这条等式必须无条件成立：本月支出 = 饼图各块之和。
    const c = t.category_id ? byId.get(t.category_id) : undefined
    if (!c) {
      addTo(ensure(UNCATEGORIZED_ID, UNCATEGORIZED_NAME, null), UNCATEGORIZED_ID, UNCATEGORIZED_NAME, t.amount)
      continue
    }
    const parent = c.parent_id ? byId.get(c.parent_id) ?? c : c
    const a = ensure(parent.id, parent.name, parent.icon)
    // 直接记在一级上（没选二级）的，归入「未细分」，否则下钻时会漏掉这部分钱
    const childId = c.id !== parent.id ? c.id : `${parent.id}:none`
    const childName = c.id !== parent.id ? c.name : '未细分'
    addTo(a, childId, childName, t.amount)
  }
  const list = [...agg.values()]
  for (const a of list) a.children.sort((x, y) => y.amount - x.amount)
  return list.sort((x, y) => y.amount - x.amount)
}

/**
 * 饼图只画正的：「抵消」能让某一类当月净额 ≤ 0（上个月买、这个月退，这个月这类没再花钱），
 * 饼图画不了负的一块。二级同理。总额照旧是抵消后的净额，所以这种月份各块之和会比总额多一点，这是接受的
 */
export function positiveAgg(list: CatAgg[]): CatAgg[] {
  if (list.every((a) => a.amount > 0 && a.children.every((c) => c.amount > 0))) return list
  return list.filter((a) => a.amount > 0).map((a) => ({ ...a, children: a.children.filter((c) => c.amount > 0) }))
}

/** 某月每天的累计支出，返回长度 = 当月天数（未来的日子为 null） */
export function dailyCumulative(txs: Transaction[], ym: string, ref: string = today()): (number | null)[] {
  const { start, end } = monthRange(ym)
  const perDay = new Map<string, number>()
  for (const t of txs) {
    if (t.type !== 'expense' || !inMonth(t, ym)) continue
    perDay.set(t.date, (perDay.get(t.date) ?? 0) + t.amount)
  }
  const out: (number | null)[] = []
  let cum = 0
  for (let d = start; d <= end; d = addDays(d, 1)) {
    if (d > ref) {
      out.push(null)
      continue
    }
    cum += perDay.get(d) ?? 0
    out.push(cum)
  }
  return out
}

export type Unit = 'day' | 'month'

/** 生成时间桶：day 用 YYYY-MM-DD，month 用 YYYY-MM */
export function bucketKeys(start: string, end: string, unit: Unit): string[] {
  const out: string[] = []
  if (unit === 'day') {
    if (start > end) return [end]
    for (let d = start; d <= end; d = addDays(d, 1)) out.push(d)
  } else {
    const s0 = monthOf(start)
    const e0 = monthOf(end)
    if (s0 > e0) return [e0]
    for (let m = s0; m <= e0; m = shiftMonth(m, 1)) out.push(m)
  }
  return out
}

function keyOf(t: Transaction, unit: Unit): string {
  return unit === 'day' ? t.date : monthOf(t.date)
}

/** 每个时间桶的收入或支出合计 */
export function seriesTotals(txs: Transaction[], keys: string[], unit: Unit, type: 'expense' | 'income' = 'expense'): number[] {
  const idx = new Map(keys.map((k, i) => [k, i]))
  const out = new Array(keys.length).fill(0)
  for (const t of txs) {
    if (t.type !== type) continue
    const at = idx.get(keyOf(t, unit))
    if (at === undefined) continue
    out[at] += t.amount
  }
  return out
}

/** 每个时间桶、按一级分类拆分的合计；只返回区间内有金额的分类，按总额降序 */
export function seriesByCategory(
  txs: Transaction[],
  cats: Category[],
  keys: string[],
  unit: Unit,
  type: 'expense' | 'income' = 'expense',
): { id: string; name: string; total: number; data: number[] }[] {
  const byId = new Map(cats.map((c) => [c.id, c]))
  const idx = new Map(keys.map((k, i) => [k, i]))
  const acc = new Map<string, { name: string; data: number[]; total: number }>()
  for (const t of txs) {
    if (t.type !== type) continue
    const at = idx.get(keyOf(t, unit))
    if (at === undefined) continue
    // 同 byCategory：分类查不到归入「未分类」，不能让这笔钱从趋势图里静默消失
    const c = t.category_id ? byId.get(t.category_id) : undefined
    const rootId = c ? (c.parent_id ? byId.get(c.parent_id)?.id ?? c.id : c.id) : UNCATEGORIZED_ID
    const rootName = c ? (c.parent_id ? byId.get(c.parent_id)?.name ?? c.name : c.name) : UNCATEGORIZED_NAME
    let e = acc.get(rootId)
    if (!e) {
      e = { name: rootName, data: new Array(keys.length).fill(0), total: 0 }
      acc.set(rootId, e)
    }
    e.data[at] += t.amount
    e.total += t.amount
  }
  return [...acc.entries()]
    .map(([id, e]) => ({ id, name: e.name, total: e.total, data: e.data }))
    .sort((a, b) => b.total - a.total)
}

/** 最早一笔收支的日期，没有记录时返回今天 */
export function firstFlowDate(txs: Transaction[], ref: string = today()): string {
  let min: string | null = null
  for (const t of txs) if (isFlow(t) && (!min || t.date < min)) min = t.date
  return min ?? ref
}

/** 每个月的收入/支出合计，供月份选择器显示 */
export function monthTotals(txs: Transaction[]): Map<string, { expense: number; income: number }> {
  const m = new Map<string, { expense: number; income: number }>()
  for (const t of txs) {
    if (!isFlow(t)) continue
    const ym = monthOf(t.date)
    let e = m.get(ym)
    if (!e) {
      e = { expense: 0, income: 0 }
      m.set(ym, e)
    }
    if (t.type === 'expense') e.expense += t.amount
    else e.income += t.amount
  }
  return m
}

/** 有收支记录的月份，升序 */
export function monthsWithFlow(txs: Transaction[]): string[] {
  const set = new Set<string>()
  for (const t of txs) if (isFlow(t)) set.add(monthOf(t.date))
  return [...set].sort()
}

/** 最近 n 个月的收入/支出序列（含空月） */
export function monthlySeries(txs: Transaction[], endYm: string, n = 12): { ym: string; income: number; expense: number }[] {
  const months = lastMonths(n, endYm)
  const map = new Map(months.map((ym) => [ym, { ym, income: 0, expense: 0 }]))
  for (const t of txs) {
    if (!isFlow(t)) continue
    const row = map.get(monthOf(t.date))
    if (!row) continue
    if (t.type === 'income') row.income += t.amount
    else row.expense += t.amount
  }
  return months.map((ym) => map.get(ym)!)
}

/** 时间桶的结束日期：按日就是当天，按月是当月最后一天 */
export function bucketEnd(key: string, unit: Unit): string {
  return unit === 'day' ? key : monthRange(key).end
}

/**
 * 每个时间桶结束时的各账户余额与总额（从有记录以来累计，不受区间起点影响）。
 *
 * 合计**只加 accounts 里的账户**。别改回 totalOf(running)：applyTx 会给清单之外的
 * 账户也建一个键，统计页只传资产账户进来，白条的欠款就会悄悄混进「合计」，
 * 和首页「总资产」差出一个白条待还（2026-09-08 实测差 81.77，v1.1.0 白条上线就在了）。
 */
export function balanceSeries(
  txs: Transaction[],
  accounts: Account[],
  keys: string[],
  unit: Unit,
): { total: number[]; byAccount: Record<string, number[]> } {
  // 余额按钱真正到账那天走：指定了抵哪一笔的抵消在统计里挪到了那一笔的日子，曲线不跟着挪
  const dayOf = (t: Transaction) => bookedDate(t)
  const sorted = [...txs].sort((a, b) => (dayOf(a) < dayOf(b) ? -1 : dayOf(a) > dayOf(b) ? 1 : 0))
  const running: Record<string, number> = {}
  const byAccount: Record<string, number[]> = {}
  for (const a of accounts) {
    running[a.id] = 0
    byAccount[a.id] = []
  }
  const total: number[] = []
  let i = 0
  for (const k of keys) {
    const end = bucketEnd(k, unit)
    while (i < sorted.length && dayOf(sorted[i]) <= end) {
      applyTx(sorted[i], running)
      i++
    }
    let sum = 0
    for (const a of accounts) {
      const v = running[a.id] ?? 0
      byAccount[a.id].push(v)
      sum += v
    }
    total.push(sum)
  }
  return { total, byAccount }
}

/** 某个一级分类下的二级，按最近使用倒序，从未用过的按 sort */
/**
 * 某个一级分类下的二级，按**用得多少**排，不是按最近用过谁。
 *
 * 原来按最近使用排，用户的反馈是「上一次用了一个不常用的，这一次那个就排第一」——
 * 偶尔记一笔夜宵，第二天早餐就被挤到后面去了，每次都要重新找。
 * 按次数排就稳定：一笔只让次数 +1，蹿不到用了几十次的前面。
 *
 * 三级排序，都能一句话说清：
 *   1. 用得多的在前
 *   2. 用得一样多的，最近用过的在前
 *   3. 一次都没用过的，按分类管理页里的原有顺序
 *
 * 只数**最近 30 天**（用户 2026-09-21：「使用频次的时间范围是一个月」）。
 * 以前数全部历史，导进两年旧账之后 2023 年吃的 500 顿午餐把「午餐」永远压在第一。
 * 用滚动 30 天而不是日历月：日历月每到 1 号次数全部归零，那几天顺序回到原始排序，记账体验最差。
 * 30 天内一次都没用过的，按分类管理页里的原有顺序，不看更早的历史。
 */
export const USE_WINDOW_DAYS = 30

export function childOrderByUse(txs: Transaction[], cats: Category[], parentId: string, todayStr: string = today()): Category[] {
  const children = cats.filter((c) => c.parent_id === parentId && !c.is_archived)
  return orderByUse(txs, children, (id) => id, todayStr)
}

/**
 * 记一笔页顶上那排支出大类，规矩和 childOrderByUse 一样（用户 2026-10-16：「那一级大类，排序还是可以变动吧」）。
 * 记在二级上的那笔算它的大类，直接记在大类上的也算。分类管理页、统计页的顺序不跟着变。
 */
export function rootOrderByUse(txs: Transaction[], cats: Category[], todayStr: string = today()): Category[] {
  const roots = cats.filter((c) => c.kind === 'expense' && !c.parent_id && !c.is_archived)
  const parentOf = new Map(cats.map((c) => [c.id, c.parent_id ?? c.id]))
  return orderByUse(txs, roots, (id) => parentOf.get(id), todayStr)
}

/** 按最近 30 天的次数排 list；keyOf 把一笔的 category_id 换成 list 里的 id（换不到就不算） */
function orderByUse(txs: Transaction[], list: Category[], keyOf: (categoryId: string) => string | undefined, todayStr: string): Category[] {
  const uses = new Map<string, number>()
  const lastUse = new Map<string, string>()
  const from = addDays(todayStr, -USE_WINDOW_DAYS)
  for (const t of txs) {
    if (!t.category_id || t.date < from) continue
    const id = keyOf(t.category_id)
    if (!id) continue
    uses.set(id, (uses.get(id) ?? 0) + 1)
    const key = `${t.date}T${t.created_at}`
    const prev = lastUse.get(id)
    if (!prev || key > prev) lastUse.set(id, key)
  }
  return list.sort((a, b) => {
    const na = uses.get(a.id) ?? 0
    const nb = uses.get(b.id) ?? 0
    if (na !== nb) return nb - na
    // 走到这里两边次数相同。次数相同就意味着「都用过」或「都没用过」，
    // 所以不必再判断「一个用过一个没用过」——那种情况上面一行已经分出胜负了。
    const ua = lastUse.get(a.id)
    const ub = lastUse.get(b.id)
    if (ua && ub && ua !== ub) return ua < ub ? 1 : -1
    return a.sort - b.sort
  })
}

/** 账户最近一次核对/校准的时间（ISO），没有则 null */
export function lastCheck(txs: Transaction[], accountId: string): string | null {
  let best: string | null = null
  for (const t of txs) {
    if (t.type === 'adjust' && t.account_id === accountId && (!best || t.created_at > best)) best = t.created_at
  }
  return best
}

/**
 * 流水按日期分组（降序），附每日收支小计。
 * 小计按抵消后算，列表那一行照旧显示原样。指定了抵哪一笔的抵消，那一行还列在自己那天（钱真正到账的日子），
 * 小计却算回那一笔的那天（用户 2026-12-01 选的「方案1」：和首页日历、统计页对得上）。
 *
 * 只看一个月时，退款和它抵的那一笔可能不在同一个月：12 月退的 11 月的东西，看 12 月时 12/1 的小计不该扣它，
 * 看 11 月时 11/26 的小计要扣它——可它不在 11 月的列表里。所以：
 *   pool = 除了「哪个月」之外、别的条件都一样筛出来的那些（筛选、搜索照样管），小计从这里面算，
 *   「抵的是哪一笔」也只在 pool 里找：那一笔被筛选、搜索筛掉了，就当没指定、算在自己那天
 *   （不然选了「微信」，11/26 只列着一笔 30 的，小计却是 -20：被筛掉的那笔 50 的退款扣在了它头上）。
 * 小计只落在列表里有的日子上：算回去的那天在别的月份，看这个月时就不算它（看那个月时算）。
 * 不传 pool = 就用列表本身（老用法）。
 */
export function groupByDay(
  txs: Transaction[],
  opts: {
    pool?: readonly Transaction[]
    split?: ReadonlyMap<string, readonly Transaction[]> | null
    /**
     * 甲开着时：按同样的筛选、搜索条件筛过的那几片（流水页算好传进来）。给了就按它们算小计，不再从 split 里取——
     * 还款差额换成的支出带着那一单的分类，原来那条校准却会被分类筛选筛掉；挪到还款日的那几片，那天在筛选下可能一行都没有。
     * 那种日子也要列出来（items 为空、moved 里是那几片），不然这部分钱哪个月都不算，和统计页对不上（2026-12-09 审查抓到的）。
     */
    pieces?: readonly Transaction[] | null
    /** 只为 pieces 新开在这些日子上的分组（只看一个月时，别的月份的日子不开） */
    inView?: (date: string) => boolean
    /** 储值（lib/prepaid.prepaidAmounts）：这几笔在小计里按折算后的算，日子不变 */
    prepaid?: ReadonlyMap<string, { type: 'expense' | 'income'; amount: number }> | null
  } = {},
): { date: string; items: Transaction[]; expense: number; income: number; moved?: Transaction[] }[] {
  const map = new Map<string, Transaction[]>()
  for (const t of txs) {
    const arr = map.get(t.date)
    if (arr) arr.push(t)
    else map.set(t.date, [t])
  }
  const pool = opts.pool ?? txs
  const byId = new Map(pool.map((t) => [t.id, t]))
  const sums = new Map<string, { expense: number; income: number }>()
  const add = (day: string, p: Transaction) => {
    const s = sums.get(day) ?? { expense: 0, income: 0 }
    if (p.type === 'expense' || p.type === 'income') s[p.type] += p.amount
    sums.set(day, s)
  }
  if (opts.pieces) for (const p of opts.pieces) add(p.date, p)
  for (const raw of pool) {
    // 甲（白条支出按还款日算）：这笔被拆成了按还款日的几片（或还款差额换成了支出），小计按那几片算（流水页「做法1」）
    const pp = opts.prepaid?.get(raw.id)
    if (pp) {
      const s = sums.get(raw.date) ?? { expense: 0, income: 0 }
      s[pp.type] += pp.amount
      sums.set(raw.date, s)
      continue
    }
    const pieces = opts.split?.get(raw.id)
    if (pieces && opts.pieces) continue
    if (pieces) {
      for (const p of pieces) {
        if (p.type !== 'expense' && p.type !== 'income') continue
        const s = sums.get(p.date) ?? { expense: 0, income: 0 }
        s[p.type] += p.amount
        sums.set(p.date, s)
      }
      continue
    }
    const t = netFlow(raw)
    if (t.type !== 'expense' && t.type !== 'income') continue
    const day = t === raw ? raw.date : (offsetOriginOf(raw, byId)?.date ?? raw.date)
    const s = sums.get(day) ?? { expense: 0, income: 0 }
    s[t.type] += t.amount
    sums.set(day, s)
  }
  // 那几片里，原来那条不在当天列表里的（挪到还款日的、差额换成的支出）：流水页那天要说明一下这笔钱是哪来的
  const moved = new Map<string, Transaction[]>()
  for (const p of opts.pieces ?? []) {
    if (p.type !== 'expense' && p.type !== 'income') continue
    if (map.get(p.date)?.some((t) => t.id === p.split?.id)) continue
    if (!map.has(p.date) && !(opts.inView?.(p.date) ?? true)) continue
    moved.set(p.date, [...(moved.get(p.date) ?? []), p])
  }
  const days = [...new Set([...map.keys(), ...moved.keys()])].sort().reverse()
  return days.map((date) => {
    const items = (map.get(date) ?? []).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    const s = sums.get(date) ?? { expense: 0, income: 0 }
    return { date, items, expense: s.expense, income: s.income, moved: moved.get(date) ?? [] }
  })
}

/** 排序：日期降序，同日按创建时间降序 */
export function sortTxs(txs: Transaction[]): Transaction[] {
  return [...txs].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1
    return a.created_at < b.created_at ? 1 : -1
  })
}

export function typeSign(type: TxType): 1 | -1 | 0 {
  if (type === 'income') return 1
  if (type === 'expense') return -1
  return 0
}

/**
 * 记一笔页面「此刻该选中哪个分类」的兜底判断。支出大类、支出二级、收入分类三处共用。
 *
 * 规则：当前值仍在可选列表里就原样保留 → 否则退回记忆值（记忆值也得在列表里）→
 * 再不行取列表第一个 → 列表为空返回 null。
 * 归档掉一个大类后，页面上那排按钮一个都不高亮、下面挂的还是它的二级、点保存还能存进去，
 * 就是因为以前只判断「值为空才兜底」，没判断「值不为空但已经不在列表里」。
 *
 * ⚠️ editing 为 true 时原样返回 current，一个字都不许改。
 * 编辑一条旧记录时，分类是从那条记录本身回填的，而它用的分类完全可能已经被归档、
 * 不在列表里；这里要是「顺手纠正」一下，用户点「更新」就把这条历史记录的分类
 * 换成了另一个分类，而且毫不知情。和「新设备上编辑旧账把钱挪到中国银行」是同一类事故：
 * 兜底只许在新增时生效。
 */
export function pickCategoryId(o: {
  options: readonly { id: string }[]
  current: string | null
  remembered?: string | null
  editing: boolean
  /** 当前值和记忆值都用不了时，选列表第一个还是留空。留空 = 逼用户自己点一下 */
  fallbackFirst?: boolean
}): string | null {
  if (o.editing) return o.current
  const has = (id: string | null | undefined): id is string => !!id && o.options.some((c) => c.id === id)
  if (has(o.current)) return o.current
  if (has(o.remembered)) return o.remembered
  return o.fallbackFirst ? o.options[0]?.id ?? null : null
}

/**
 * 每个账户「本月进出多少、几笔」。给账户页每张卡的副标题用。
 *
 * 转账两头都算：从中行转到微信，中行是流出、微信是流入，两边都动了这个月的余额。
 * 校准（adjust）也算——它同样改变了余额，用户看到「本月 -1,271」应该能和余额变化对上。
 */
export function monthByAccount(txs: Transaction[], ym: string): Map<string, { delta: number; count: number }> {
  const out = new Map<string, { delta: number; count: number }>()
  const add = (id: string | null, delta: number): void => {
    if (!id) return
    const cur = out.get(id) ?? { delta: 0, count: 0 }
    out.set(id, { delta: cur.delta + delta, count: cur.count + 1 })
  }
  for (const t of txs) {
    if (!inMonth(t, ym)) continue
    if (t.type === 'income') add(t.account_id, t.amount)
    else if (t.type === 'expense') add(t.account_id, -t.amount)
    else if (t.type === 'adjust') add(t.account_id, t.amount)
    else if (t.type === 'transfer') {
      add(t.account_id, -t.amount)
      add(t.to_account_id, t.amount)
    }
  }
  return out
}

/** 各账户占总额的比例，只算正余额的部分（负余额画不进占比条）。合计为 0 时返回空数组。 */
export function balanceShares(bal: Record<string, number>, ids: string[]): { id: string; ratio: number }[] {
  const positives = ids.map((id) => ({ id, v: Math.max(0, bal[id] ?? 0) }))
  const total = positives.reduce((s, x) => s + x.v, 0)
  if (total <= 0) return []
  return positives.map(({ id, v }) => ({ id, ratio: v / total }))
}

// ---------- 白条 ----------

/** 白条账户：余额为负表示欠平台的钱 */
export function isCredit(a: Account): boolean {
  return a.kind === 'credit'
}

/** 资产账户和白条分开：账户页分两栏、记账页分两级、首页只把资产铺成卡 */
export function splitAccounts(accounts: Account[]): { assets: Account[]; credits: Account[] } {
  return { assets: accounts.filter((a) => !isCredit(a)), credits: accounts.filter(isCredit) }
}

/** 白条欠款合计（正数）。某个白条余额为正（多还了）不抵别家的欠款 */
export function debtOf(bal: Record<string, number>, credits: Account[]): number {
  return credits.reduce((s, a) => s + Math.max(0, -(bal[a.id] ?? 0)), 0)
}

export interface Installment {
  /** 第几期，从 1 起 */
  seq: number
  /** 共几期 */
  of: number
  /** 到期月 YYYY-MM */
  ym: string
  /** 到期日 YYYY-MM-DD */
  date: string
  /** 这一期的金额（分） */
  amount: number
}

/**
 * 一笔白条支出第 seq 期的到期日（seq 从 1 起）。
 *
 * 第 1 期 = 下单日之后最近的那个还款日，之后每期往后推一个月。
 * 京东还款日 17 号：9/6 下单 → 9/17 到期；9/20 下单 → 10/17。
 * **正好在还款日当天下单算下一个月的**——当天出账当天还不现实。
 *
 * repayDay 为空 = 这个账户没有固定还款日（拼多多先用后付，确认收货后几天逐笔扣）。
 * 这种不按月排期，到期日就是下单日本身；「还没还」由勾选结清来判定，
 * 见 dueOfTxInMonth。
 */
export function dueDateOf(date: string, repayDay: number | null, seq = 1): string {
  if (repayDay === null) return date
  const start = monthOf(date)
  // 先把还款日在下单那个月落实（填 31 时 2 月要落到 28），再和下单日比大小
  const first = date < dayInMonth(start, repayDay) ? start : shiftMonth(start, 1)
  return dayInMonth(shiftMonth(first, seq - 1), repayDay)
}

/**
 * 一笔白条支出的还款表。每期均分，除不尽的零头进最后一期。
 * installments 为空按 1 期算。到期日由 dueDateOf 按账户的还款日算。
 */
export function installmentPlan(
  t: Pick<Transaction, 'date' | 'amount' | 'installments'>,
  repayDay: number | null,
  /** 整单顺延一个还款日（本期已经还过款，平台把这单算进下一期）。见 paidThisCycle */
  defer = false,
): Installment[] {
  const n = Math.max(1, t.installments ?? 1)
  const base = Math.floor(t.amount / n)
  const rem = t.amount - base * n
  return Array.from({ length: n }, (_, i) => {
    const date = dueDateOf(t.date, repayDay, i + 1 + (defer && repayDay !== null ? 1 : 0))
    return { seq: i + 1, of: n, ym: monthOf(date), date, amount: base + (i === n - 1 ? rem : 0) }
  })
}

/**
 * 已经被某笔还款「勾选结清」的支出 id。
 * settles 挂在还款那一侧，所以删掉还款记录，这里自然就不再包含它了。
 * 只认还款转账。「已经付过了」那种校准不是整单结清，是给某一期打的标，见 markOf。
 */
export function settledIds(txs: Transaction[], ignoreRepayId?: string, accId?: string): Set<string> {
  const out = new Set<string>()
  // 只认「转进这个白条的转账」上挂的结清，并且只结清这个白条上的支出：
  // 还款或订单在记一笔页被改到别的白条、或改成别的类型以后，settles 原样留着，不核账户的话两个白条的账单都会错位
  const onAcc = accId ? new Set(txs.filter((t) => t.type === 'expense' && t.account_id === accId).map((t) => t.id)) : null
  for (const t of txs) {
    if (!t.settles || t.id === ignoreRepayId) continue
    if (accId && !(t.type === 'transfer' && t.to_account_id === accId)) continue
    for (const id of t.settles) if (!onAcc || onAcc.has(id)) out.add(id)
  }
  return out
}

/**
 * 「本期」的到期日 = 今天之后最近的那个还款日，**还款日当天算本期**。
 *
 * 和 dueDateOf 差一个等号：下单当天算下一期（当天出账当天还不现实），
 * 但还款日当天打开 App，你面对的正是今天要扣的这一笔。
 *
 * 这条把账单窗口从「日历月」换成「上一个还款日 → 下一个还款日」。旧口径下花呗
 * （还款日 1 号）9 月下的单第 1 期落在 10/1，于是「9 月账单」永远是空的——
 * 用户 2026-09-08 实测：面板整块空白，金额栏兜底填了全部欠款，看着像在催一次还清。
 *
 * repayDay 为 null（拼多多先用后付逐笔扣）没有「周期」这回事，返回 null。
 */
export function currentDueDate(todayStr: string, repayDay: number | null): string | null {
  if (repayDay === null) return null
  const d = dayInMonth(monthOf(todayStr), repayDay)
  return todayStr <= d ? d : dayInMonth(shiftMonth(monthOf(todayStr), 1), repayDay)
}

/**
 * 这笔白条支出下单时，它本来该归的那一期**是不是已经还过款了**。
 *
 * 是的话平台已经出了账单、这单只能进下一期，到期日整单顺延一个还款日。
 * 用户 2026-09-09 实测：9/9 还清 9/17 那期，当天再打白条，京东算的是 10/17。
 *
 * 判据只看**原始流水**——「(上一个还款日, 下单日] 之间有没有转进来过钱」，
 * 不看还款分配结果，所以不会和 creditBill 的「往前顶」互相咬：先定到期日，再分配。
 *
 * 同一天算「已还过」，不看录入先后：能还这期的账单说明账单早出了，当天买的东西
 * 平台本来就算下期；而录入顺序是可以补记的，不该拿它当业务判据。
 *
 * 只对开了 `defer_after_repay` 的账户生效（用户说只有京东这样），
 * 没有还款日的账户没有「周期」这回事，一律返回 false。
 *
 * 两条边界，都是这条规则拿「有没有还过款」当账单日的代价：
 * 1. App 读不到平台账单，只认你自己记的那笔转账。在平台还了钱却没记进来，规则不生效。
 * 2. **逾期还款会误伤**：8/17 那期拖到 8/20 才还，8/25 再下单会被推到 10/17，
 *    而平台那边多半还是 9/17——判据分不出这笔钱在还哪一期。按时或提前还款碰不到。
 */
export function paidThisCycle(t: Pick<Transaction, 'date'>, acc: Account, txs: Transaction[], ignoreRepayId?: string): boolean {
  if (!acc.defer_after_repay || acc.repay_day === null) return false
  const due = dueDateOf(t.date, acc.repay_day)
  const prevDue = dayInMonth(shiftMonth(monthOf(due), -1), acc.repay_day)
  return txs.some(
    (x) => x.type === 'transfer' && x.to_account_id === acc.id && x.id !== ignoreRepayId && x.date > prevDue && x.date <= t.date,
  )
}

/**
 * 这一单要不要整单顺延一个还款日。用户逐笔定过的（0015 `due_shift`，2026-12-01）听用户的：
 * 1 = 算下期、0 = 算本期；没定过的照旧走 paidThisCycle（京东那个开关）。
 */
export function deferOf(t: Pick<Transaction, 'date' | 'due_shift'>, acc: Account, txs: Transaction[], ignoreRepayId?: string): boolean {
  if (acc.repay_day === null) return false
  if (t.due_shift === 1) return true
  if (t.due_shift === 0) return false
  return paidThisCycle(t, acc, txs, ignoreRepayId)
}

/**
 * 「还款差额」那条校准挂在哪笔还款上（2026-12-01，用户选的「甲」）：金额和勾的对不上、用户说「不用还了 / 是利息」时，
 * 勾上的全部算还清，差额记一条这个白条上的校准，settles 存那笔还款的 id。
 * 只认白条上的校准、settles 指着一笔还进这个白条的转账；对不上就当普通校准。
 */
export function repayDiffOf(t: Transaction, acc: Account, repayIds: ReadonlySet<string>): string | null {
  if (t.type !== 'adjust' || t.account_id !== acc.id || !t.settles?.length) return null
  return repayIds.has(t.settles[0]) ? t.settles[0] : null
}

/**
 * 「已经付过了」的标（用户 2026-12-01 定的规矩）：这个白条上的一条校准，settles 指名哪一单、installments 写第几期，
 * 金额 = 点的时候这一期还欠的。**点哪一行就只动那一行**：creditBill 先把这笔钱给那一期，不进「往前顶」的池子，
 * 那一期原来从池子里分到的照旧，所以别的每一行的「已还」一分不变（credit.mark.test.ts 拿随机乱账守着）。
 *
 * 旧版本留下的（2026-12-01 当天的 v1.5.8 / v1.5.9）：没写第几期的，一次还清的单就是第 1 期；
 * 分期的按备注里自己写的「第 k/n 期」认（exact = false）。v1.5.9 那版点了不落在点的那期，同一期常被点了好几次，
 * 留下几条备注一模一样的：creditBill 让后来的那几条落到这一单别的还没打标的期上，钱只在这一单里，不跑到别的单上。
 * 连单都没指名的（v1.5.8 的分期）认不出来，就是一条普通校准（往前顶）——这种要修数据。
 * 「还款差额」那种校准的 settles 存的是还款 id、不是这个白条上的支出，不是标。
 */
export function markOf(t: Transaction, acc: Account, orders: ReadonlyMap<string, Transaction>): { order: Transaction; seq: number | null; exact: boolean } | null {
  if (t.type !== 'adjust' || t.account_id !== acc.id || t.settles?.length !== 1) return null
  const order = orders.get(t.settles[0])
  if (!order) return null
  const of = Math.max(1, order.installments ?? 1)
  if (t.installments != null) return { order, seq: t.installments, exact: true }
  if (of === 1) return { order, seq: 1, exact: true }
  const m = /第 (\d+)\/(\d+) 期$/.exec(t.note ?? '')
  return { order, seq: m && Number(m[2]) === of ? Number(m[1]) : null, exact: false }
}

/** 一期相对「本期」的位置 */
export type DueState = 'overdue' | 'current' | 'upcoming'

export interface BillRow {
  /** 这一行对应的那笔支出 */
  tx: Transaction
  /** 落在这一行的那一期（没有还款日的账户，seq/of 都是 1，到期日就是下单日） */
  due: Installment
  /** 能不能勾选结清：只有「一次还清」的订单能勾，分期按账单走 */
  selectable: boolean
  /** 逾期 / 本期 / 往后 */
  state: DueState
  /** 这一期被还款抵掉了多少（从最早一期往后顶算出来的），0 ≤ paid ≤ due.amount */
  paid: number
  /**
   * 本期还过一次款之后才下的单。
   *
   * 平台有账单周期，App 不知道那个截止日。还款日 17 号、13 号还完款、14 号又下一单，
   * 按「下单后最近的还款日」算它归本期，但实际上多半已经进了下一期账单——
   * 于是 App 显示「还差 ¥X」而平台那边其实已经结清了。
   * 逻辑不改（改了要引入账单日，那是另一个数据），只把这种行标出来让人自己判断。
   */
  afterRepay: boolean
  /**
   * 被哪笔还款勾选结清的（那笔还款的 id）。2026-12-01 起本期里被结清的单照样列着、算已还清
   * （长按「已经付过了」之后要看得见它变绿、能撤销）；逾期的、往后的结清了照旧不列。
   */
  settledBy: string | null
  /** 打在这一期上的「已经付过了」那几条记录的 id（撤销 = 全删掉）。没有就是空数组 */
  marks: string[]
  /**
   * 旧版本（v1.5.9）在这一期上重复记的那几条：备注也写的是这一期，但这一期已经被前一条占了，
   * 它们的钱只在这一单里补别的期的缺口。撤销这一期时一起删掉（不然删了前一条，后一条又顶上来）
   */
  dupes: string[]
  /** 这一期是被哪几笔钱、哪天抵掉的（按日子先后），加起来 = paid。见 creditPeriods */
  paidBy: PaidSlice[]
}

export interface CreditBill {
  /** 本期该还的行 = 到期日正好是本期的 ＋ 之前逾期没还完的。逾期的排在前面 */
  rows: BillRow[]
  /** 往后还没到期的期，按到期日从近到远。灰色只读，勾上就是提前还 */
  upcoming: BillRow[]
  /** 本期到期日；null = 这个账户没有固定还款日 */
  dueDate: string | null
  /** rows 各行金额之和 */
  total: number
  /** 其中已经逾期的部分 */
  overdueTotal: number
  /** 分配到 rows 上的还款 */
  paid: number
  /** 还差多少，最少 0 */
  left: number
  /** 已经顶到 upcoming 上的钱，也就是提前还的部分 */
  prepaid: number
  /** rows 里「本期还过款之后才下的单」合计，可能实际上要下期才还 */
  afterRepayTotal: number
}

/** 一期被哪笔钱、哪天抵掉了多少（creditBill 的 BillRow.paidBy；甲「白条支出按还款日算」靠它） */
export interface PaidSlice {
  /** 抵掉它的那条记录：还款转账 / 「已经付过了」的标 / 白条上的退款或往上的校准 */
  src: string
  /** 那条记录的日子 */
  date: string
  cents: number
}

/** 甲拆过的账本换回原始记录：每一片换成它指回的那条，同一条只留第一次出现的位置 */
/** 甲拆出来的几片换回原来那条，同一条只留一份（没开甲的账本原样返回内容） */
export function uniqueOriginals(book: readonly Transaction[]): Transaction[] {
  const seen = new Set<string>()
  const out: Transaction[] = []
  for (const t of book) {
    const o = t.split ?? t
    if (seen.has(o.id)) continue
    seen.add(o.id)
    out.push(o)
  }
  return out
}

/** creditPeriods 吐出来的一期：排好期、算好已还，还没按「今天」分本期 / 往后 */
export interface CoreRow {
  tx: Transaction
  due: Installment
  selectable: boolean
  settledBy: string | null
  paid: number
  paidBy: PaidSlice[]
  marks: string[]
  dupes: string[]
}

/** 排队用的一笔钱：按日子、再按录入先后 */
interface Chunk {
  src: string
  date: string
  created: string
  cents: number
}
const chunkCmp = (a: Chunk, b: Chunk) =>
  (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || (a.created < b.created ? -1 : a.created > b.created ? 1 : 0) || (a.src < b.src ? -1 : a.src > b.src ? 1 : 0)

/** 从排好队的几笔钱里依次取 want 分，记下每一分是谁出的 */
function draw(q: Chunk[], want: number, out: PaidSlice[]): number {
  let got = 0
  while (got < want && q.length) {
    const c = q[0]
    const g = Math.min(c.cents, want - got)
    if (g > 0) {
      const last = out.at(-1)
      if (last && last.src === c.src) last.cents += g
      else out.push({ src: c.src, date: c.date, cents: g })
      got += g
      c.cents -= g
    }
    if (c.cents <= 0) q.shift()
  }
  return got
}

/**
 * 白条账单的核心：每一单排好期，再算每一期已还多少、是谁还的。和「今天」无关（本期 / 往后由 creditBill 再分）。
 *
 * 钱的去向按这个顺序定，前一步给了的后一步不再给：
 * 1. 勾选结清（settles，一次还清的单）：整单算还清。
 * 2. 「已经付过了」的标：只给它点的那一期。
 * 3. 还款上勾了哪几期分期（settle_parts，0016）：这笔钱先给这几期（按到期先后），给满了剩下的才进池子。
 * 4. 池子（没指名的还款、勾选之外剩下的钱、白条上的退款和往上的校准）：从最早到期的一期往后顶。
 * 5. 旧版本重复点的标（spare）：只补自己那一单的缺口，最后还剩才往前顶。
 *
 * 池子里的钱按**日子先后**排队发，每一期记下是哪几笔钱抵掉的（paidBy）。发的总数和顺序跟按总额顶完全一样，
 * 所以各期「已还」不受影响，只是多知道了是谁、哪天还的。
 */
export function creditPeriods(book: Transaction[], acc: Account, ignoreRepayId?: string): CoreRow[] {
  // 进阶分析传进来的是 outerBook（抵消的已经换成另一边的负数），账单要原始流水：白条上的退款照旧当还款
  // 开了甲（白条支出按还款日算）的账本里，白条支出被拆成了几片、还款差额换成了支出：换回原来那条，同一条只留一份
  const orig = book.some((t) => t.split) ? uniqueOriginals(book) : book
  const txs = orig.some((t) => rawFlow(t) !== t) ? orig.map(rawFlow) : orig
  // 结清金额只算这个白条上的支出（同上）
  const amountOf = new Map(txs.filter((t) => t.type === 'expense' && t.account_id === acc.id).map((t) => [t.id, t.amount]))
  // 还款差额：挂在某笔还款上的校准，并进那笔还款里算（少付 +、多付 -）。这样勾上的单正好被抵掉，
  // 不会一部分算结清、差额又被当成没指名的还款往前顶到别的单上
  const repayIds = new Set(txs.filter((t) => t.type === 'transfer' && t.to_account_id === acc.id).map((t) => t.id))
  const diffOf = new Map<string, number>()
  for (const t of txs) {
    const r = repayDiffOf(t, acc, repayIds)
    if (r) diffOf.set(r, (diffOf.get(r) ?? 0) + t.amount)
  }
  const settledSum = (t: Transaction) => (t.settles ?? []).reduce((s, id) => s + (amountOf.get(id) ?? 0), 0)
  /**
   * 勾的一次还清的单不算「整单结清」、而是和勾的分期一样排在最后补的还款：
   * - 钱不够付勾的那几单（「下期再还」，或在别处把金额改小了）：以前照样整单结清、差的那点钱凭空消失，
   *   面板的「还差」比账户欠款少一截（2026-12-09 查出来的）。现在先补这几单，没补上的照旧欠着。
   * - 同时勾了分期的（0016 之后才有的记录）：整单结清会按全额扣这笔钱，那一单之前从池子分到的钱被挤到没勾的行上，
   *   勾的最后一期反倒差一截（面板预填的是「还欠多少」，2026-12-09 审查抓到的）。排在最后补就不会。
   * 只勾了一次还清的单、钱也够的老还款照旧整单结清（v1.5.14 的账一分不变）。
   */
  const shortRepay = new Set(
    txs
      .filter((t) => t.type === 'transfer' && t.to_account_id === acc.id && t.settles?.length)
      .filter((t) => t.settle_parts?.length || t.amount + (diffOf.get(t.id) ?? 0) < settledSum(t))
      .map((t) => t.id),
  )
  const settled = settledIds(shortRepay.size ? txs.filter((t) => !shortRepay.has(t.id)) : txs, ignoreRepayId, acc.id)
  const orders = new Map(txs.filter((t) => t.type === 'expense' && t.account_id === acc.id).map((t) => [t.id, t]))

  const flat: { tx: Transaction; due: Installment; selectable: boolean; settledBy: string | null }[] = []
  // 哪一单被哪笔还款结清了（同一单被两笔指名时认先记的那笔，和 settledIds 一样只认还进这个白条的转账）
  const settledByOf = new Map<string, string>()
  for (const t of txs) {
    if (t.type !== 'transfer' || t.to_account_id !== acc.id || t.id === ignoreRepayId || shortRepay.has(t.id)) continue
    for (const id of t.settles ?? []) if (settled.has(id) && !settledByOf.has(id)) settledByOf.set(id, t.id)
  }
  /** 「已经付过了」的标，等排好期再落到具体那一期上 */
  const marks: { t: Transaction; order: Transaction; seq: number | null; exact: boolean }[] = []
  /** 没指明给谁的钱，排队从最早一期往后顶 */
  const pool: Chunk[] = []
  /** 勾了分期的还款，排好期再按勾的那几期发 */
  const partRepays: { t: Transaction; cents: number; keys: string[] }[] = []
  const chunk = (t: Transaction, cents: number): Chunk => ({ src: t.id, date: t.date, created: t.created_at, cents })
  for (const t of txs) {
    if (t.type === 'transfer' && t.to_account_id === acc.id) {
      if (t.id === ignoreRepayId) continue
      const short = shortRepay.has(t.id)
      const cents = Math.max(0, t.amount + (diffOf.get(t.id) ?? 0) - (short ? 0 : settledSum(t)))
      // 钱不够的：勾的一次还清的单（第 1 期）和勾的分期一起，排在最后补
      const keys = [...(short ? (t.settles ?? []).map((id) => `${id}#1`) : []), ...(t.settle_parts ?? [])]
      if (keys.length) partRepays.push({ t, cents, keys })
      else if (cents > 0) pool.push(chunk(t, cents))
      continue
    }
    // 白条上的退款（income）和往上校准（adjust 为正）也抵欠款：当作没指名的还款往前顶，
    // 否则账户标题的「欠 ¥X」和面板的「本期该还」对不上
    // 挂在还款上的差额已经并进那笔还款了（改那笔还款时连它一起当不存在）
    if (repayDiffOf(t, acc, repayIds)) continue
    // 「已经付过了」的标：钱只给它点的那一期，不进池子（下面排好期再落）
    const mk = markOf(t, acc, orders)
    if (mk) {
      marks.push({ t, ...mk })
      continue
    }
    if (t.account_id === acc.id && (t.type === 'income' || (t.type === 'adjust' && t.amount > 0))) {
      pool.push(chunk(t, t.amount))
      continue
    }
    if (t.type !== 'expense' || t.account_id !== acc.id) continue
    const selectable = Math.max(1, t.installments ?? 1) === 1
    const settledBy = settled.has(t.id) ? (settledByOf.get(t.id) ?? null) : null
    // 到期日先定死（只看原始流水），再去做还款往前顶，两步不互相咬
    // ignoreRepayId 也要传进去：点一笔还款进去改勾选时，看到的必须是「当它不存在」的账单，
    // 到期日同样得当它不存在——否则「改」和「删了再看」两条路会给出不同的排期
    for (const due of installmentPlan(t, acc.repay_day, deferOf(t, acc, txs, ignoreRepayId))) flat.push({ tx: t, due, selectable, settledBy })
  }

  // 到期日从早到晚排队，同一天按下单先后。往前顶就是按这个顺序发钱
  // 同一天按下单日期、再按录入先后、再按 id；三态比较器，相等返回 0（补记的老订单不能排到晚下单的后面）
  flat.sort(
    (a, b) =>
      (a.due.date < b.due.date ? -1 : a.due.date > b.due.date ? 1 : 0) ||
      (a.tx.date < b.tx.date ? -1 : a.tx.date > b.tx.date ? 1 : 0) ||
      (a.tx.created_at < b.tx.created_at ? -1 : a.tx.created_at > b.tx.created_at ? 1 : 0) ||
      (a.tx.id < b.tx.id ? -1 : a.tx.id > b.tx.id ? 1 : 0),
  )

  // 把「已经付过了」的标落到具体那一期。写了第几期的（新记录）就是那一期；旧记录按备注认，
  // 那一期已经被前一条占了（v1.5.9 同一期点了好几次），重复的那几条不当标，只在这一单里补缺口（spare）
  const keyOf = (id: string, seq: number) => `${id}#${seq}`
  const indexOf = new Map(flat.map((f, i) => [keyOf(f.tx.id, f.due.seq), i]))
  const markOn = new Map<string, { cents: number; ids: string[]; chunks: Chunk[] }>()
  /** 标的钱给满那一期还多出来的（旧版本重复点出来的）：只留在它自己那一单里，补这一单还没付满的期 */
  const spare = new Map<string, { ids: string[]; chunks: Chunk[] }>()
  /** 旧记录在某一期上重复记的那几条（按它们备注里写的那一期） */
  const dupesOf = new Map<string, string[]>()
  const addSpare = (orderId: string, ids: string[], chunks: Chunk[]) => {
    const o = spare.get(orderId) ?? { ids: [], chunks: [] }
    o.ids.push(...ids)
    o.chunks.push(...chunks.filter((c) => c.cents > 0))
    spare.set(orderId, o)
  }
  marks.sort((a, b) => (a.t.created_at < b.t.created_at ? -1 : a.t.created_at > b.t.created_at ? 1 : a.t.id < b.t.id ? -1 : 1))
  for (const m of marks) {
    const ofOrder = flat.some((f) => f.tx.id === m.order.id)
    const wanted = m.seq === null ? null : keyOf(m.order.id, m.seq)
    // 旧记录：备注里那一期没被占才算它的标；占了（重复点的）或认不出来，key 为空 → 下面进 spare
    const key = m.exact || (wanted && !markOn.has(wanted)) ? wanted : null
    if (!m.exact && wanted && key === null) dupesOf.set(wanted, [...(dupesOf.get(wanted) ?? []), m.t.id])
    const c = chunk(m.t, Math.max(0, m.t.amount))
    // 被还款勾选整单结清了的单：标的钱当普通校准往前顶（那一单已经算还清，账照样对得上）
    if (settled.has(m.order.id) || !ofOrder) {
      if (c.cents > 0) pool.push(c)
      continue
    }
    // 对不上任何一期（单被改成了别的期数、旧记录重复点的），钱留在这一单里补没付满的期
    if (!key || !indexOf.has(key)) {
      addSpare(m.order.id, [m.t.id], [c])
      continue
    }
    const o = markOn.get(key) ?? { cents: 0, ids: [], chunks: [] }
    o.cents += m.t.amount
    o.ids.push(m.t.id)
    o.chunks.push(c)
    markOn.set(key, o)
  }
  // 标的钱先给那一期，最多给满这一期；多出来的留在这一单里
  const preOf: number[] = []
  const paidBy: PaidSlice[][] = flat.map(() => [])
  for (const [i, f] of flat.entries()) {
    const o = markOn.get(keyOf(f.tx.id, f.due.seq))
    preOf[i] = 0
    if (!o) continue
    const q = o.chunks.filter((c) => c.cents > 0)
    preOf[i] = draw(q, Math.min(Math.max(0, o.cents), f.due.amount), paidBy[i])
    if (o.cents > f.due.amount) addSpare(f.tx.id, o.ids, q)
  }

  pool.sort(chunkCmp)

  // 第一遍：每一期先拿自己的标，再按老规矩从池子里往前顶，最后这一单多出来的标补缺口（先让往前顶的照旧分，
  // 补缺口不会把原来分到这一期的还款挤出去）
  const paidOf: number[] = []
  for (const [i, f] of flat.entries()) {
    // 结清了的单整单算还清，不从池子里拿钱（结清优先于往前顶）
    if (f.settledBy) {
      paidOf[i] = f.due.amount
      paidBy[i] = [{ src: f.settledBy, date: txs.find((t) => t.id === f.settledBy)?.date ?? f.tx.date, cents: f.due.amount }]
      continue
    }
    let paid = preOf[i]
    paid += draw(pool, f.due.amount - paid, paidBy[i])
    const sp = spare.get(f.tx.id)
    if (sp) paid += draw(sp.chunks, f.due.amount - paid, paidBy[i])
    paidOf[i] = paid
  }
  // 第二遍：这一单全付满了还剩的标（极少见），只好当没指名的还款往前顶，账才对得上
  const fill = (q: Chunk[]) => {
    q.sort(chunkCmp)
    for (const [i, f] of flat.entries()) {
      if (!q.length) break
      if (f.settledBy || paidOf[i] >= f.due.amount) continue
      paidOf[i] += draw(q, f.due.amount - paidOf[i], paidBy[i])
    }
  }
  fill([...spare.values()].flatMap((o) => o.chunks).filter((c) => c.cents > 0))
  // 勾了分期的还款（0016）：别的钱全部照老规矩分完以后，补满勾的那几期（按到期先后；同一期被两笔勾了，先记的先补）。
  // 必须排在最后：先给勾的那几期的话，它们从池子（或旧标余钱）里少拿的钱会顺着往后顶到没勾的期上——「没勾的一分不动」就破了。
  // 补完还剩的（多还了，或勾的那期已经被别的钱还满了）最后往前顶
  const extra: Chunk[] = []
  // 先记的先补（按录入先后，不按日子：补记一笔日子更早的，不该抢走已经记过的那笔补上的期）
  partRepays.sort((a, b) => (a.t.created_at < b.t.created_at ? -1 : a.t.created_at > b.t.created_at ? 1 : a.t.id < b.t.id ? -1 : a.t.id > b.t.id ? 1 : 0))
  for (const { t, cents, keys } of partRepays) {
    const q = [chunk(t, cents)]
    const idx = [...new Set(keys)]
      .map((k) => indexOf.get(k))
      .filter((i): i is number => i !== undefined && !flat[i].settledBy)
      .sort((a, b) => a - b)
    for (const i of idx) paidOf[i] += draw(q, flat[i].due.amount - paidOf[i], paidBy[i])
    if (q.length && q[0].cents > 0) extra.push(q[0])
  }
  fill(extra)

  return flat.map((f0, i) => {
    const mk = markOn.get(keyOf(f0.tx.id, f0.due.seq))
    /**
     * 这一期显示「已经付过了 · 哪天」、能撤销的，只看打在它身上的标（最近那条）。被重复的旧记录补满的期不算：
     * 那几条的钱可能同时补着好几期，挂上来的话撤销一期会连带别的期一起变回没还（2026-12-01 第二轮审查抓到的）
     */
    const by = mk?.ids.at(-1) ?? null
    return {
      ...f0,
      // 这一期被「已经付过了」的标补满了，也算是被那条记录结清的（划到「已经付过了」那一栏、能撤销）
      settledBy: f0.settledBy ?? (by && paidOf[i] >= f0.due.amount ? by : null),
      paid: paidOf[i],
      paidBy: paidBy[i],
      marks: mk?.ids ?? [],
      dupes: dupesOf.get(keyOf(f0.tx.id, f0.due.seq)) ?? [],
    }
  })
}

/**
 * 某个白条账户此刻的账单。面板按它来画：**一行 = 一期**，
 * 分期订单每期各占一行，所以各行加起来正好等于「本期该还」。
 *
 * 还款**从最早一期往后顶**，不再按「转账发生在哪个月」对账。旧口径漏了三种情况，
 * 都是 2026-09-08 实测出来的：提前还清之后每个月还继续要钱（而分期不能勾选结清，
 * 消都消不掉）、拼多多跨月还款不算数、京东逾期那一期下个月直接从账单里消失。
 *
 * 「勾选结清」和勾了的分期（settle_parts）怎么分钱，见 creditPeriods。
 *
 * @param ignoreRepayId 正在修改的那笔还款。它的金额和它结清的订单都当作不存在，
 * 否则改勾选时那几单根本不显示、金额也预填不对。
 */
export function creditBill(book: Transaction[], acc: Account, todayStr: string, ignoreRepayId?: string): CreditBill {
  const dueDate = currentDueDate(todayStr, acc.repay_day)
  // 本期窗口的起点，只用来判 afterRepay：上一个还款日之后、本期到期日之前的还款才算数
  const prevDue = dueDate === null || acc.repay_day === null ? null : dayInMonth(shiftMonth(monthOf(dueDate), -1), acc.repay_day)
  const repayDates =
    prevDue === null
      ? []
      : book.filter((t) => t.type === 'transfer' && t.to_account_id === acc.id && t.id !== ignoreRepayId && t.date > prevDue && t.date <= dueDate!).map((t) => t.date)

  const rows: BillRow[] = []
  const upcoming: BillRow[] = []
  for (const f of creditPeriods(book, acc, ignoreRepayId)) {
    const paid = f.paid
    const state: DueState =
      dueDate === null
        ? f.due.date <= todayStr
          ? 'current'
          : 'upcoming'
        : f.due.date < dueDate
          ? 'overdue'
          : f.due.date === dueDate
            ? 'current'
            : 'upcoming'
    // 只对有还款日的账户判：先用后付逐笔扣，没有「账单周期」这回事
    // 用户已经定过「算本期 / 算下期」的不再提醒
    const afterRepay = state !== 'upcoming' && !f.settledBy && f.due.seq === 1 && f.tx.due_shift == null && repayDates.some((d) => d < f.tx.date)
    const row: BillRow = { ...f, state, paid, afterRepay }
    // 结清了的在本期、往后都列着（划在「已经付过了」那一栏，能撤销）；逾期的结清了不列，免得堆历史
    if (f.settledBy && state === 'overdue') continue
    if (state === 'upcoming') upcoming.push(row)
    // 逾期但已经还完的不再列出来，否则拖过一年账单里会堆着十二行早就还清的历史。
    // 本期那一行还完了照样留着，「本期该还 6.66 / 已还 6.66」要看得见才知道自己没漏还
    // 没有还款日的账户（拼多多先用后付）：过了下单日的一律是 current，永远不会变 overdue，
    // 还完的单要在这里退场，否则「本期该还」越积越大、面板默认勾上一年的历史订单
    else if (dueDate === null && paid >= f.due.amount && f.due.date < todayStr) continue
    else if (state === 'current' || paid < f.due.amount) rows.push(row)
  }

  // 逾期的排在本期前面；组内先按到期日（欠得最久的在最上面），同一天再按下单日期倒序，
  // 和流水页一致。比较器必须**自洽**：一张分期订单的每一期 tx.date / created_at 全都相同，
  // 拿「相等就返回 -1」那种写法排会被 sort 打乱（2026-09-08 实测第 3 期跑到了第 1 期前面）。
  const rank = (r: BillRow) => (r.state === 'overdue' ? 0 : 1)
  const cmp = (a: BillRow, b: BillRow) =>
    rank(a) - rank(b) ||
    (a.due.date < b.due.date ? -1 : a.due.date > b.due.date ? 1 : 0) ||
    (a.tx.date > b.tx.date ? -1 : a.tx.date < b.tx.date ? 1 : 0) ||
    (a.tx.created_at > b.tx.created_at ? -1 : a.tx.created_at < b.tx.created_at ? 1 : 0) ||
    a.due.seq - b.due.seq
  rows.sort(cmp)
  upcoming.sort(cmp)

  const total = rows.reduce((s, r) => s + r.due.amount, 0)
  const paid = rows.reduce((s, r) => s + r.paid, 0)
  return {
    rows,
    upcoming,
    dueDate,
    total,
    overdueTotal: rows.reduce((s, r) => s + (r.state === 'overdue' ? r.due.amount : 0), 0),
    paid,
    left: Math.max(0, total - paid),
    prepaid: upcoming.reduce((s, r) => s + r.paid, 0),
    afterRepayTotal: rows.reduce((s, r) => s + (r.afterRepay ? r.due.amount : 0), 0),
  }
}

/** 此刻各白条账户还差多少。还清了的不列出来 */
export function dueNow(txs: Transaction[], credits: Account[], todayStr: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const a of credits) {
    const left = creditBill(txs, a, todayStr).left
    if (left > 0) out.set(a.id, left)
  }
  return out
}

/**
 * 预告「再还这么多钱会抵到哪几期」。面板上跟着输入框实时变，
 * 让用户在按下「记这笔还款」之前就知道钱的去向，不用先记一笔再看。
 *
 * 分配规则和 creditBill 里的一模一样：从最早一期往后顶，跳过已经还完的。
 * 返回的最后一项若是 `null` 期，表示这笔钱比欠款还多，多出来的部分列在 extra。
 */
export function previewRepay(bill: CreditBill, cents: number): { hits: { due: Installment; amount: number; tx: Transaction }[]; extra: number } {
  const hits: { due: Installment; amount: number; tx: Transaction }[] = []
  let left = Math.max(0, cents)
  // 和 creditPeriods 往前顶同一个顺序：到期日、下单日、录入先后、id（面板上列的顺序不一样，按面板顺序预告会和记完的分法对不上）
  const order = [...bill.rows, ...bill.upcoming].sort(
    (a, b) =>
      (a.due.date < b.due.date ? -1 : a.due.date > b.due.date ? 1 : 0) ||
      (a.tx.date < b.tx.date ? -1 : a.tx.date > b.tx.date ? 1 : 0) ||
      (a.tx.created_at < b.tx.created_at ? -1 : a.tx.created_at > b.tx.created_at ? 1 : 0) ||
      (a.tx.id < b.tx.id ? -1 : a.tx.id > b.tx.id ? 1 : 0),
  )
  for (const r of order) {
    if (left <= 0) break
    const need = r.due.amount - r.paid
    if (need <= 0) continue
    const amount = Math.min(left, need)
    left -= amount
    hits.push({ due: r.due, amount, tx: r.tx })
  }
  return { hits, extra: left }
}

/**
 * 把账单行按到期日分组。面板上「往后还有 N 期」一长条列下来，
 * 分期多了之后 11/1 和 12/1 的行混在一起看不出断点（用户 2026-09-08 反馈）。
 * 已经排好序，这里只是切段，不再排一次。
 */
export function groupByDue(rows: BillRow[]): { date: string; rows: BillRow[]; total: number }[] {
  const out: { date: string; rows: BillRow[]; total: number }[] = []
  for (const r of rows) {
    const last = out[out.length - 1]
    if (last && last.date === r.due.date) {
      last.rows.push(r)
      last.total += r.due.amount
    } else out.push({ date: r.due.date, rows: [r], total: r.due.amount })
  }
  return out
}
