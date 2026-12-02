// 白条面板 2026-12-01 改版：「可能算下期」逐笔定（0015 due_shift）、改了金额也算勾上的全部还清（差额校准挂在还款上）。
// 用户视角：花呗每月 8 号还款，今天 12/1。11/12 还了上一期，之后 11/24、12/1 又下了两单（「本期已还过款，这笔可能算下期」）。
import { describe, expect, it } from 'vitest'
import type { Account, Transaction } from '../types'
import { balances, creditBill } from './compute'

const boc: Account = { id: '00000000-0000-4000-8000-0000000000b1', name: '中国银行', kind: 'bank', sort: 1, is_archived: false, repay_day: null, facade_offset: null, defer_after_repay: null }
const hb: Account = { id: '00000000-0000-4000-8000-0000000000b2', name: '花呗/淘宝', kind: 'credit', sort: 6, is_archived: false, repay_day: 8, facade_offset: null, defer_after_repay: null }
const ACCS = [boc, hb]
let n = 0
const tx = (o: Partial<Transaction>): Transaction => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  date: '2026-11-01',
  type: 'expense',
  amount: 100,
  account_id: hb.id,
  to_account_id: null,
  category_id: '00000000-0000-4000-8000-0000000000c1',
  note: null,
  installments: null,
  settles: null,
  hidden: null,
  is_offset: null,
  created_at: `2026-11-01T00:00:${String(n % 60).padStart(2, '0')}.000Z`,
  ...o,
})
const repay = (date: string, amount: number, settles: string[] | null = null) => tx({ date, type: 'transfer', amount, account_id: boc.id, to_account_id: hb.id, category_id: null, note: '还款', settles })
const diff = (repayId: string, cents: number, date = '2026-12-01') => tx({ date, type: 'adjust', amount: cents, account_id: hb.id, category_id: null, note: '还款差额', settles: [repayId] })

const OLD = tx({ date: '2026-10-28', amount: 7130 }) // 上一期，11/8 到期
const PAID_OLD = repay('2026-11-12', 7130)
const SOAP = tx({ date: '2026-11-08', amount: 1915, installments: 3 }) // 12/8、1/8、2/8
const SOFA = tx({ date: '2026-11-10', amount: 6338, installments: 3 })
const NOV24 = tx({ date: '2026-11-24', amount: 2080 })
const DEC1 = tx({ date: '2026-12-01', amount: 2240 })
const BASE = [OLD, PAID_OLD, SOAP, SOFA, NOV24, DEC1]
const TODAY = '2026-12-01'

/** 所有还没被抵掉的期之和 ≡ 账户欠款，换哪一天问都成立（白条的核心不变量） */
function owedOk(txs: Transaction[]) {
  const owed = Math.max(0, -(balances(txs, ACCS)[hb.id] ?? 0))
  for (const d of ['2026-12-01', '2026-12-08', '2026-12-20', '2027-01-08', '2027-02-09']) {
    const b = creditBill(txs, hb, d)
    const unpaid = [...b.rows, ...b.upcoming].reduce((s, r) => s + r.due.amount - r.paid, 0)
    if (unpaid !== owed) expect.fail(`${d}：未还合计 ${unpaid} ≠ 欠款 ${owed}`)
  }
}

describe('「本期已还过款，这笔可能算下期」逐笔定', () => {
  it('没定过：两笔都标提醒，算在 12/8', () => {
    const b = creditBill(BASE, hb, TODAY)
    expect(b.rows.filter((r) => r.afterRepay).map((r) => r.tx.id).sort()).toEqual([NOV24.id, DEC1.id].sort())
    expect(b.afterRepayTotal).toBe(2080 + 2240)
  })
  it('12/1 那笔定了「算下期」：挪到 1/8；11/24 那笔定了「算本期」：留在 12/8、不再提醒', () => {
    // 变异：deferOf 不看 due_shift → 12/1 那笔还在本期，红；afterRepay 不看 due_shift → 11/24 照样提醒，红
    const txs = BASE.map((t) => (t.id === DEC1.id ? { ...t, due_shift: 1 } : t.id === NOV24.id ? { ...t, due_shift: 0 } : t))
    const b = creditBill(txs, hb, TODAY)
    expect(b.rows.some((r) => r.tx.id === DEC1.id)).toBe(false)
    expect(b.upcoming.find((r) => r.tx.id === DEC1.id)!.due.date).toBe('2027-01-08')
    const nov = b.rows.find((r) => r.tx.id === NOV24.id)!
    expect(nov.due.date).toBe('2026-12-08')
    expect(nov.afterRepay).toBe(false)
    expect(b.afterRepayTotal).toBe(0)
    expect(b.total).toBe(638 + 2112 + 2080)
    owedOk(txs)
  })
  it('分期订单定了「算下期」：每一期都往后挪一个还款日', () => {
    const txs = BASE.map((t) => (t.id === SOFA.id ? { ...t, due_shift: 1 } : t))
    const dates = [...creditBill(txs, hb, TODAY).upcoming].filter((r) => r.tx.id === SOFA.id).map((r) => r.due.date)
    expect(dates).toEqual(['2027-01-08', '2027-02-08', '2027-03-08'])
    owedOk(txs)
  })
})

describe('改了金额也算勾上的全部还清（差额记一条校准，挂在这笔还款上）', () => {
  // 本期勾上全部：洗衣粉第 1 期 6.38 + 沙发第 1 期 21.12 + 两顿晚饭（一次还清的，记进 settles）
  const picked = 638 + 2112 + 2080 + 2240
  it('少付 5 块（优惠 / 抹零）：本期全部还清，还差 0；往后几期一分没动', () => {
    // 变异：creditBill 不把差额并进那笔还款 → 最后一行「已还 x，还差 5」，红
    const r = repay(TODAY, picked - 500, [NOV24.id, DEC1.id])
    const txs = [...BASE, r, diff(r.id, 500)]
    const b = creditBill(txs, hb, TODAY)
    expect(b.left).toBe(0)
    expect(b.rows.every((x) => x.paid === x.due.amount)).toBe(true)
    // 变异：差额校准又被当成没指名的还款往前顶 → 往后那期被提前还了 5 块，红
    expect(b.prepaid).toBe(0)
    owedOk(txs)
  })
  it('多付 2 块（利息 / 手续费）：本期全部还清，多的不顶到下一期', () => {
    // 变异：不并差额 → 多的 2 块顶到 1/8 那期（prepaid = 200），红
    const r = repay(TODAY, picked + 200, [NOV24.id, DEC1.id])
    const txs = [...BASE, r, diff(r.id, -200)]
    const b = creditBill(txs, hb, TODAY)
    expect(b.left).toBe(0)
    expect(b.prepaid).toBe(0)
    owedOk(txs)
  })
  it('点进这笔还款改勾选：它和它的差额一起当不存在，和删了再看一样', () => {
    const r = repay(TODAY, picked - 500, [NOV24.id, DEC1.id])
    const d = diff(r.id, 500)
    const editing = creditBill([...BASE, r, d], hb, TODAY, r.id)
    const without = creditBill(BASE, hb, TODAY)
    expect(editing.total).toBe(without.total)
    expect(editing.paid).toBe(without.paid)
    expect(editing.prepaid).toBe(without.prepaid)
  })
  it('在流水页只删了那笔还款、差额校准留着：当普通校准算，账照样对得上', () => {
    const r = repay(TODAY, picked - 500, [NOV24.id, DEC1.id])
    owedOk([...BASE, diff(r.id, 500)])
  })
  it('不带差额的老还款照旧：少付就留着没还完的', () => {
    const r = repay(TODAY, picked - 500, [NOV24.id, DEC1.id])
    expect(creditBill([...BASE, r], hb, TODAY).left).toBe(500)
  })
})

describe('存取', () => {
  it('备份校验：「算本期 / 算下期」只收 0、1 或空，老备份没有这一列按空算', async () => {
    const { validateImport } = await import('./validate')
    const snap = (t: Partial<Transaction>) => ({ accounts: ACCS, categories: [{ id: '00000000-0000-4000-8000-0000000000c1', kind: 'expense' as const, parent_id: null, name: '日常开支', icon: null, sort: 1, is_archived: false, note: null }], transactions: [tx(t)], facade_adjusts: [], meter_readings: [] })
    expect(validateImport(snap({ due_shift: 1 })).transactions[0].due_shift).toBe(1)
    expect(validateImport(snap({})).transactions[0].due_shift).toBeNull()
    expect(() => validateImport(snap({ due_shift: 2 }))).toThrow(/算本期/)
  })
  it('编辑页改一笔白条支出：把定过的「算本期 / 算下期」带回去（不然 api 写 null 抹掉）', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('../pages/Entry.tsx', import.meta.url), 'utf8')
    expect(src).toContain('due_shift: dueShift,')
    expect(src).toContain('editing.date === date && editing.account_id === accountId ? (editing.due_shift ?? null) : null')
  })
})

describe('长按「已经付过了」：补记一笔只还这一单的还款', () => {
  it('12/1 那单已经付过了：本期照样列着它、算已还清、标是哪笔还款，不再提醒；「已还」多了这一笔', () => {
    // 变异：结清了的单照旧整单不列 → 找不到这一行，红
    const r = repay(TODAY, 2240, [DEC1.id])
    const before = creditBill(BASE, hb, TODAY)
    const b = creditBill([...BASE, r], hb, TODAY)
    const row = b.rows.find((x) => x.tx.id === DEC1.id)!
    expect(row.paid).toBe(2240)
    expect(row.settledBy).toBe(r.id)
    expect(row.afterRepay).toBe(false)
    expect(b.total).toBe(before.total)
    expect(b.paid).toBe(before.paid + 2240)
    expect(b.left).toBe(before.left - 2240)
    owedOk([...BASE, r])
  })
  it('填的比欠的少（红包抵了几块）：差额记校准，这单照样整单还清，别的单一分没动', () => {
    const r = repay(TODAY, 2000, [DEC1.id])
    const txs = [...BASE, r, diff(r.id, 240)]
    const b = creditBill(txs, hb, TODAY)
    expect(b.rows.find((x) => x.tx.id === DEC1.id)!.paid).toBe(2240)
    expect(b.paid).toBe(2240)
    expect(b.prepaid).toBe(0)
    owedOk(txs)
  })
  it('往后那期的单结清了也列着（算已还清、标是哪笔），好划进「已经付过了」那一栏、能撤销', () => {
    // 变异：结清了的往后几期不列 → 找不到，红
    const later = { ...DEC1, due_shift: 1 }
    const r = repay(TODAY, 2240, [DEC1.id])
    const txs = [...BASE.filter((t) => t.id !== DEC1.id), later, r]
    const row = creditBill(txs, hb, TODAY).upcoming.find((x) => x.tx.id === DEC1.id)!
    expect(row.paid).toBe(2240)
    expect(row.settledBy).toBe(r.id)
    owedOk(txs)
  })
  it('改这笔还款时它结清的那单回到没还（和删了再看一样）', () => {
    const r = repay(TODAY, 2240, [DEC1.id])
    const row = creditBill([...BASE, r], hb, TODAY, r.id).rows.find((x) => x.tx.id === DEC1.id)!
    expect(row.paid).toBe(0)
    expect(row.settledBy).toBeNull()
  })
})

describe('长按「已经付过了」：直接抹掉，不扣任何账户（用户 2026-12-01 改选的）', () => {
  // 白条上的一条校准，指名结清这一单
  // 现在的记法：指名哪一单（settles）、第几期（installments）；一次还清的单不写第几期也认第 1 期
  const paidOff = (orderId: string | null, cents: number, seq: number | null = null) =>
    tx({ date: TODAY, type: 'adjust', amount: cents, account_id: hb.id, category_id: null, note: '已经付过了', settles: orderId ? [orderId] : null, installments: seq })
  it('12/1 那单点了「已经付过了」：本期照样列着、算已还清，标是这条记录；别的单一分没动；银行没扣', () => {
    // 变异：校准不认 settles → 钱按往前顶给了最早的洗衣粉那期，12/1 那单照样欠着，红
    const a = paidOff(DEC1.id, 2240)
    const txs = [...BASE, a]
    const b = creditBill(txs, hb, TODAY)
    const row = b.rows.find((x) => x.tx.id === DEC1.id)!
    expect(row.paid).toBe(2240)
    expect(row.settledBy).toBe(a.id)
    expect(b.rows.filter((x) => x.tx.id !== DEC1.id).every((x) => x.paid === 0)).toBe(true)
    expect(balances(txs, ACCS)[boc.id]).toBe(balances(BASE, ACCS)[boc.id])
    owedOk(txs)
  })
  it('分期的沙发第 1/3 期点了：就是这一期付了（划走、标是这条记录），别的单一分没动，不能再点第二次', () => {
    // 变异：分期订单的钱照老规矩往前顶 → 给了最早的洗衣粉那期，沙发那期照样欠着（可以一直点），红
    const a = paidOff(SOFA.id, 2112, 1)
    const txs = [...BASE, a]
    const b = creditBill(txs, hb, TODAY)
    const sofa1 = b.rows.find((x) => x.tx.id === SOFA.id && x.due.seq === 1)!
    expect(sofa1.paid).toBe(2112)
    expect(sofa1.settledBy).toBe(a.id)
    expect(b.rows.filter((x) => x.tx.id !== SOFA.id).every((x) => x.paid === 0)).toBe(true)
    expect(b.upcoming.filter((x) => x.tx.id === SOFA.id).every((x) => x.paid === 0 && x.settledBy === null)).toBe(true)
    owedOk(txs)
  })
  it('分期的第 1、2 期都点了：两期都算付过，各是各的', () => {
    const txs = [...BASE, paidOff(SOFA.id, 2112, 1), paidOff(SOFA.id, 2112, 2)]
    const b = creditBill(txs, hb, TODAY)
    const paidSeqs = [...b.rows, ...b.upcoming].filter((x) => x.tx.id === SOFA.id && x.settledBy).map((x) => x.due.seq)
    expect(paidSeqs.sort()).toEqual([1, 2])
    owedOk(txs)
  })
  it('没指名的校准照旧：从最早没还的那期往后顶', () => {
    const txs = [...BASE, paidOff(null, 2112)]
    expect(creditBill(txs, hb, TODAY).paid).toBe(2112)
    owedOk(txs)
  })
  it('还款差额那种校准（settles 存的是还款 id）不会被当成结清', () => {
    const r = repay(TODAY, 4000, [NOV24.id])
    const b = creditBill([...BASE, r, diff(r.id, 320)], hb, TODAY)
    expect(b.rows.find((x) => x.tx.id === NOV24.id)!.settledBy).toBe(r.id)
  })
})

describe('到期以后就不单独标了（用户 2026-12-01：「如果时间到了，自动归为正常的已经付过了」）', () => {
  it('12/1 点了「已经付过了」的那单：12/8 当天还在「已经付过了」里，12/9 起和正常还清的一样退场', () => {
    // 变异：逾期的结清了也列着 → 12/9 还挂在面板上，红
    const a = tx({ date: TODAY, type: 'adjust', amount: 2080, account_id: hb.id, category_id: null, note: '已经付过了', settles: [NOV24.id] })
    const txs = [...BASE, a]
    const on8 = creditBill(txs, hb, '2026-12-08')
    expect(on8.rows.find((x) => x.tx.id === NOV24.id)!.settledBy).toBe(a.id)
    const on9 = creditBill(txs, hb, '2026-12-09')
    expect([...on9.rows, ...on9.upcoming].some((x) => x.tx.id === NOV24.id)).toBe(false)
    // 和正常还清的一样：同一期别的单还清了也是这样退场
    const r = repay('2026-12-05', 638 + 2112)
    const on9b = creditBill([...txs, r], hb, '2026-12-09')
    expect(on9b.rows.some((x) => x.due.date === '2026-12-08')).toBe(on9b.rows.some((x) => x.due.date === '2026-12-08' && x.paid < x.due.amount))
  })
})

describe('你截图里的情况（v1.5.8、v1.5.9 留下的记录，用户 2026-12-01）', () => {
  // v1.5.8：分期点「已经付过了」记的是一条没指名的校准（钱进了往前顶的池子）
  const v158 = tx({ date: TODAY, type: 'adjust', amount: 638, account_id: hb.id, category_id: null, note: '已经付过了 · 11/8 经常生活开支 · 日用百货 · 洗衣粉 第 1/3 期' })
  // v1.5.9：指名了这一单，但没写第几期（备注里有）
  const v159 = tx({ date: TODAY, type: 'adjust', amount: 639, account_id: hb.id, category_id: null, note: '已经付过了 · 11/8 经常生活开支 · 日用百货 · 洗衣粉 第 3/3 期', settles: [SOAP.id] })
  it('晚饭不再被抵 ¥6.38，洗衣粉第 2/3 期不再冒出 ¥0.01；第 3/3 期就是点的那期', () => {
    // 变异：不读备注里的第几期 → v1.5.9 那条落到第 1/3 期，v1.5.8 那条的钱被挤到别的单上，红
    const txs = [...BASE, v158, v159]
    const b = creditBill(txs, hb, TODAY)
    const all = [...b.rows, ...b.upcoming]
    const soap = (k: number) => all.find((x) => x.tx.id === SOAP.id && x.due.seq === k)!
    expect(all.find((x) => x.tx.id === DEC1.id)!.paid).toBe(0)
    expect(all.find((x) => x.tx.id === NOV24.id)!.paid).toBe(0)
    expect(all.filter((x) => x.tx.id === SOFA.id).every((x) => x.paid === 0)).toBe(true)
    expect(soap(3)).toMatchObject({ paid: 639, settledBy: v159.id })
    expect(soap(2).paid).toBe(0)
    // v1.5.8 那条没指名，照往前顶的老规矩落在最早没还的洗衣粉第 1/3 期（显示「这一期已还清」，不能从面板撤销，要修数据）
    expect(soap(1)).toMatchObject({ paid: 638, settledBy: null })
    owedOk(txs)
  })
  it('新记的「已经付过了」写明第几期：点第 3/3 期就是第 3/3 期，备注被改了也不受影响', () => {
    const m = tx({ date: TODAY, type: 'adjust', amount: 639, account_id: hb.id, category_id: null, note: '随便改的备注', settles: [SOAP.id], installments: 3 })
    const all = (() => {
      const b = creditBill([...BASE, m], hb, TODAY)
      return [...b.rows, ...b.upcoming]
    })()
    expect(all.find((x) => x.tx.id === SOAP.id && x.due.seq === 3)).toMatchObject({ paid: 639, settledBy: m.id, marks: [m.id] })
    expect(all.filter((x) => !(x.tx.id === SOAP.id && x.due.seq === 3)).every((x) => x.paid === 0)).toBe(true)
  })
})

describe('别处不能把「第几期」抹掉', () => {
  it('编辑页改「已经付过了」那条校准（改金额、备注）：第几期原样带回去', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('../pages/Entry.tsx', import.meta.url), 'utf8')
    expect(src).toContain("type === 'adjust' && editing?.type === 'adjust' && editing.account_id === accountId ? (editing.installments ?? null) : null")
  })
})

describe('v1.5.9 同一期点了好几次留下的记录（2026-12-01 发布前审查抓到的）', () => {
  const legacy = (amount: number, k: number, n = 3) =>
    tx({ date: TODAY, type: 'adjust', amount, account_id: hb.id, category_id: null, note: `已经付过了 · 11/8 经常生活开支 · 日用百货 · 洗衣粉 第 ${k}/${n} 期`, settles: [SOAP.id] })
  const others = (txs: Transaction[]) => {
    const b = creditBill(txs, hb, TODAY)
    return [...b.rows, ...b.upcoming].filter((x) => x.tx.id !== SOAP.id).map((x) => `${x.tx.id}#${x.due.seq}=${x.paid}`)
  }
  it('点了两次第 3/3 期：钱只在洗衣粉这一单里（第 3 期 + 最早那期），晚饭和别的单一分不动', () => {
    // 变异：多出来的钱回整个白条的池子 → 晚饭被抵，红
    const txs = [...BASE, legacy(639, 3), legacy(639, 3)]
    expect(others(txs)).toEqual(others(BASE))
    const b = creditBill(txs, hb, TODAY)
    const soap = [...b.rows, ...b.upcoming].filter((x) => x.tx.id === SOAP.id).map((x) => [x.due.seq, x.paid])
    // 第 3 期 6.39 付满；第二条 6.39 落到第 1 期（6.38）付满，多出的 1 分补到第 2 期——只在这一单里
    expect(soap).toEqual([[1, 638], [2, 1], [3, 639]])
    owedOk(txs)
  })
  it('点了三次：洗衣粉三期都付满，别的单一分不动', () => {
    const txs = [...BASE, legacy(638, 3), legacy(638, 3), legacy(639, 3)]
    expect(others(txs)).toEqual(others(BASE))
    const b = creditBill(txs, hb, TODAY)
    expect([...b.rows, ...b.upcoming].filter((x) => x.tx.id === SOAP.id).every((x) => x.paid === x.due.amount)).toBe(true)
    owedOk(txs)
  })
  it('重复的那条挂在它备注写的那一期（第 3 期）的 dupes 上，撤销第 3 期时一起删', () => {
    const a = legacy(639, 3)
    const c = legacy(639, 3)
    const b = creditBill([...BASE, a, c], hb, TODAY)
    const third = [...b.rows, ...b.upcoming].find((x) => x.tx.id === SOAP.id && x.due.seq === 3)!
    expect(third).toMatchObject({ settledBy: a.id, marks: [a.id], dupes: [c.id] })
  })
})

describe('改一笔还款的时候不能点「已经付过了」（2026-12-01 发布前审查抓到的：那时的账单当那笔还款不存在，按它记会多抹钱）', () => {
  it('长按、行上的按钮都挡住；记的金额按真实的账单重算', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('../pages/Accounts.tsx', import.meta.url), 'utf8')
    expect(src).toContain('if (!credit || editingRepay) return')
    expect(src).toContain('const real = creditBill(txs, credit, today0)')
    expect(src).toMatch(/p\.fired = false\n\s+\/\/[^\n]*\n\s+if \(editingRepay\) return/)
    expect(src).toContain('{r.afterRepay && !editingRepay ? (')
  })
})

describe('旧记录重复点的那几条：只补这一单的缺口，排在往前顶之后，不挤动任何还款', () => {
  it('有一笔没指名的还款顶到了洗衣粉第 1 期和沙发：多出来那条只补洗衣粉自己的缺口，沙发、晚饭一分不变', () => {
    // 变异：重复的那条先补缺口再往前顶 / 当成最早那期的标 → 洗衣粉第 1 期不再拿还款，那 ¥6.38 挤到沙发上，红
    const R = repay('2026-12-05', 1000)
    const legacy = (k: number) => tx({ date: TODAY, type: 'adjust', amount: 638, account_id: hb.id, category_id: null, note: `已经付过了 · 11/8 经常生活开支 · 日用百货 · 洗衣粉 第 ${k}/3 期`, settles: [SOAP.id] })
    const once = [...BASE, R, legacy(2)]
    const twice = [...once, legacy(2)]
    const pick = (txs: Transaction[]) => {
      const b = creditBill(txs, hb, TODAY)
      return new Map([...b.rows, ...b.upcoming].map((x) => [`${x.tx === SOAP ? 'SOAP' : x.tx.id}#${x.due.seq}`, x.paid]))
    }
    const a = pick(once)
    const b = pick(twice)
    for (const [k, v] of a) if (!k.startsWith('SOAP')) expect(b.get(k)).toBe(v)
    // 洗衣粉：第 1 期照旧被那笔还款顶满，第 2 期是点的那期，多出来那条补第 3 期的缺口
    expect([b.get('SOAP#1'), b.get('SOAP#2'), b.get('SOAP#3')]).toEqual([638, 638, 638])
    owedOk(twice)
  })
})

describe('撤销（2026-12-01 第二轮审查抓到的）', () => {
  const legacy = (amount: number, k: number) =>
    tx({ date: TODAY, type: 'adjust', amount, account_id: hb.id, category_id: null, note: `已经付过了 · 11/8 经常生活开支 · 日用百货 · 洗衣粉 第 ${k}/3 期`, settles: [SOAP.id] })
  const rowsOf = (txs: Transaction[]) => {
    const b = creditBill(txs, hb, TODAY)
    return [...b.rows, ...b.upcoming]
  }
  const paidMap = (txs: Transaction[]) => new Map(rowsOf(txs).map((x) => [`${x.tx.id}#${x.due.seq}`, x.paid]))
  it('有重复的旧记录时点第 2 期再撤销：回到点之前（第 1 期照旧 6.38、第 2 期照旧 0.01），不连带别的期', () => {
    // 变异：补缺口的旧记录也挂到被补的期上 → 撤销把它整条删了，第 1 期跟着变回没还，红
    const base = [...BASE, legacy(639, 3), legacy(639, 3)]
    const second = rowsOf(base).find((x) => x.tx.id === SOAP.id && x.due.seq === 2)!
    const m = tx({ date: TODAY, type: 'adjust', amount: second.due.amount - second.paid, account_id: hb.id, category_id: null, note: '已经付过了', settles: [SOAP.id], installments: 2 })
    const after = rowsOf([...base, m]).find((x) => x.tx.id === SOAP.id && x.due.seq === 2)!
    expect(after.paid).toBe(after.due.amount)
    const gone = new Set([...after.marks, ...after.dupes])
    expect(paidMap([...base, m].filter((t) => !gone.has(t.id)))).toEqual(paidMap(base))
  })
  it('被重复的旧记录补满的期：算已还清，但不挂那几条（不能从这一期撤销）', () => {
    const base = [...BASE, legacy(639, 3), legacy(639, 3)]
    const first = rowsOf(base).find((x) => x.tx.id === SOAP.id && x.due.seq === 1)!
    expect(first).toMatchObject({ paid: 638, settledBy: null, marks: [] })
  })
  it('v1.5.9 同一期点了三次：撤销那一期，三条一起删，三期都回到没还；别的单一分不动，也不会又被顶上来', () => {
    // 变异：只删打在这一期上的那一条 → 下一条重复的顶上来，第 3 期还是已付，红
    const ls = [legacy(638, 3), legacy(638, 3), legacy(639, 3)]
    const base = [...BASE, ...ls]
    const third = rowsOf(base).find((x) => x.tx.id === SOAP.id && x.due.seq === 3)!
    expect(third.marks).toEqual([ls[0].id])
    expect(third.dupes).toEqual([ls[1].id, ls[2].id])
    const gone = new Set([...third.marks, ...third.dupes])
    expect(paidMap(base.filter((t) => !gone.has(t.id)))).toEqual(paidMap(BASE))
  })
})

describe('存完记录、按撤销时不冲掉正在改的还款（2026-12-01 第二轮审查抓到的）', () => {
  it('markPaid / setDueShift 存完、提示条上的撤销：先看弹层是不是还停在这个白条的正常记账状态，勾选用函数式更新', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(new URL('../pages/Accounts.tsx', import.meta.url), 'utf8')
    expect(src).toContain("const samePanel = (creditId: string) => panelNow.current.creditId === creditId && !panelNow.current.editing")
    // 存完以后：不再拿点的时候的旧 picked 覆盖
    expect(src).not.toContain('setPicked(new Set([...picked].filter((k) => k !== keyOf(r))))')
    expect(src).not.toContain("const next = new Set([...picked].filter((k) => !k.startsWith(`${raw.id}#`)))")
    expect(src.match(/if \(samePanel\(/g)?.length).toBeGreaterThanOrEqual(2)
    expect(src).toContain('if (creditTarget2 && samePanel(creditTarget2.id))')
  })
})
