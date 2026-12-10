// 储值（0018）：折算、零头、余额不变。400 份随机乱账守不变量（固定种子，红了能复现）。
import { describe, expect, it } from 'vitest'
import type { Account, Transaction } from '../types'
import { balances } from './compute'
import { prepaidBook, prepaidCards, prepaidBlocksDelete, prepaidChoices } from './prepaid'

const acc = (id: string, kind: Account['kind'] = 'wallet') => ({ id, name: id, kind, sort: 0, is_archived: false, repay_day: null, defer_after_repay: null }) as Account
const ACCS = [acc('wx'), acc('boc', 'bank')]
let n = 0
function tx(over: Partial<Transaction>): Transaction {
  n++
  return {
    id: `t${String(n).padStart(5, '0')}`, date: '2026-12-01', type: 'expense', amount: 100, account_id: 'wx', to_account_id: null, category_id: 'food',
    note: null, installments: null, settles: null, hidden: null, is_offset: null, created_at: `2026-12-01T00:00:${String(n % 60).padStart(2, '0')}.000Z`, ...over,
  }
}

describe('储值：例子', () => {
  it('充 300 送 35，吃 20 计 ¥17.91，余额 315；充值那天留 282.09', () => {
    const r = tx({ amount: 30000, prepaid_face: 33500 })
    const u = tx({ date: '2026-12-02', amount: 2000, account_id: null, settles: [r.id] })
    const c = prepaidCards([r, u]).get(r.id)!
    expect(c.uses[0].counted).toBe(1791)
    expect(c.left).toBe(31500)
    expect(c.remain).toBe(30000 - 1791)
  })

  it('全部用完时合计正好是实付：每笔按「累计到这一笔」四舍五入，个别一笔差一分', () => {
    const r = tx({ amount: 30000, prepaid_face: 33500 })
    const uses = Array.from({ length: 16 }, (_, i) => tx({ date: '2026-12-02', amount: i < 15 ? 2000 : 3500, account_id: null, settles: [r.id] }))
    const c = prepaidCards([r, ...uses]).get(r.id)!
    expect(c.left).toBe(0)
    expect(c.uses.reduce((s, u) => s + u.counted, 0)).toBe(30000)
    expect(c.remain).toBe(0)
    expect(new Set(c.uses.slice(0, 15).map((u) => u.counted)).size).toBe(2) // 不是每笔都 1791：零头在累计里摊掉
  })

  it('校准少了 4 元 = 当作今天又扣了 4 元；多了 = 退回，今天那一边变小', () => {
    const r = tx({ amount: 30000, prepaid_face: 33500 })
    const down = tx({ date: '2026-12-05', type: 'adjust', amount: -400, account_id: null, category_id: null, settles: [r.id] })
    const c = prepaidCards([r, down]).get(r.id)!
    expect(c.left).toBe(33100)
    expect(c.uses[0].counted).toBe(358)
    const up = tx({ date: '2026-12-06', type: 'adjust', amount: 400, account_id: null, category_id: null, settles: [r.id] })
    const c2 = prepaidCards([r, down, up]).get(r.id)!
    expect(c2.left).toBe(33500)
    expect(c2.uses[1].counted).toBe(-358)
    const b = prepaidBook([r, down, up])
    expect(b.find((t) => t.id === down.id)).toMatchObject({ type: 'expense', amount: 358, category_id: 'food' })
  })

  it('收入储值同理：预收 1200，上一次课扣 300，那天收入只留 900', () => {
    const r = tx({ type: 'income', category_id: 'job', amount: 120000, prepaid_face: 120000 })
    const u = tx({ date: '2026-12-03', type: 'income', category_id: 'job', amount: 30000, account_id: null, settles: [r.id] })
    const b = prepaidBook([r, u])
    expect(b.find((t) => t.id === r.id)!.amount).toBe(90000)
    expect(b.find((t) => t.id === u.id)!.amount).toBe(30000)
    expect(balances(b, ACCS)).toEqual(balances([r, u], ACCS))
  })

  it('只扣同一边的；挂了账户的、勾了抵消的、自己是储值的都不算扣储值', () => {
    const r = tx({ amount: 10000, prepaid_face: 10000 })
    const wrongSide = tx({ type: 'income', amount: 100, account_id: null, settles: [r.id] })
    const withAcc = tx({ amount: 100, settles: [r.id] })
    const offset = tx({ amount: 100, account_id: null, settles: [r.id], is_offset: true })
    expect(prepaidCards([r, wrongSide, withAcc, offset]).get(r.id)!.uses).toEqual([])
  })

  it('扣过的储值不能删；列表只列同一边、没关的（正在扣的那笔关了也列）', () => {
    const r = tx({ amount: 10000, prepaid_face: 10000 })
    const shut = tx({ amount: 5000, prepaid_face: 5000, prepaid_closed: true })
    const u = tx({ amount: 100, account_id: null, settles: [r.id] })
    expect(prepaidBlocksDelete([r, u], r.id)).toMatch(/扣过1次/)
    expect(prepaidBlocksDelete([r, u], u.id)).toBeNull()
    expect(prepaidBlocksDelete([r], r.id)).toBeNull()
    const cs = prepaidCards([r, shut, u])
    expect(prepaidChoices(cs, 'expense').open.map((c) => c.r.id)).toEqual([r.id])
    expect(prepaidChoices(cs, 'expense').closed.map((c) => c.r.id)).toEqual([shut.id])
    expect(prepaidChoices(cs, 'expense', { keep: shut.id }).open.map((c) => c.r.id).sort()).toEqual([r.id, shut.id].sort())
    expect(prepaidChoices(cs, 'income').open).toEqual([])
  })
})

// ---- 乱账 ----
function lcg(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

function randomBook(seed: number): Transaction[] {
  const r = lcg(seed)
  const int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1))
  const day = () => `2026-${String(int(10, 12)).padStart(2, '0')}-${String(int(1, 28)).padStart(2, '0')}`
  const book: Transaction[] = []
  const cards: { t: Transaction; left: number }[] = []
  for (let i = 0, m = int(5, 40); i < m; i++) {
    const x = r()
    const type = r() < 0.75 ? 'expense' : 'income'
    if (x < 0.25 || !cards.length) {
      const paid = int(1, 100000)
      const face = r() < 0.4 ? paid : paid + int(0, 50000)
      const t = tx({ date: day(), type, amount: paid, prepaid_face: face, account_id: r() < 0.5 ? 'wx' : 'boc', category_id: type === 'income' ? 'job' : 'food' })
      book.push(t)
      cards.push({ t, left: face })
    } else if (x < 0.75) {
      const c = cards[int(0, cards.length - 1)]
      // 大多数在余额以内；偶尔超出（旧数据 / 恢复回来的那种）
      const amount = r() < 0.1 ? int(1, 60000) : Math.max(1, Math.min(c.left, int(1, 30000)))
      book.push(tx({ date: day(), type: c.t.type, amount, account_id: null, settles: [c.t.id], category_id: c.t.category_id }))
      c.left -= amount
    } else if (x < 0.85) {
      const c = cards[int(0, cards.length - 1)]
      // 校准到 [0, 到账] 里的某个数
      const target = int(0, c.t.prepaid_face!)
      if (target !== c.left && c.left >= 0) {
        book.push(tx({ date: day(), type: 'adjust', amount: target - c.left, account_id: null, category_id: null, settles: [c.t.id] }))
        c.left = target
      }
    } else {
      book.push(tx({ date: day(), type, amount: int(1, 20000), account_id: r() < 0.3 ? null : 'wx', category_id: type === 'income' ? 'job' : 'food' }))
    }
  }
  return book
}

describe('储值：400 份乱账的不变量', () => {
  it('Σ折算 + 留在储值那天的 ≡ 实付；用完 ≡ 一分不差；每个账户每天的余额不变；日期不动', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const book = randomBook(seed)
      const cs = prepaidCards(book)
      for (const c of cs.values()) {
        const within = c.uses.reduce((s, u) => s + u.counted - u.over, 0)
        if (within + c.remain !== c.paid) expect.fail(`seed ${seed}：${c.r.id} Σa ${within} + 留 ${c.remain} ≠ 实付 ${c.paid}`)
        if (c.used >= c.face && c.remain !== 0) expect.fail(`seed ${seed}：${c.r.id} 用完了还留 ${c.remain}`)
        if (c.remain < 0 || c.remain > c.paid) expect.fail(`seed ${seed}：${c.r.id} 留 ${c.remain} 越界`)
      }
      const pb = prepaidBook(book)
      const dates = [...new Set(book.map((t) => t.date))].sort()
      for (const d of dates) {
        const a = balances(book.filter((t) => t.date <= d), ACCS)
        const b = balances(pb.filter((t) => t.date <= d), ACCS)
        if (JSON.stringify(a) !== JSON.stringify(b)) expect.fail(`seed ${seed}：${d} 余额变了 ${JSON.stringify(a)} → ${JSON.stringify(b)}`)
      }
      for (const t of pb) {
        const o = book.find((x) => x.id === t.id.replace(/@pp$/, ''))!
        if (t.date !== o.date) expect.fail(`seed ${seed}：${t.id} 日期变了`)
      }
      // 收支合计：储值按实付算一次，扣储值只多出超出到账的那部分
      for (const side of ['expense', 'income'] as const) {
        const got = pb.filter((t) => t.type === side).reduce((s, t) => s + t.amount, 0)
        let want = 0
        const byId = new Map(book.map((t) => [t.id, t]))
        for (const t of book) {
          if (t.type !== side) continue
          const rid = t.account_id === null && t.settles?.length && cs.has(t.settles[0]) && byId.get(t.settles[0])!.type === side ? t.settles[0] : null
          if (rid) continue
          want += t.amount
        }
        for (const c of cs.values()) if (c.r.type === side) want += c.uses.reduce((s, u) => s + u.over, 0)
        if (got !== want) expect.fail(`seed ${seed}：${side} 合计 ${got} ≠ ${want}`)
      }
    }
  })
})

describe('储值：流水页小计 ≡ 统计页那本账', () => {
  it('400 份乱账：每天小计（groupByDay + prepaidAmounts）= outerBook 里那天的收支', async () => {
    const { groupByDay, isFlow } = await import('./compute')
    const { outerBook } = await import('./facade')
    const { prepaidAmounts } = await import('./prepaid')
    for (let seed = 1; seed <= 400; seed++) {
      const book = randomBook(seed)
      const ob = outerBook(book, ACCS, [], 'inner')
      const want = new Map<string, { expense: number; income: number }>()
      for (const t of ob) {
        if (!isFlow(t)) continue
        const s = want.get(t.date) ?? { expense: 0, income: 0 }
        s[t.type as 'expense' | 'income'] += t.amount
        want.set(t.date, s)
      }
      const got = groupByDay(book, { prepaid: prepaidAmounts(prepaidCards(book)) })
      for (const g of got) {
        const w = want.get(g.date) ?? { expense: 0, income: 0 }
        if (g.expense !== w.expense || g.income !== w.income) expect.fail(`seed ${seed}：${g.date} 小计 ${g.expense}/${g.income} ≠ ${w.expense}/${w.income}`)
      }
    }
  })
})
