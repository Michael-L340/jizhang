// 白条随机乱账（测试用，不进 App）：真还款、勾选结清、还款差额、分期、改期、v1.5.9 旧标、退款、往上校准。
// 抄自 credit.mark.test.ts，credit.parts.test.ts 和 byRepay.test.ts 共用。固定种子的 LCG，红了把种子打出来就能复现。
import type { Account, Transaction } from '../types'
import { balances, type BillRow, type CreditBill } from './compute'
import { addDays } from './date'

export function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

export const bank: Account = { id: 'bank', name: '中国银行', kind: 'bank', sort: 1, is_archived: false, repay_day: null, facade_offset: null, defer_after_repay: null }

export const keyOf = (r: BillRow) => `${r.tx.id}#${r.due.seq}`
/** 账单里每一行的「已还」（本期 + 往后），按「哪一单#第几期」 */
export const paidMap = (b: CreditBill) => new Map([...b.rows, ...b.upcoming].map((r) => [keyOf(r), r.paid]))
export const owedOf = (txs: Transaction[], acc: Account) => Math.max(0, -(balances(txs, [bank, acc])[acc.id] ?? 0))
export const unpaidOf = (b: CreditBill) => [...b.rows, ...b.upcoming].reduce((s, r) => s + r.due.amount - r.paid, 0)

export function makeLedger(seed: number) {
  const out = makeLedger0(seed)
  // 这里每次都在「今天」补一笔还款：开着京东那个开关的话，今天之后下的单会被这笔还款推到下一期、
  // 行的键整个变掉，测的就不是勾选了（那条规矩 credit.test.ts 另有测试）
  out.acc.defer_after_repay = false
  return out
}

function makeLedger0(seed: number) {
  const r = rng(seed)
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1))
  const acc: Account = { id: 'hb', name: '花呗', kind: 'credit', sort: 6, is_archived: false, repay_day: pick([8, 17, 1, null] as const), facade_offset: null, defer_after_repay: r() < 0.3 }
  const txs: Transaction[] = []
  let n = 0
  const base = (o: Partial<Transaction>): Transaction => ({
    id: `t${++n}`,
    date: '2026-09-01',
    type: 'expense',
    amount: 100,
    account_id: acc.id,
    to_account_id: null,
    category_id: null,
    note: null,
    installments: null,
    settles: null,
    hidden: null,
    is_offset: null,
    created_at: `2026-09-01T00:00:00.${String(n).padStart(3, '0')}Z`,
    ...o,
  })
  const START = '2026-08-01'
  // 下单：一半分期
  const orders: Transaction[] = []
  for (let i = 0; i < int(3, 10); i++) {
    const t = base({ date: addDays(START, int(0, 150)), amount: int(100, 80000), installments: r() < 0.5 ? pick([2, 3, 3, 6, 12]) : null, category_id: 'c' })
    if (acc.repay_day !== null && r() < 0.2) t.due_shift = pick([0, 1])
    orders.push(t)
    txs.push(t)
  }
  // 真还款，照 App 的记法：有的不指名（往前顶）；有的勾选结清一次还清的单，这时金额 + 还款差额 = 勾的那几单 + 另外勾的分期，
  // 和底栏「改了金额也算勾上的全部还清」记出来的一样（金额比勾的少又不记差额，App 本来就会提醒）
  for (let i = 0; i < int(0, 4); i++) {
    const oneOff = orders.filter((o) => !o.installments && r() < 0.3)
    const date = addDays(START, int(10, 160))
    if (!oneOff.length) {
      txs.push(base({ date, type: 'transfer', amount: int(100, 60000), account_id: bank.id, to_account_id: acc.id }))
      continue
    }
    const want = oneOff.reduce((x, o) => x + o.amount, 0) + int(0, 5000)
    const diff = r() < 0.3 ? int(-300, 300) : 0
    const rep = base({ date, type: 'transfer', amount: Math.max(1, want - diff), account_id: bank.id, to_account_id: acc.id, settles: oneOff.map((o) => o.id) })
    txs.push(rep)
    if (diff) txs.push(base({ date, type: 'adjust', amount: want - rep.amount, account_id: acc.id, settles: [rep.id], note: '还款差额' }))
  }
  // v1.5.9 留下的旧标：指名了单、没写第几期、备注里写着「第 k/n 期」，有时同一期点了好几次
  for (const o of orders.filter((x) => x.installments && r() < 0.3)) {
    const n = o.installments!
    const k = int(1, n)
    for (let j = 0; j < int(1, 3); j++) {
      txs.push(base({ date: addDays(START, int(100, 160)), type: 'adjust', amount: Math.floor(o.amount / n) + (k === n ? o.amount % n : 0), settles: [o.id], note: `已经付过了 · 11/8 某某 第 ${k}/${n} 期` }))
    }
  }
  // 白条上的退款、往上校准（都当没指名的还款往前顶）
  if (r() < 0.3) txs.push(base({ date: addDays(START, int(0, 160)), type: 'income', amount: int(100, 5000), category_id: 'c' }))
  if (r() < 0.3) txs.push(base({ date: addDays(START, int(0, 160)), type: 'adjust', amount: int(100, 5000), note: '核对待还' }))
  const today = addDays(START, int(30, 200))
  return { acc, txs, today, r }
}


