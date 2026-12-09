// 甲「白条支出按还款日算」（lib/byRepay.ts，用户 2026-12-09）。用户的底线：「实际扣费肯定是准的，
// 以及要保证底层逻辑也就还是账户余额一定是实时准的」。所以拿乱账撞这几条：
//   1. 每个账户每一天的余额和不开甲时一模一样（余额曲线逐日对）；
//   2. 一笔白条支出拆开的几片加起来 = 原来那笔；
//   3. 支出合计只差还款差额那几条（少付的扣掉、多付的加上）——实际扣了多少就是多少；
//   4. 白条账单和不开甲时一模一样（进阶分析把开了甲的账本传给 creditBill 也不能错）。
// 再加用户自己举的例子。
import { describe, expect, it } from 'vitest'
import type { Account, Transaction } from '../types'
import { balances, balanceSeries, bucketKeys, creditBill, netBook } from './compute'
import { repayBook, splitByWeight } from './byRepay'
import { bank, keyOf, makeLedger } from './creditLedger.testkit'
import { addDays } from './date'

/** 乱账再加几笔「勾了分期」的还款和指名了单的差额，账户放进银行一起算 */
function ledger(seed: number) {
  const { acc, txs, today, r } = makeLedger(seed)
  const book = [...txs]
  const b = creditBill(book, acc, today)
  const open = [...b.rows, ...b.upcoming].filter((x) => x.paid < x.due.amount && !x.settledBy && x.due.of > 1)
  if (open.length && r() < 0.7) {
    const picked = open.filter(() => r() < 0.5)
    if (picked.length) {
      const amount = picked.reduce((s, x) => s + x.due.amount - x.paid, 0)
      const id = `sp${seed}`
      book.push({ id, date: today, type: 'transfer', amount: Math.max(1, amount - 77), account_id: bank.id, to_account_id: acc.id, category_id: null, note: null, installments: null, settles: null, settle_parts: picked.map(keyOf), hidden: null, is_offset: null, created_at: `${today}T22:00:00.000Z` })
      // 少付 77：「不用还了」，一半指名算在某一单上
      book.push({ id: `${id}d`, date: today, type: 'adjust', amount: 77, account_id: acc.id, to_account_id: null, category_id: null, note: '还款差额', installments: null, settles: r() < 0.5 ? [id, picked[0].tx.id] : [id], hidden: null, is_offset: null, created_at: `${today}T22:00:01.000Z` })
    }
  }
  return { acc, book, today, accounts: [bank, acc] as Account[], interestCat: r() < 0.5 ? 'fee' : null }
}

const expenseSum = (txs: Transaction[]) => txs.reduce((s, t) => s + (t.type === 'expense' ? t.amount : 0), 0)

describe('甲：余额一分不变（随机乱账 400 份）', () => {
  it('每个账户的余额、每一天的余额曲线都和不开甲时一样', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { book, accounts, interestCat } = ledger(seed)
      const nb = netBook(book)
      const rb = repayBook(nb, accounts, { interestCat })
      const a = balances(nb, accounts)
      const b = balances(rb, accounts)
      for (const acc of accounts) if (a[acc.id] !== b[acc.id]) expect.fail(`种子 ${seed}：${acc.name} 余额 ${a[acc.id]} → ${b[acc.id]}`)
      const keys = bucketKeys('2026-07-25', '2027-03-01', 'day')
      const sa = balanceSeries(nb, accounts, keys, 'day')
      const sb = balanceSeries(rb, accounts, keys, 'day')
      for (const acc of accounts) {
        const i = sa.byAccount[acc.id].findIndex((v, k) => v !== sb.byAccount[acc.id][k])
        if (i >= 0) expect.fail(`种子 ${seed}：${acc.name} ${keys[i]} 的余额 ${sa.byAccount[acc.id][i]} → ${sb.byAccount[acc.id][i]}`)
      }
    }
  })

  it('拆开的几片加起来 = 原来那笔；支出合计只差还款差额（少付扣掉、多付加上）', () => {
    let moved = 0
    for (let seed = 1; seed <= 400; seed++) {
      const { book, accounts, interestCat } = ledger(seed)
      const nb = netBook(book)
      const rb = repayBook(nb, accounts, { interestCat })
      const sums = new Map<string, { of: Transaction; sum: number }>()
      for (const t of rb) {
        if (!t.split || t.split.type !== 'expense') continue
        const o = sums.get(t.split.id) ?? { of: t.split, sum: 0 }
        o.sum += t.amount
        sums.set(t.split.id, o)
        if (t.date !== t.split.date) moved++
      }
      for (const { of, sum } of sums.values()) if (sum !== of.amount) expect.fail(`种子 ${seed}：${of.id} 拆开合计 ${sum} ≠ ${of.amount}`)
      const diffs = rb.filter((t) => t.split?.type === 'adjust').reduce((s, t) => s + t.amount, 0)
      const adjAmt = [...new Map(rb.filter((t) => t.split?.type === 'adjust').map((t) => [t.split!.id, t.split!.amount]))].reduce((s, [, a]) => s + a, 0)
      if (diffs !== -adjAmt) expect.fail(`种子 ${seed}：差额换成的支出 ${diffs} ≠ 校准的相反数 ${-adjAmt}`)
      if (expenseSum(rb) !== expenseSum(nb) + diffs) expect.fail(`种子 ${seed}：支出合计 ${expenseSum(rb)} ≠ ${expenseSum(nb)} + 差额 ${diffs}`)
    }
    expect(moved).toBeGreaterThan(200)
  })

  it('白条账单和不开甲时一样（开了甲的账本传给 creditBill 也认得出原来的单）', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { acc, book, accounts, today, interestCat } = ledger(seed)
      const nb = netBook(book)
      const a = creditBill(nb, acc, today)
      const b = creditBill(repayBook(nb, accounts, { interestCat }), acc, today)
      const sig = (x: typeof a) => JSON.stringify([...x.rows, ...x.upcoming].map((r) => [keyOf(r), r.paid, r.due.date, r.settledBy]).concat([[x.total, x.paid, x.left]]))
      if (sig(a) !== sig(b)) expect.fail(`种子 ${seed}：开了甲以后白条账单变了`)
    }
  })
})

describe('用户举的例子', () => {
  const hb: Account = { id: 'hb', name: '花呗', kind: 'credit', sort: 6, is_archived: false, repay_day: 8, facade_offset: null, defer_after_repay: null }
  const accounts = [bank, hb]
  const tx = (o: Partial<Transaction>): Transaction => ({ id: 'x', date: '2026-09-10', type: 'expense', amount: 300000, account_id: hb.id, to_account_id: null, category_id: 'clothes', note: null, installments: null, settles: null, hidden: null, is_offset: null, created_at: `${o.date ?? '2026-09-10'}T00:00:00.000Z`, ...o })
  const repay = (id: string, date: string, amount: number, o: Partial<Transaction> = {}) => tx({ id, date, type: 'transfer', amount, account_id: bank.id, to_account_id: hb.id, category_id: null, ...o })
  const byMonth = (txs: Transaction[]) => {
    const m = new Map<string, number>()
    for (const t of txs) if (t.type === 'expense') m.set(t.date.slice(0, 7), (m.get(t.date.slice(0, 7)) ?? 0) + t.amount)
    return Object.fromEntries(m)
  }

  it('9/10 花 3000 分三期，10/10 还了 1000：9 月 2000、10 月 1000；全还完 9 月是 0', () => {
    const buy = tx({ id: 'buy', installments: 3 })
    expect(byMonth(repayBook([buy, repay('r1', '2026-10-10', 100000)], accounts))).toEqual({ '2026-09': 200000, '2026-10': 100000 })
    const all = [buy, repay('r1', '2026-10-10', 100000), repay('r2', '2026-11-08', 100000), repay('r3', '2026-12-08', 100000)]
    expect(byMonth(repayBook(all, accounts))).toEqual({ '2026-10': 100000, '2026-11': 100000, '2026-12': 100000 })
    // 不开甲：9 月 3000
    expect(byMonth(all)).toEqual({ '2026-09': 300000 })
  })

  it('勾了 A10 B12 C8 共 30，实际扣 29、差额「不用还了」：那天算花了 29；指名算在 C 上就是 C 少 1', () => {
    const a = tx({ id: 'A', amount: 1000, category_id: 'a', date: '2026-11-20' })
    const b = tx({ id: 'B', amount: 1200, category_id: 'b', date: '2026-11-21' })
    const c = tx({ id: 'C', amount: 800, category_id: 'c', date: '2026-11-22' })
    const r = repay('R', '2026-12-08', 2900, { settles: ['A', 'B', 'C'] })
    const d = (settles: string[]) => tx({ id: 'D', date: '2026-12-08', type: 'adjust', amount: 100, category_id: null, settles })
    const day = (txs: Transaction[]) => {
      const m: Record<string, number> = {}
      for (const t of txs) if (t.type === 'expense' && t.date === '2026-12-08') m[t.category_id!] = (m[t.category_id!] ?? 0) + t.amount
      return m
    }
    const prop = day(repayBook([a, b, c, r, d(['R'])], accounts))
    expect(Object.values(prop).reduce((s, x) => s + x, 0)).toBe(2900)
    expect(prop).toEqual({ a: 1000 - 33, b: 1200 - 40, c: 800 - 27 })
    expect(day(repayBook([a, b, c, r, d(['R', 'C'])], accounts))).toEqual({ a: 1000, b: 1200, c: 700 })
  })

  it('扣了 31（多 1 元利息）：设了「利息 / 手续费」分类就整笔算到那里，没设按比例算进那几单', () => {
    const a = tx({ id: 'A', amount: 3000, category_id: 'a', date: '2026-11-20' })
    const r = repay('R', '2026-12-08', 3100, { settles: ['A'] })
    const d = tx({ id: 'D', date: '2026-12-08', type: 'adjust', amount: -100, category_id: null, settles: ['R'] })
    const cats = (txs: Transaction[]) => txs.filter((t) => t.type === 'expense').map((t) => [t.category_id, t.date, t.amount])
    expect(cats(repayBook([a, r, d], accounts, { interestCat: 'fee' }))).toEqual([['a', '2026-12-08', 3000], ['fee', '2026-12-08', 100]])
    expect(cats(repayBook([a, r, d], accounts))).toEqual([['a', '2026-12-08', 3000], ['a', '2026-12-08', 100]])
  })

  it('没还的一直留在下单日；先多还了、后来才下单的，算在下单日（不能早于买东西那天）', () => {
    const early = repay('R0', '2026-09-01', 50000)
    const buy = tx({ id: 'buy', amount: 80000 })
    const days = repayBook([early, buy], accounts).filter((t) => t.type === 'expense').map((t) => [t.date, t.amount])
    expect(days).toEqual([['2026-09-10', 80000]])
  })

  it('不开甲 / 没有白条：原样返回同一个数组', () => {
    const txs = [tx({ id: 'buy' })]
    expect(repayBook(txs, accounts)).toBe(txs)
    expect(repayBook(txs, [bank])).toBe(txs)
  })

  it('splitByWeight：分到分，和不变，零头给大的', () => {
    expect(splitByWeight(-100, [1000, 1200, 800])).toEqual([-33, -40, -27])
    expect(splitByWeight(7, [1, 1, 1])).toEqual([3, 2, 2])
    expect(splitByWeight(5, [0, 0])).toEqual([0, 0])
    expect(addDays('2026-01-01', 0)).toBe('2026-01-01')
  })
})

describe('流水页「做法1」：每一行在原来那天，每日小计按拆开的几片算', () => {
  it('9/10 那天小计 -2000（那笔照旧写 -3000），10/10 那天多 -1000（那天只有一笔还款转账）', async () => {
    const { groupByDay } = await import('./compute')
    const hb: Account = { id: 'hb', name: '花呗', kind: 'credit', sort: 6, is_archived: false, repay_day: 8, facade_offset: null, defer_after_repay: null }
    const base = { account_id: hb.id, to_account_id: null, category_id: 'clothes', note: null, installments: null, settles: null, hidden: null, is_offset: null } as const
    const buy: Transaction = { ...base, id: 'buy', date: '2026-09-10', type: 'expense', amount: 300000, installments: 3, created_at: '2026-09-10T00:00:00.000Z' }
    const r1: Transaction = { ...base, id: 'r1', date: '2026-10-10', type: 'transfer', amount: 100000, account_id: bank.id, to_account_id: hb.id, category_id: null, created_at: '2026-10-10T00:00:00.000Z' }
    const list = [buy, r1]
    const book = repayBook(list, [bank, hb])
    const split = new Map<string, Transaction[]>()
    for (const t of book) if (t.split) split.set(t.split.id, [...(split.get(t.split.id) ?? []), t])
    const days = groupByDay(list, { pool: list, split })
    expect(days.map((d) => [d.date, d.expense, d.items.map((t) => t.amount)])).toEqual([
      ['2026-10-10', 100000, [100000]],
      ['2026-09-10', 200000, [300000]],
    ])
    // 不开甲：照旧
    expect(groupByDay(list, { pool: list }).map((d) => [d.date, d.expense])).toEqual([
      ['2026-10-10', 0],
      ['2026-09-10', 300000],
    ])
  })
})

describe('2026-12-09 审查抓到的几处口径', () => {
  const hb: Account = { id: 'hb', name: '花呗', kind: 'credit', sort: 6, is_archived: false, repay_day: 8, facade_offset: null, defer_after_repay: null }
  const base = { account_id: hb.id, to_account_id: null, category_id: 'clothes', note: '羽绒服', installments: null, settles: null, hidden: null, is_offset: null } as const
  const buy: Transaction = { ...base, id: 'buy', date: '2026-09-10', type: 'expense', amount: 300000, installments: 3, created_at: '2026-09-10T00:00:00.000Z' }
  const r1: Transaction = { ...base, id: 'r1', date: '2026-10-08', type: 'transfer', amount: 100000, account_id: bank.id, to_account_id: hb.id, category_id: null, note: '还款', created_at: '2026-10-08T00:00:00.000Z' }
  const lunch: Transaction = { ...base, id: 'l', date: '2026-10-05', type: 'expense', amount: 2000, account_id: bank.id, category_id: 'food', note: null, created_at: '2026-10-05T00:00:00.000Z' }

  it('流水页筛了「支出」：还款那天一行都没有，挪过去的那片照样算进合计（那天单独列出来）', async () => {
    const { groupByDay } = await import('./compute')
    const all = [buy, r1, lunch]
    const book = repayBook(all, [bank, hb])
    const split = new Map<string, Transaction[]>()
    for (const t of book) if (t.split) split.set(t.split.id, [...(split.get(t.split.id) ?? []), t])
    const list = all.filter((t) => t.type === 'expense') // 还款转账被筛掉了
    const pieces = book.filter((t) => t.split && t.type === 'expense')
    const days = groupByDay(list, { pool: list, split, pieces })
    expect(days.map((d) => [d.date, d.expense, d.items.length, (d.moved ?? []).map((p) => p.amount)])).toEqual([
      ['2026-10-08', 100000, 0, [100000]],
      ['2026-10-05', 2000, 1, []],
      ['2026-09-10', 200000, 1, []],
    ])
    // 只看 9 月：10/8 那天不开
    expect(groupByDay(list.filter((t) => t.date < '2026-10'), { pool: list, split, pieces, inView: (d) => d.startsWith('2026-09') }).map((d) => d.date)).toEqual(['2026-09-10'])
  })

  it('白条归档了也照样拆（opts.credits）：首页传没归档的账户、统计页传全部，数一样', () => {
    const archived = { ...hb, is_archived: true }
    const withAll = repayBook([buy, r1], [bank, archived])
    const activeOnly = repayBook([buy, r1], [bank], { credits: [archived] })
    expect(activeOnly.map((t) => [t.date, t.amount])).toEqual(withAll.map((t) => [t.date, t.amount]))
    expect(repayBook([buy, r1], [bank])).toEqual([buy, r1]) // 不给 credits：老行为
  })

  it('助手的一次性开支、进阶分析的大额 / 每天几笔：拆开的几片按原来那一笔算', async () => {
    const { oneoffSpends } = await import('./assistant/oneoff')
    const { bigTickets } = await import('./more/bigticket')
    const { perDay } = await import('./more/habits')
    const cats = [
      { id: 'shop', name: '购物', kind: 'expense', parent_id: null, sort: 1, is_archived: false, icon: null },
      { id: 'clothes', name: '衣服', kind: 'expense', parent_id: 'shop', sort: 1, is_archived: false, icon: null },
    ] as never
    const book = repayBook([buy, r1], [bank, hb])
    expect(book.filter((t) => t.split).length).toBe(2)
    const one = oneoffSpends(book, cats, '2026-09-01', '2026-10-31')
    expect(one.map((t) => [t.split?.id ?? t.id, t.amount])).toEqual([['buy', 300000]]) // 一单只出现一次，金额合起来
    expect(bigTickets(book, '2026-09-01', '2026-10-31').map((t) => [t.id, t.amount])).toEqual([['buy', 300000]])
    expect(perDay(book, '2026-09-10', '2026-09-10', '2026-12-09')).toBe(1)
  })
})
