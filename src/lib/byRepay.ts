// 甲：白条支出按还款日算（用户 2026-12-09：「类似财报的折旧摊销……9.10 有一个 3000 的花销，分三期，
// 10.10 还了 1000，那么 9.10 就记为花销 2000，10.10 1000」；问题「过去的月份会跟着变」用户说没关系）。
//
// 规则：一笔**分期**的白条支出，哪笔钱把它还掉了，就算在那笔钱的日子；还没还掉的部分留在下单日。
// **一次还清的单（installments 空或 1）永远留在下单日、原金额**（用户 2026-12-29：「那个功能，只是分期还款才这么做的」；
// 之前一次还清的也挪，12/19 下的花呗单 1/2 还，整笔跑到 1 月）。判断只走 `splitsOnRepay`。
// 「哪笔钱还掉了哪一期」完全照白条面板的分法（compute.creditPeriods 的 paidBy），面板上看到的就是统计里算的。
//
// 只改「花了多少、算在哪天」，**不改任何一条记录，余额一分不变**：
// - 拆出来的每一片 booked 记着下单日，余额曲线按 bookedDate 走，几片加起来 = 原来那笔，所以每天的余额都不变；
// - 还款差额那条校准（少付「不用还了」为正、多付「利息 / 手续费」为负）换成金额相反的支出：
//   校准 +1 和支出 −1 对余额是同一回事，统计里却能看见「实际只扣了 29」。
//   差额算在哪一单：校准的 settles 第二项指名了就是那一单，没指名按那笔还款分给各单的钱按比例拆；
//   多付的部分设了「利息 / 手续费」分类就整笔算到那个分类。
// - 指定了「抵哪一笔」的退款，抵的是白条上的单时，不再挪到下单那天（下单那天的钱已经按还款日挪走了），留在退款那天。
//
// 纯函数，只吃 outerBook 那本账（netBook 之后）。
import type { Account, Transaction } from '../types'
import { creditPeriods, isCredit, offsetLinkOf, repayDiffOf } from './compute'

export interface RepayOpts {
  /** 多付（利息 / 手续费）的差额整笔算到这个分类；null = 按比例算进那几单 */
  interestCat?: string | null
  /**
   * 要拆的白条，含归档的（useRepayOpts 给的）。不给就从传进来的 accounts 里挑。
   * 首页、流水、进阶分析、助手传的是没归档的账户，统计页传的是全部：不统一的话，白条一归档，几页的数就对不上（2026-12-09 审查抓到的）
   */
  credits?: readonly Account[]
}

/** 这一单开了甲要不要按还款日拆：只有分期的（2 期及以上）。一次还清的留在下单日 */
export function splitsOnRepay(order: Transaction): boolean {
  return (order.installments ?? 1) > 1
}

/** 把 total 分按权重拆开，分到分，零头给权重最大的那几个（最大余数法），和 = total */
export function splitByWeight(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0)
  if (sum <= 0 || !weights.length) return weights.map(() => 0)
  const sign = total < 0 ? -1 : 1
  const abs = Math.abs(total)
  const raw = weights.map((w) => (abs * w) / sum)
  const out = raw.map(Math.floor)
  let left = abs - out.reduce((s, x) => s + x, 0)
  const order = raw.map((r, i) => [r - Math.floor(r), weights[i], i] as const).sort((a, b) => b[0] - a[0] || b[1] - a[1] || a[2] - b[2])
  for (const [, , i] of order) {
    if (left <= 0) break
    out[i]++
    left--
  }
  return out.map((x) => x * sign)
}

/**
 * 每条要换掉的记录 → 换成的几条。没在表里的记录原样留着。
 * book 必须是整本（不能是筛过的）：哪笔钱还了哪一期要看全部还款。
 */
export function repaySplits(book: Transaction[], accounts: Account[], opts: RepayOpts = {}): Map<string, Transaction[]> {
  const out = new Map<string, Transaction[]>()
  const credits = opts.credits ?? accounts.filter(isCredit)
  if (!credits.length) return out
  for (const acc of credits) {
    const periods = creditPeriods(book, acc)
    if (!periods.length) continue
    /** 每一单：哪天算了多少 */
    const byOrder = new Map<string, Map<string, number>>()
    /** 每笔钱（还款）分给了哪几单多少：差额按它拆 */
    const cover = new Map<string, Map<string, number>>()
    const orderOf = new Map<string, Transaction>()
    for (const p of periods) {
      const o = p.tx
      orderOf.set(o.id, o)
      // 一次还清的单不进 byOrder：不拆、留在下单日，指定抵它的退款也照旧跟着它回下单日。
      // 还款差额照旧按这笔钱分给各单的比例定分类（cover 里还是全部的单），记在还款那天
      const days = splitsOnRepay(o) ? (byOrder.get(o.id) ?? new Map<string, number>()) : null
      if (days) byOrder.set(o.id, days)
      for (const s of p.paidBy) {
        const day = s.date > o.date ? s.date : o.date
        if (days) days.set(day, (days.get(day) ?? 0) + s.cents)
        const c = cover.get(s.src) ?? new Map<string, number>()
        c.set(o.id, (c.get(o.id) ?? 0) + s.cents)
        cover.set(s.src, c)
      }
    }
    for (const t of book) {
      if (t.split) continue
      // 分期的白条支出：按还款日拆开，没还掉的留在下单日（一次还清的不在 byOrder 里，下面 continue）
      if (t.type === 'expense' && t.account_id === acc.id && t.is_offset !== true) {
        const days = byOrder.get(t.id)
        if (!days) continue
        const moved = [...days].filter(([d, c]) => d !== t.date && c !== 0)
        if (!moved.length) continue
        const keep = t.amount - moved.reduce((s, [, c]) => s + c, 0)
        const pieces: [string, number][] = keep !== 0 ? [[t.date, keep], ...moved] : moved
        out.set(
          t.id,
          pieces.map(([day, cents]) => ({ ...t, id: `${t.id}@${day}`, date: day, amount: cents, booked: { date: t.date, category_id: t.category_id }, split: t })),
        )
        continue
      }
      // 指定了抵哪一笔的退款，抵的是白条上的单：留在退款那天（分类照旧跟着那一单）
      if (t.booked && t.is_offset === true) {
        const link = offsetLinkOf(t)
        if (link && orderOf.has(link) && byOrder.get(link) && [...byOrder.get(link)!.keys()].some((d) => d !== orderOf.get(link)!.date)) {
          out.set(t.id, [{ ...t, date: t.booked.date, split: t }])
        }
      }
    }
    // 还款差额：换成金额相反的支出
    const repayIds = new Set(book.filter((t) => t.type === 'transfer' && t.to_account_id === acc.id).map((t) => t.id))
    for (const t of book) {
      if (t.split) continue
      const rid = repayDiffOf(t, acc, repayIds)
      if (!rid || t.amount === 0) continue
      const named = t.settles?.[1] ? orderOf.get(t.settles[1]) : undefined
      const piece = (i: number, amount: number, category_id: string | null): Transaction => ({
        ...t,
        id: `${t.id}@${i}`,
        type: 'expense',
        amount,
        category_id,
        is_offset: null,
        booked: { date: t.date, category_id: null },
        split: t,
      })
      if (t.amount < 0 && opts.interestCat) {
        out.set(t.id, [piece(0, -t.amount, opts.interestCat)])
        continue
      }
      if (named) {
        out.set(t.id, [piece(0, -t.amount, named.category_id)])
        continue
      }
      const c = [...(cover.get(rid) ?? new Map<string, number>())].filter(([, x]) => x > 0)
      if (!c.length) continue
      const shares = splitByWeight(-t.amount, c.map(([, x]) => x))
      out.set(
        t.id,
        c.map(([id], i) => piece(i, shares[i], orderOf.get(id)?.category_id ?? null)).filter((p) => p.amount !== 0),
      )
    }
  }
  return out
}

/** 整本换成「白条支出按还款日算」。没有要换的就原样返回同一个数组 */
export function repayBook(book: Transaction[], accounts: Account[], opts: RepayOpts = {}): Transaction[] {
  const sp = repaySplits(book, accounts, opts)
  return sp.size ? book.flatMap((t) => sp.get(t.id) ?? [t]) : book
}

/**
 * 流水页的小标签用：每笔还款（或「已经付过了」的标、退款）在甲下面算进了哪几单、各多少（按白条面板的分法）。
 * 只数真挪了日子的（钱比单先到、算回下单日的不算）。book 要整本。
 */
export function repayCover(book: Transaction[], accounts: readonly Account[]): Map<string, { order: Transaction; cents: number }[]> {
  const out = new Map<string, { order: Transaction; cents: number }[]>()
  for (const acc of accounts.filter(isCredit)) {
    for (const p of creditPeriods(book, acc)) {
      if (!splitsOnRepay(p.tx)) continue
      for (const s of p.paidBy) {
        if (s.date <= p.tx.date) continue
        const arr = out.get(s.src) ?? []
        const hit = arr.find((x) => x.order.id === p.tx.id)
        if (hit) hit.cents += s.cents
        else arr.push({ order: p.tx, cents: s.cents })
        out.set(s.src, arr)
      }
    }
  }
  return out
}
