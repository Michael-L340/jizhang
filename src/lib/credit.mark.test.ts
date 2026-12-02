// 白条「已经付过了」的规矩（用户 2026-12-01，v1.5.8 / v1.5.9 两次做错之后定下来的）：
//   点哪一行，就只有那一行变成已付；别的每一行的「已还」一分不变；欠款正好少这一行还欠的钱；
//   撤销以后整份账单和点之前一模一样。
//
// 为什么单独一个文件、为什么用随机账本：前两版的测试都在干净账上测顺利的情况（点第一期、没有被还过一部分的单、
// 没有以前点过的标），全绿着发出去，用户一用就撞上——点洗衣粉第 3/3 期，钱跑到了第 1/3 期和 12/1 的晚饭上。
// 这里照 credit.stress.test.ts 的路数：几百份乱账（真还款、勾选结清、退款、往上校准、还款差额、分期、改期、
// 以前点过的标），任意点一行，用不变量去撞。固定种子的 LCG，红了把种子打出来就能复现。
import { describe, expect, it } from 'vitest'
import type { Account, Transaction } from '../types'
import { balances, creditBill, type BillRow, type CreditBill } from './compute'
import { addDays } from './date'

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

const bank: Account = { id: 'bank', name: '中国银行', kind: 'bank', sort: 1, is_archived: false, repay_day: null, facade_offset: null, defer_after_repay: null }

/** 「已经付过了」：这个白条上的一条校准，指名哪一单（settles）、第几期（installments），金额 = 这一期还欠的 */
function markOf(acc: Account, r: BillRow, id: string, date: string): Transaction {
  return {
    id,
    date,
    type: 'adjust',
    amount: r.due.amount - r.paid,
    account_id: acc.id,
    to_account_id: null,
    category_id: null,
    note: "已经付过了", // 新记录靠 installments 认第几期，备注里不写（备注能被改；旧记录读备注的那条另有测试）
    installments: r.due.seq,
    settles: [r.tx.id],
    hidden: null,
    is_offset: null,
    created_at: `${date}T12:00:00.000Z`,
  }
}

const keyOf = (r: BillRow) => `${r.tx.id}#${r.due.seq}`
/** 账单里每一行的「已还」（本期 + 往后），按「哪一单#第几期」 */
const paidMap = (b: CreditBill) => new Map([...b.rows, ...b.upcoming].map((r) => [keyOf(r), r.paid]))
const owedOf = (txs: Transaction[], acc: Account) => Math.max(0, -(balances(txs, [bank, acc])[acc.id] ?? 0))
const unpaidOf = (b: CreditBill) => [...b.rows, ...b.upcoming].reduce((s, r) => s + r.due.amount - r.paid, 0)

function makeLedger(seed: number) {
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

describe('「已经付过了」：点哪一行只动那一行（随机乱账 400 份）', () => {
  it('点任意一行：只有它变成已付，别的每一行「已还」一分不变；没还的合计 ≡ 欠款', () => {
    let checked = 0
    let okBooks = 0
    for (let seed = 1; seed <= 400; seed++) {
      const { acc, txs: txs0, today, r } = makeLedger(seed)
      let txs = txs0
      const consistent = (x: Transaction[]) => unpaidOf(creditBill(x, acc, today)) === owedOf(x, acc)
      if (consistent(txs0)) okBooks++
      // 先随机点几行（以前点过的标），再测「再点一行」
      for (let k = 0; k < 4; k++) {
        const b = creditBill(txs, acc, today)
        const open = [...b.rows, ...b.upcoming].filter((x) => x.paid < x.due.amount)
        if (!open.length) break
        const x = open[Math.floor(r() * open.length)]
        const before = paidMap(b)
        const m = markOf(acc, x, `m${seed}-${k}`, today)
        const next = [...txs, m]
        const after = creditBill(next, acc, today)
        const am = paidMap(after)
        const where = `种子 ${seed}，第 ${k + 1} 次点 ${keyOf(x)}`
        for (const [key, p] of before) {
          if (key === keyOf(x)) continue
          if (am.get(key) !== p) expect.fail(`${where}：别的行 ${key} 已还从 ${p} 变成 ${am.get(key)}`)
        }
        for (const key of am.keys()) if (key !== keyOf(x) && !before.has(key)) expect.fail(`${where}：冒出来一行 ${key}`)
        const xr = [...after.rows, ...after.upcoming].find((y) => keyOf(y) === keyOf(x))
        // 逾期又还清了的行会退场（和正常还清的一样），在的话必须是整期已付、标着是这条记录
        if (xr && (xr.paid !== xr.due.amount || xr.settledBy !== m.id)) expect.fail(`${where}：点的那一行已还 ${xr.paid}/${xr.due.amount}，settledBy=${xr.settledBy}`)
        // 点之前「没还的合计 ≡ 欠款」成立的话，点完也必须成立（标的钱一分不多一分不少地落进了账单）
        if (consistent(txs) && unpaidOf(after) !== owedOf(next, acc)) expect.fail(`${where}：未还合计 ${unpaidOf(after)} ≠ 欠款 ${owedOf(next, acc)}`)
        // 撤销 = 长按这一期 → 删掉它身上的标（和旧版本在这一期上重复记的）：整份账单回到点之前
        if (xr) {
          const gone = new Set([...xr.marks, ...xr.dupes])
          const undone = paidMap(creditBill(next.filter((t) => !gone.has(t.id)), acc, today))
          for (const [key, p] of before) if (undone.get(key) !== p) expect.fail(`${where}：撤销后 ${key} 已还 ${undone.get(key)}，点之前是 ${p}`)
        }
        txs = next
        checked++
      }
    }
    expect(checked).toBeGreaterThan(800)
    // 「没还的合计 ≡ 欠款」那条要真的被查到：大部分账本点之前就该对得上（多还超过欠款的那种才对不上）
    expect(okBooks).toBeGreaterThan(300)
  })
})

