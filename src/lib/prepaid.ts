// 储值（0018，2026-12-10 用户看可点原型定的）。纯函数，不依赖 store / api。
//
// 记法：
// - 储值 = 一笔普通收入或支出，带 `prepaid_face`（到账金额，含赠送）。钱照常从账户扣（或进账户）。
// - 扣储值 = 同一边的一笔收支，**不挂账户**，`settles = [那笔储值的 id]`，金额 = 原价（店里扣的）。
// - 校准储值余额 = 一条**不挂账户**的 adjust，`settles = [那笔储值的 id]`，amount = 余额变化（负 = 少了）。
//   当作「没记的一笔扣储值」（少了 = 扣，多了 = 退回），和普通扣储值走同一套折算。
//
// 统计口径（用户 2026-12-10：「扣费是 x 乘以比例的结果 a，就按 a 入账，充值那天 = 300 − Σa」）：
// - 每笔扣储值计 a = 原价 × 实付 / 到账，算在它自己那天、自己的分类。
// - 零头按「累计到这一笔」四舍五入：a_i = round(累计_i × 实付 / 到账) − round(累计_{i−1} × 实付 / 到账)，
//   所以任何时候 Σa + 留在储值那天的 = 实付，用完时一分不差（prepaid.test.ts 拿乱账守着）。
// - 储值那天只留「实付 − Σa」。收入储值同理（收入那天变小）。
// - 余额不够不让记（记一笔页拦）；旧数据里超出到账金额的部分（比如事后改小了储值）照原价计。
//
// 余额：只有储值那笔动账户。prepaidBook 把储值那笔换成「留在那天的」之后，再在同一天补一条只动余额的
// adjust（id `<储值 id>@pp`），所以每个账户每天的余额都和不换时一模一样；扣储值那几笔不挂账户，不动余额。
//
// 储值和「抵消」「外面隐藏」不能同时开（记一笔页互斥），白条账户付的不能开储值，所以这里不管那几种组合。
import type { Transaction } from '../types'

export const isPrepaid = (t: Pick<Transaction, 'type' | 'prepaid_face'>): boolean => (t.type === 'expense' || t.type === 'income') && t.prepaid_face != null

/** 这一笔是扣哪一笔储值的（扣储值或校准），对不上就是 null */
export function prepaidIdOf(t: Transaction, byId: ReadonlyMap<string, Transaction>): string | null {
  if (t.prepaid_face != null || t.account_id !== null || !t.settles?.length) return null
  const r = byId.get(t.settles[0])
  if (!r || r.id === t.id || !isPrepaid(r)) return null
  if (t.type === 'adjust') return r.id
  if ((t.type !== 'expense' && t.type !== 'income') || t.is_offset === true) return null
  // 只扣同一边的：支出扣支出储值，收入扣收入储值
  return r.type === t.type ? r.id : null
}

export interface PrepaidUse {
  tx: Transaction
  /** 计入收支的（分）：折算后的 a，加上超出到账金额的部分；校准「多了」时是负的 */
  counted: number
  /** 超出到账金额、照原价计的部分（校准把超出的退回来时是负的；页面上只在 > 0 时提示） */
  over: number
  /** 是校准（不是扣储值） */
  cal: boolean
  /** 储值余额变了多少（扣 = 正，退回 = 负） */
  delta: number
}

export interface PrepaidCard {
  r: Transaction
  paid: number
  face: number
  /** 已经扣掉的到账金额 */
  used: number
  /** 余额 = 到账 − 已扣 */
  left: number
  /** 留在储值那天的 = 实付 − Σa */
  remain: number
  uses: PrepaidUse[]
  closed: boolean
}

/** 同一天的按录入先后（和白条那边一样的三态比较器） */
const byTime = (a: Transaction, b: Transaction): number =>
  (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** 每一笔储值：扣过哪几笔、各计多少、还剩多少。book 要整本（扣它的那几笔要在里面） */
export function prepaidCards(book: readonly Transaction[]): Map<string, PrepaidCard> {
  const out = new Map<string, PrepaidCard>()
  for (const t of book) {
    if (!isPrepaid(t)) continue
    const face = Math.max(t.prepaid_face!, t.amount)
    out.set(t.id, { r: t, paid: t.amount, face, used: 0, left: face, remain: t.amount, uses: [], closed: t.prepaid_closed === true })
  }
  if (!out.size) return out
  const byId = new Map(book.map((t) => [t.id, t]))
  for (const t of [...book].sort(byTime)) {
    const rid = prepaidIdOf(t, byId)
    if (!rid) continue
    const c = out.get(rid)!
    const delta = t.type === 'adjust' ? -t.amount : t.amount
    const before = c.used
    const after = before + delta
    // 只有 [0, 到账] 里的那段按比例折算；超出到账的照原价，退回到 0 以下的不算（不会出现，校准拦着）
    const scaled = (n: number) => Math.round((Math.min(Math.max(n, 0), c.face) * c.paid) / c.face)
    const beyond = (n: number) => Math.max(0, n - c.face)
    const over = beyond(after) - beyond(before)
    c.uses.push({ tx: t, counted: scaled(after) - scaled(before) + over, over, cal: t.type === 'adjust', delta })
    c.used = after
  }
  for (const c of out.values()) {
    c.left = c.face - c.used
    c.remain = c.paid - Math.round((Math.min(Math.max(c.used, 0), c.face) * c.paid) / c.face)
  }
  return out
}

/** 流水页每一行、每日小计用：这一笔在统计里算哪一边、多少（储值 → 留在那天的，扣储值 → a，校准 → 那一边的 a） */
export function prepaidAmounts(cards: ReadonlyMap<string, PrepaidCard>): Map<string, { type: 'expense' | 'income'; amount: number }> {
  const m = new Map<string, { type: 'expense' | 'income'; amount: number }>()
  for (const c of cards.values()) {
    const type = c.r.type as 'expense' | 'income'
    m.set(c.r.id, { type, amount: c.remain })
    for (const u of c.uses) m.set(u.tx.id, { type, amount: u.counted })
  }
  return m
}

/**
 * 统计用的账本：储值那笔换成留在那天的（再补一条只动余额的 adjust），扣储值换成 a，校准换成那一边、储值那个分类的一笔。
 * 日期一律不动。没有储值就原样返回同一个数组。
 */
export function prepaidBook(book: Transaction[]): Transaction[] {
  const cards = prepaidCards(book)
  if (!cards.size) return book
  const rep = new Map<string, Transaction[]>()
  for (const c of cards.values()) {
    const moved = c.paid - c.remain
    const keep: Transaction[] = [{ ...c.r, amount: c.remain }]
    if (moved && c.r.account_id) {
      keep.push({ ...c.r, id: `${c.r.id}@pp`, type: 'adjust', amount: c.r.type === 'expense' ? -moved : moved, category_id: null, prepaid_face: null, prepaid_closed: null })
    }
    rep.set(c.r.id, keep)
    for (const u of c.uses) {
      rep.set(u.tx.id, [u.cal ? { ...u.tx, type: c.r.type, amount: u.counted, category_id: c.r.category_id } : { ...u.tx, amount: u.counted }])
    }
  }
  return book.flatMap((t) => rep.get(t.id) ?? [t])
}

/** 扣储值时列哪几笔：同一边、没有「不再抵扣」的（正在扣的那笔不管关没关都列） */
export function prepaidChoices(cards: ReadonlyMap<string, PrepaidCard>, type: 'expense' | 'income', opts: { selfId?: string; keep?: string | null } = {}): { open: PrepaidCard[]; closed: PrepaidCard[] } {
  const mine = [...cards.values()].filter((c) => c.r.type === type && c.r.id !== opts.selfId).sort((a, b) => byTime(b.r, a.r))
  return { open: mine.filter((c) => !c.closed || c.r.id === opts.keep), closed: mine.filter((c) => c.closed && c.r.id !== opts.keep) }
}

/** 删一笔之前：扣过的储值不能删（扣它的那几笔会没了来源） */
export function prepaidBlocksDelete(book: readonly Transaction[], id: string): string | null {
  const t = book.find((x) => x.id === id)
  if (!t || !isPrepaid(t)) return null
  const byId = new Map(book.map((x) => [x.id, x]))
  const n = book.filter((x) => prepaidIdOf(x, byId) === id).length
  return n ? `这笔储值已经扣过${n}次，不能删除。不用了请在扣储值的列表里长按它，选「不再抵扣」` : null
}

const mdOf = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`

/** 储值相关的记录（储值本身、扣储值、储值校准）：不能「外面隐藏」、不能抵消 */
export function isPrepaidRelated(t: Transaction, byId: ReadonlyMap<string, Transaction>): boolean {
  return t.prepaid_face != null || prepaidIdOf(t, byId) !== null
}

/** 把 t 挪到 date 行不行：扣储值不能早于储值那天，扣过的储值不能挪到扣它的日子之后 */
export function prepaidDateProblem(book: readonly Transaction[], t: Transaction, date: string): string | null {
  const byId = new Map(book.map((x) => [x.id, x]))
  const rid = prepaidIdOf(t, byId)
  if (rid) {
    const r = byId.get(rid)!
    return date < r.date ? `扣储值的日子不能早于储值那天（${mdOf(r.date)}）` : null
  }
  if (t.prepaid_face == null) return null
  const first = book.filter((x) => x.id !== t.id && prepaidIdOf(x, byId) === t.id).reduce<string | null>((m, x) => (m === null || x.date < m ? x.date : m), null)
  return first !== null && date > first ? `这笔储值${mdOf(first)}已经扣过，日子不能挪到那之后` : null
}
