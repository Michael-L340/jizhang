// 「App 的数和你记的原价不一样，必须能逐项拆开、加回去一分不差」（用户 2026-12-16：「万一抵扣呢，摊销呢？要解决的是一类问题」）。
// 乱账里六种换算全混着来（退款、垫付、摊销充值、扣储值、白条按还款日算、还款差额），里外两种模式、各种筛选都撞。
import { describe, expect, it } from 'vitest'
import { bridgeOf, originOf, piecesOf } from './bridge'
import { runLook, SUM_BY, type Look, type LookCtx } from './lookup'
import { Registry } from './registry'
import { bank, makeLedger } from '../creditLedger.testkit'
import { addDays } from '../date'
import { outerBook, outerList } from '../facade'
import type { Account, Category, Transaction } from '../../types'

const cat = (id: string, kind: 'expense' | 'income', name: string, parent_id: string | null = null): Category => ({ id, kind, parent_id, name, icon: null, sort: 0, is_archived: false, note: null })
const CATS = [cat('daily', 'expense', '日常开支'), cat('lunch', 'expense', '午餐', 'daily'), cat('c', 'expense', '非经常生活消费'), cat('fee', 'expense', '手续费利息'), cat('job', 'income', '工资'), cat('gift', 'income', '红包')]
const wx = { ...bank, id: 'wx', name: '微信', kind: 'wallet' } as Account

function world(seed: number) {
  const { acc, txs, today, r } = makeLedger(seed)
  const int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1))
  const day = () => addDays('2026-08-01', int(0, 150))
  let n = 0
  const tx = (o: Partial<Transaction>): Transaction => ({ id: `x${++n}`, date: day(), type: 'expense', amount: int(1, 40000), account_id: 'wx', to_account_id: null, category_id: 'lunch', note: r() < 0.5 ? null : `备注${int(1, 6)}`, installments: null, settles: null, hidden: null, is_offset: null, created_at: `2026-08-01T01:00:00.${String(n).padStart(3, '0')}Z`, ...o })
  const book = [...txs]
  for (let i = 0; i < 14; i++) {
    const income = r() < 0.3
    const t = tx(income ? { type: 'income', category_id: r() < 0.5 ? 'job' : 'gift' } : { category_id: ['lunch', 'daily', 'c'][int(0, 2)] })
    book.push(t)
    // 退款 / 垫付：一半指明抵哪一笔，有的抵好几次，有的抵得比原来还多
    if (r() < 0.5) book.push(tx({ type: income ? 'expense' : 'income', is_offset: true, category_id: t.category_id, settles: r() < 0.5 ? [t.id] : null, amount: int(1, t.amount + 500) }))
    // 外面隐藏
    if (r() < 0.12) t.hidden = true
  }
  // 摊销充值 + 扣储值 + 储值校准
  for (let i = 0; i < 3; i++) {
    const income = r() < 0.25
    const paid = int(1000, 60000)
    const c = tx({ type: income ? 'income' : 'expense', category_id: income ? 'job' : 'lunch', amount: paid, prepaid_face: paid + (r() < 0.5 ? int(0, 20000) : 0), hidden: null })
    book.push(c)
    for (let k = 0; k < int(0, 4); k++) book.push(tx({ type: c.type, category_id: c.category_id, date: addDays(c.date, int(0, 40)), amount: int(1, Math.ceil(paid / 4)), account_id: null, settles: [c.id] }))
    if (r() < 0.3) book.push(tx({ type: 'adjust', category_id: null, date: addDays(c.date, int(0, 40)), account_id: null, settles: [c.id], amount: 5, prepaid_face: int(0, paid) }))
  }
  // 还款差额
  const pays = book.filter((t) => t.type === 'transfer' && t.to_account_id === acc.id)
  if (pays.length && r() < 0.6) book.push(tx({ type: 'adjust', category_id: null, account_id: acc.id, amount: r() < 0.5 ? 33 : -33, settles: [pays[0].id], date: pays[0].date, note: '还款差额' }))
  const accounts = [bank, wx, acc] as Account[]
  const ctx = (mode: 'inner' | 'outer'): LookCtx => ({
    book: outerBook(book, accounts, [], mode, { credits: [acc], interestCat: r() < 0.5 ? 'fee' : null }), pool: outerList(book, accounts, mode), cats: CATS, accounts, meterDays: [], meterSpecs: [], avgDays: 14, todayYmd: today, facts: new Registry(),
  })
  return { r, int, day, today, ctx }
}

describe('乱账 300 份：每个数都拆得开、加得回去', () => {
  it('原价合计 + 各项差 = 计入合计；六种换算都出现过，没有一笔归到「其他」', () => {
    const seen = new Map<string, number>()
    for (let seed = 1; seed <= 300; seed++) {
      const w = world(seed)
      for (const mode of ['inner', 'outer'] as const) {
        const c = w.ctx(mode)
        const raws = new Map(c.pool.map((t) => [t.id, t]))
        const split = new Set(c.book.flatMap((t) => (t.split ? [t.split.id] : [])))
        for (const kind of ['expense', 'income'] as const) {
          const a = w.day()
          const from = a
          const to = addDays(a, w.int(0, 70))
          const now = (t: Transaction) => t.type === kind && t.date >= from && t.date <= to
          const rows = c.book.filter(now)
          const b = bridgeOf(piecesOf(rows, c.pool.filter((t) => now(t) && t.is_offset !== true), raws, split))
          const want = rows.reduce((s, t) => s + t.amount, 0)
          const price = c.pool.filter((t) => now(t) && t.is_offset !== true).reduce((s, t) => s + t.amount, 0)
          if (b.counted !== want || b.list !== price) expect.fail(`种子 ${seed} ${mode} ${kind}：计入 ${b.counted}/${want} 原价 ${b.list}/${price}`)
          if (b.list + b.parts.reduce((s, p) => s + p.cents, 0) !== want) expect.fail(`种子 ${seed}：各项差加不回去`)
          for (const p of b.parts) {
            seen.set(p.why, (seen.get(p.why) ?? 0) + 1)
            if (p.why === '其他') expect.fail(`种子 ${seed}：${JSON.stringify(p.pieces[0])} 没认出来是哪一种`)
          }
        }
      }
    }
    expect([...seen.keys()].sort()).toEqual(['垫付', '扣储值', '摊销充值', '白条按还款日算', '还款差额', '退款'].sort())
  }, 60000)

  it('每种查法、每个登记的数：由哪几笔组成加起来 = 这个数；拆开的几组加起来 = 合计；明细加起来 = 合计', () => {
    let facts = 0
    for (let seed = 1; seed <= 300; seed++) {
      const w = world(seed)
      const c = w.ctx(seed % 2 ? 'inner' : 'outer')
      const from = w.day()
      const to = addDays(from, w.int(0, 70))
      const f = { from, to, cats: w.r() < 0.4 ? ['午餐'] : [], keyword: w.r() < 0.2 ? '备注' : '', account: w.r() < 0.2 ? '微信' : '', min: w.r() < 0.2 ? 50 : null, max: null }
      for (const kind of ['expense', 'income'] as const) {
        const ff = { ...f, kind, cats: kind === 'income' && f.cats.length ? ['工资'] : f.cats }
        for (const by of SUM_BY) {
          const at = c.facts.list.length
          const out = runLook({ do: 'sum', by, ...ff }, c) as Record<string, { 元: number }[]> & { 合计: { 元: number }; 没列的组?: { 元: number } }
          const head = c.facts.list[at]
          if (by) {
            const parts = out[`按${by}拆`].reduce((s, g) => s + Math.round(g.元 * 100), 0) + Math.round((out.没列的组?.元 ?? 0) * 100)
            if (parts !== head.main.n) expect.fail(`种子 ${seed} 按${by}：${parts} ≠ ${head.main.n}`)
          }
        }
        const li = runLook({ do: 'list', sort: w.r() < 0.5 ? 'amount' : 'date', limit: 40, ...ff }, c) as { 明细: { 元: number; 说明?: string }[]; 没列的合计元?: number }
        const total = c.book.filter((t) => t.type === kind).length && (runLook({ do: 'sum', by: '', ...ff }, c) as { 合计: { 元: number } }).合计.元
        // 退款自己单独一行时写正数，加的时候是减
        const got = li.明细.reduce((s, x) => s + Math.round(x.元 * 100) * (/^(退款|垫付)，/.test(x.说明 ?? '') ? -1 : 1), 0) + Math.round((li.没列的合计元 ?? 0) * 100)
        if (got !== Math.round(total * 100)) expect.fail(`种子 ${seed} ${kind} 明细 ${got} ≠ 合计 ${total}`)
      }
      const more: Look[] = [{ do: 'compare', from, to }, { do: 'forecast' }, { do: 'oneoff', from, to }, { do: 'balance', on: '' }, { do: 'credit', account: '' }, { do: 'prepaid' }]
      for (const l of more) runLook(l, c)
      for (const x of c.facts.list) {
        if (!x.items.length) continue
        facts++
        const s = x.items.reduce((n, i) => n + i.cents, 0)
        if (s !== x.main.n) expect.fail(`种子 ${seed}：${x.key} ${x.name} ${x.main.n} ≠ 明细 ${s}`)
      }
    }
    expect(facts).toBeGreaterThan(10000)
  }, 60000)
})

it('拆出来的片指回原来那条', () => {
  const t = { id: 'a@2026-01-01', split: { id: 'a' } } as Transaction
  expect(originOf(t)).toBe('a')
})
