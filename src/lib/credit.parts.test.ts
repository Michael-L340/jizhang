// 白条「勾哪期就记哪期」（0016 settle_parts，用户 2026-12-09）：记还款时勾了分期的哪几期，钱先给这几期；
//   勾的那几期变成已还，别的每一行「已还」一分不变；没还的合计 ≡ 欠款照旧成立。
// 以及 paidBy（每一期是哪笔钱、哪天抵掉的）：加起来正好 = 已还，甲「白条支出按还款日算」靠它。
// 乱账生成器抄自 credit.mark.test.ts（真还款、勾选结清、还款差额、分期、改期、旧标、退款、往上校准）。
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

export const bank: Account = { id: 'bank', name: '中国银行', kind: 'bank', sort: 1, is_archived: false, repay_day: null, facade_offset: null, defer_after_repay: null }

const keyOf = (r: BillRow) => `${r.tx.id}#${r.due.seq}`
/** 账单里每一行的「已还」（本期 + 往后），按「哪一单#第几期」 */
const paidMap = (b: CreditBill) => new Map([...b.rows, ...b.upcoming].map((r) => [keyOf(r), r.paid]))
const owedOf = (txs: Transaction[], acc: Account) => Math.max(0, -(balances(txs, [bank, acc])[acc.id] ?? 0))
const unpaidOf = (b: CreditBill) => [...b.rows, ...b.upcoming].reduce((s, r) => s + r.due.amount - r.paid, 0)

function makeLedger(seed: number) {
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


const allRows = (b: CreditBill) => [...b.rows, ...b.upcoming]

/** App 记一笔勾了几期的还款：金额 = 勾的那几期还欠的，分期写进 settle_parts，一次还清的写进 settles */
function repayOf(acc: Account, picked: BillRow[], id: string, date: string): Transaction {
  const parts = picked.filter((x) => x.due.of > 1).map(keyOf)
  const whole = picked.filter((x) => x.due.of === 1).map((x) => x.tx.id)
  return {
    id,
    date,
    type: 'transfer',
    amount: picked.reduce((s, x) => s + x.due.amount - x.paid, 0),
    account_id: bank.id,
    to_account_id: acc.id,
    category_id: null,
    note: null,
    installments: null,
    settles: whole.length ? whole : null,
    settle_parts: parts.length ? parts : null,
    hidden: null,
    is_offset: null,
    created_at: `${date}T23:00:00.000Z`,
  }
}

describe('勾哪期就记哪期（随机乱账 400 份）', () => {
  it('勾任意几期还掉：勾的变成已还，别的每一行「已还」一分不变；没还的合计 ≡ 欠款', () => {
    let checked = 0
    for (let seed = 1; seed <= 400; seed++) {
      const { acc, txs: txs0, today, r } = makeLedger(seed)
      let txs = txs0
      const consistent0 = unpaidOf(creditBill(txs0, acc, today)) === owedOf(txs0, acc)
      for (let k = 0; k < 3; k++) {
        const b = creditBill(txs, acc, today)
        // 只勾还没被结清的：结清了的单整单算还清，勾它没意义（面板上也勾不到）
        const open = allRows(b).filter((x) => x.paid < x.due.amount && !x.settledBy)
        if (!open.length) break
        const picked = open.filter(() => r() < 0.4)
        if (!picked.length) picked.push(open[Math.floor(r() * open.length)])
        // 同一单的一次还清只能整单勾（settles 是整单），所以一次还清的单只挑还没还过一分的
        const ok = picked.filter((x) => x.due.of > 1 || x.paid === 0)
        if (!ok.length) continue
        const before = paidMap(b)
        const rep = repayOf(acc, ok, `p${seed}-${k}`, today)
        const next = [...txs, rep]
        const after = creditBill(next, acc, today)
        const am = paidMap(after)
        const keys = new Set(ok.map(keyOf))
        const where = `种子 ${seed}，第 ${k + 1} 次勾 ${[...keys].join(',')}`
        for (const [key, p] of before) {
          if (keys.has(key)) continue
          if (am.get(key) !== p) expect.fail(`${where}：没勾的 ${key} 已还从 ${p} 变成 ${am.get(key)}`)
        }
        for (const x of allRows(after)) {
          if (keys.has(keyOf(x)) && x.paid !== x.due.amount) expect.fail(`${where}：勾了的 ${keyOf(x)} 已还 ${x.paid}/${x.due.amount}`)
        }
        if (consistent0 && unpaidOf(after) !== owedOf(next, acc)) expect.fail(`${where}：没还的 ${unpaidOf(after)} ≠ 欠款 ${owedOf(next, acc)}`)
        txs = next
        checked++
      }
    }
    expect(checked).toBeGreaterThan(300)
  })

  it('还少了（下期再还）：钱按到期先后给勾的那几期，没勾的一分不动', () => {
    let checked = 0
    for (let seed = 1; seed <= 400; seed++) {
      const { acc, txs, today, r } = makeLedger(seed)
      const b = creditBill(txs, acc, today)
      const open = allRows(b).filter((x) => x.paid < x.due.amount && !x.settledBy && x.due.of > 1)
      if (open.length < 2) continue
      const picked = open.slice(0, 2 + Math.floor(r() * (open.length - 1)))
      const full = repayOf(acc, picked, `q${seed}`, today)
      const rep = { ...full, amount: Math.max(1, full.amount - 1 - Math.floor(r() * full.amount * 0.5)) }
      const am = paidMap(creditBill([...txs, rep], acc, today))
      const before = paidMap(b)
      const keys = new Set(picked.map(keyOf))
      let gained = 0
      // 逾期的期还满了会从账单里退场（和平常一样），退场 = 还满了
      const dueOf = new Map(allRows(b).map((x) => [keyOf(x), x.due.amount]))
      for (const [key, p] of before) {
        const now = am.get(key) ?? dueOf.get(key)!
        if (!keys.has(key) && now !== p) expect.fail(`种子 ${seed}：没勾的 ${key} 从 ${p} 变成 ${now}`)
        if (keys.has(key)) gained += now - p
      }
      if (gained !== rep.amount) expect.fail(`种子 ${seed}：勾的几期一共多还了 ${gained}，还款是 ${rep.amount}`)
      checked++
    }
    expect(checked).toBeGreaterThan(50)
  })

  it('同一期被两笔还款勾了：先记的那笔给，后一笔给不了的钱往前顶，账照样对得上', () => {
    let checked = 0
    for (let seed = 1; seed <= 400; seed++) {
      const { acc, txs, today } = makeLedger(seed)
      if (unpaidOf(creditBill(txs, acc, today)) !== owedOf(txs, acc)) continue
      const open = allRows(creditBill(txs, acc, today)).filter((x) => x.paid < x.due.amount && !x.settledBy && x.due.of > 1)
      if (!open.length) continue
      const a = repayOf(acc, [open[0]], `a${seed}`, today)
      const b2 = { ...a, id: `b${seed}`, created_at: `${today}T23:30:00.000Z` }
      const next = [...txs, a, b2]
      const after = creditBill(next, acc, today)
      if (unpaidOf(after) !== owedOf(next, acc)) expect.fail(`种子 ${seed}：没还的 ${unpaidOf(after)} ≠ 欠款 ${owedOf(next, acc)}`)
      checked++
    }
    expect(checked).toBeGreaterThan(50)
  })
})

describe('paidBy：每一期是哪笔钱、哪天抵掉的', () => {
  it('加起来正好 = 已还，每一片都指向账本里真有的记录，日子就是那条记录的日子', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const { acc, txs, today } = makeLedger(seed)
      const byId = new Map(txs.map((t) => [t.id, t]))
      for (const x of allRows(creditBill(txs, acc, today))) {
        const sum = x.paidBy.reduce((s, p) => s + p.cents, 0)
        if (sum !== x.paid) expect.fail(`种子 ${seed}：${keyOf(x)} paidBy 合计 ${sum} ≠ 已还 ${x.paid}`)
        for (const p of x.paidBy) {
          const t = byId.get(p.src)
          if (!t || t.date !== p.date || p.cents <= 0) expect.fail(`种子 ${seed}：${keyOf(x)} 的一片 ${JSON.stringify(p)} 对不上记录`)
        }
      }
    }
  })

  it('没指名的钱按日子先后发：早还的钱给早到期的期', () => {
    const acc: Account = { id: 'jd', name: '京东白条', kind: 'credit', sort: 5, is_archived: false, repay_day: 17, facade_offset: null, defer_after_repay: null }
    const t = (o: Partial<Transaction>): Transaction => ({ id: 'x', date: '2026-09-10', type: 'expense', amount: 300000, account_id: acc.id, to_account_id: null, category_id: 'c', note: null, installments: null, settles: null, hidden: null, is_offset: null, created_at: '2026-09-10T00:00:00Z', ...o })
    const txs = [
      t({ id: 'buy', installments: 3 }),
      t({ id: 'r2', type: 'transfer', date: '2026-10-17', amount: 100000, account_id: bank.id, to_account_id: acc.id, created_at: '2026-10-17T00:00:00Z' }),
      t({ id: 'r1', type: 'transfer', date: '2026-09-17', amount: 100000, account_id: bank.id, to_account_id: acc.id, created_at: '2026-09-17T00:00:00Z' }),
    ]
    const b = creditBill(txs, acc, '2026-09-16')
    const by = new Map(allRows(b).map((x) => [x.due.seq, x.paidBy.map((p) => p.src).join(',')]))
    expect(by.get(1)).toBe('r1')
    expect(by.get(2)).toBe('r2')
  })
})

describe('勾选的存取', () => {
  it('备份校验：每项必须是「订单 id#期数」，老备份没有这一列按空算', async () => {
    const { validateImport } = await import('./validate')
    const U = '00000000-0000-4000-8000-0000000000a1'
    const acc: Account = { id: '00000000-0000-4000-8000-0000000000b1', name: '中国银行', kind: 'bank', sort: 1, is_archived: false, repay_day: null, facade_offset: null, defer_after_repay: null }
    const snap = (extra: Record<string, unknown>) => ({
      accounts: [acc],
      categories: [],
      transactions: [{ id: U, date: '2026-12-09', type: 'adjust', amount: 100, account_id: acc.id, to_account_id: null, category_id: null, note: null, installments: null, settles: null, hidden: null, is_offset: null, created_at: '2026-12-09T00:00:00.000Z', ...extra }],
      facade_adjusts: [],
      meter_readings: [],
    })
    expect(validateImport(snap({ settle_parts: [`${U}#3`] })).transactions[0].settle_parts).toEqual([`${U}#3`])
    expect(validateImport(snap({})).transactions[0].settle_parts).toBeNull()
    expect(validateImport(snap({ settle_parts: [] })).transactions[0].settle_parts).toBeNull()
    expect(() => validateImport(snap({ settle_parts: [U] }))).toThrow(/订单 id#期数/)
    expect(() => validateImport(snap({ settle_parts: [`${U}#0`] }))).toThrow(/订单 id#期数/)
    expect(() => validateImport(snap({ settle_parts: ['abc#2'] }))).toThrow(/订单 id#期数/)
  })
  it('白条面板记还款、改还款都存勾的分期；从流水编辑页改这笔还款原样带回去', async () => {
    const { readFileSync } = await import('node:fs')
    const acc = readFileSync(new URL('../pages/Accounts.tsx', import.meta.url), 'utf8')
    expect(acc).toContain('settle_parts: partsOfPicked(),')
    expect(acc).toContain('settles: settlesOfPicked(), settle_parts: partsOfPicked() }')
    expect(acc).toContain("...(t.settle_parts ?? [])")
    const entry = readFileSync(new URL('../pages/Entry.tsx', import.meta.url), 'utf8')
    expect(entry).toContain('settle_parts: editing?.settle_parts ?? null,')
  })
})
