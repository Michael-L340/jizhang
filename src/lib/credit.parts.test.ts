// 白条「勾哪期就记哪期」（0016 settle_parts，用户 2026-12-09）：记还款时勾了分期的哪几期，钱先给这几期；
//   勾的那几期变成已还，别的每一行「已还」一分不变；没还的合计 ≡ 欠款照旧成立。
// 以及 paidBy（每一期是哪笔钱、哪天抵掉的）：加起来正好 = 已还，甲「白条支出按还款日算」靠它。
// 乱账生成器在 creditLedger.testkit.ts。
import { describe, expect, it } from 'vitest'
import type { Account, Transaction } from '../types'
import { creditBill, type BillRow, type CreditBill } from './compute'
import { bank, keyOf, makeLedger, owedOf, paidMap, unpaidOf } from './creditLedger.testkit'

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

  it('勾了一次还清的单、钱却不够（下期再还 / 在别处改小了金额）：不算结清，钱先补勾的，没还的照旧欠着，账对得上', () => {
    // 以前这几单照样整单结清，差的那点钱凭空消失：面板「还差」比账户欠款少一截（2026-12-09）
    let checked = 0
    for (let seed = 1; seed <= 400; seed++) {
      const { acc, txs, today, r } = makeLedger(seed)
      const b = creditBill(txs, acc, today)
      if (unpaidOf(b) !== owedOf(txs, acc)) continue
      const open = allRows(b).filter((x) => x.paid < x.due.amount && !x.settledBy && (x.due.of > 1 || x.paid === 0))
      const whole = open.filter((x) => x.due.of === 1)
      if (!whole.length) continue
      const picked = [...new Set([whole[0], ...open.filter(() => r() < 0.3)])]
      const full = repayOf(acc, picked, `s${seed}`, today)
      const rep = { ...full, amount: Math.max(1, full.amount - 1 - Math.floor(r() * full.amount * 0.5)) }
      const next = [...txs, rep]
      const after = creditBill(next, acc, today)
      const where = `种子 ${seed}`
      if (unpaidOf(after) !== owedOf(next, acc)) expect.fail(`${where}：没还的 ${unpaidOf(after)} ≠ 欠款 ${owedOf(next, acc)}`)
      // 钱连勾的一次还清的单都不够：这几单一单都不能算结清（够付一次还清的、只是分期少了，一次还清的照旧结清）
      const wholeSum = picked.filter((x) => x.due.of === 1).reduce((s0, x) => s0 + x.due.amount, 0)
      if (rep.amount < wholeSum) for (const x of allRows(after)) if (x.settledBy === rep.id) expect.fail(`${where}：钱不够还被当成结清了 ${keyOf(x)}`)
      const before = paidMap(b)
      const am = paidMap(after)
      const keys = new Set(picked.map(keyOf))
      const dueOf = new Map(allRows(b).map((x) => [keyOf(x), x.due.amount]))
      let gained = 0
      for (const [key, p] of before) {
        const now = am.get(key) ?? dueOf.get(key)!
        if (!keys.has(key) && now !== p) expect.fail(`${where}：没勾的 ${key} 从 ${p} 变成 ${now}`)
        if (keys.has(key)) gained += now - p
      }
      if (gained !== rep.amount) expect.fail(`${where}：勾的一共多还了 ${gained}，还款是 ${rep.amount}`)
      checked++
    }
    expect(checked).toBeGreaterThan(50)
  })

  it('勾了被还过一部分的一次还清单 + 分期，按面板预填的金额还：勾的全部还满，没勾的一分不动', () => {
    // 面板预填的是「还欠多少」；以前那一单按全额整单结清，它从池子分到的钱被挤到没勾的行上（2026-12-09 审查抓到的）
    let checked = 0
    for (let seed = 1; seed <= 1500; seed++) {
      const { acc, txs, today } = makeLedger(seed)
      const b = creditBill(txs, acc, today)
      if (unpaidOf(b) !== owedOf(txs, acc)) continue
      const open = allRows(b).filter((x) => x.paid < x.due.amount && !x.settledBy)
      const partial = open.find((x) => x.due.of === 1 && x.paid > 0)
      const inst = open.filter((x) => x.due.of > 1)
      if (!partial || !inst.length) continue
      const picked = [partial, ...inst.slice(0, 2)]
      const rep = repayOf(acc, picked, `w${seed}`, today)
      const next = [...txs, rep]
      const after = creditBill(next, acc, today)
      const am = paidMap(after)
      const keys = new Set(picked.map(keyOf))
      const dueOf = new Map(allRows(b).map((x) => [keyOf(x), x.due.amount]))
      for (const [key, p] of paidMap(b)) {
        const now = am.get(key) ?? dueOf.get(key)!
        if (!keys.has(key) && now !== p) expect.fail(`种子 ${seed}：没勾的 ${key} 从 ${p} 变成 ${now}`)
        if (keys.has(key) && now !== dueOf.get(key)) expect.fail(`种子 ${seed}：勾的 ${key} 只还了 ${now}/${dueOf.get(key)}`)
      }
      if (unpaidOf(after) !== owedOf(next, acc)) expect.fail(`种子 ${seed}：没还的 ≠ 欠款`)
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
    expect(() => validateImport(snap({ settle_parts: [`${U}#01`] }))).toThrow(/订单 id#期数/) // 对不上「#1」，永远是悬空的键
    expect(() => validateImport(snap({ settle_parts: ['abc#2'] }))).toThrow(/订单 id#期数/)
  })
  it('白条面板记还款、改还款都存勾的分期；从流水编辑页改这笔还款原样带回去', async () => {
    const { readFileSync } = await import('node:fs')
    const acc = readFileSync(new URL('../pages/Accounts.tsx', import.meta.url), 'utf8')
    expect(acc).toContain('settle_parts: partsOfPicked(),')
    expect(acc).toMatch(/amount: repayCents,\s+settles: settlesOfPicked\(\),\s+settle_parts: partsOfPicked\(\),\s+}/)
    expect(acc).toContain("...(t.settle_parts ?? [])")
    const entry = readFileSync(new URL('../pages/Entry.tsx', import.meta.url), 'utf8')
    expect(entry).toContain('settle_parts: editing?.settle_parts ?? null,')
  })
})
