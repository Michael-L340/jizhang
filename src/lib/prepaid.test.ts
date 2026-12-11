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
  const part = (b: Transaction[], id: string) => prepaidCards(b).get(id)!.parts.find((p) => p.r.id === id)!
  it('充 300 送 35，吃 20 计 ¥17.91，余额 315；充值那天留 282.09', () => {
    const r = tx({ amount: 30000, prepaid_face: 33500 })
    const u = tx({ date: '2026-12-02', amount: 2000, account_id: null, settles: [r.id] })
    const c = prepaidCards([r, u]).get(r.id)!
    expect(c.uses[0].counted).toBe(1791)
    expect(c.left).toBe(31500)
    expect(part([r, u], r.id).remain).toBe(30000 - 1791)
  })

  it('全部用完时合计正好是实付：每笔按「累计到这一笔」四舍五入，个别一笔差一分', () => {
    const r = tx({ amount: 30000, prepaid_face: 33500 })
    const uses = Array.from({ length: 16 }, (_, i) => tx({ date: '2026-12-02', amount: i < 15 ? 2000 : 3500, account_id: null, settles: [r.id] }))
    const c = prepaidCards([r, ...uses]).get(r.id)!
    expect(c.left).toBe(0)
    expect(c.uses.reduce((s, u) => s + u.counted, 0)).toBe(30000)
    expect(c.parts[0].remain).toBe(0)
    expect(new Set(c.uses.slice(0, 15).map((u) => u.counted)).size).toBe(2) // 不是每笔都 1791：零头在累计里摊掉
  })

  it('校准只改余额、不算收支：那一下统计不变；之后按「剩下的钱 ÷ 新余额」折算，扣完照样正好是实付', () => {
    const r = tx({ amount: 30000, prepaid_face: 33500 })
    const u1 = tx({ date: '2026-12-02', amount: 2000, account_id: null, settles: [r.id] })
    const down = tx({ date: '2026-12-05', type: 'adjust', amount: -400, account_id: null, category_id: null, settles: [r.id] })
    const book = [r, u1, down]
    const c = prepaidCards(book).get(r.id)!
    expect(c.left).toBe(31100)
    expect(c.uses[1].counted).toBe(0)
    expect(c.parts[0].remain).toBe(30000 - 1791) // 校准那一下，统计一个数都不变
    expect(prepaidBook(book).find((t) => t.id === down.id)).toMatchObject({ type: 'adjust', account_id: null }) // 不换成收支
    // 之后吃 20：按 28209 / 31100 折算 = 18.14（比原来的 17.91 略贵）
    const u2 = tx({ date: '2026-12-06', amount: 2000, account_id: null, settles: [r.id] })
    expect(prepaidCards([...book, u2]).get(r.id)!.uses[2].counted).toBe(1814)
    // 把剩下的扣完：一共正好 300，充值那天归 0
    const rest = tx({ date: '2026-12-09', amount: 29100, account_id: null, settles: [r.id] })
    const c2 = prepaidCards([...book, u2, rest]).get(r.id)!
    expect(c2.left).toBe(0)
    expect(c2.parts[0].remain).toBe(0)
    expect(c2.uses.reduce((s, u) => s + u.counted, 0)).toBe(30000)
  })

  it('校准多了不设上限（用户：「我都校准了你还限制我吗」）：之后每顿便宜一点，扣完还是正好实付', () => {
    const r = tx({ amount: 30000, prepaid_face: 33500 })
    const u1 = tx({ date: '2026-12-02', amount: 2000, account_id: null, settles: [r.id] })
    const up = tx({ date: '2026-12-03', type: 'adjust', amount: 5000, account_id: null, category_id: null, settles: [r.id] })
    const c = prepaidCards([r, u1, up]).get(r.id)!
    expect(c.left).toBe(36500) // 比到账还多也认
    const rest = tx({ date: '2026-12-09', amount: 36500, account_id: null, settles: [r.id] })
    const c2 = prepaidCards([r, u1, up, rest]).get(r.id)!
    expect(c2.uses[2].counted).toBe(30000 - 1791)
    expect(c2.parts[0].remain).toBe(0)
  })

  it('没校准过的和以前一模一样；校准到 0 时卡里剩下的钱留在充值那天', () => {
    const r = tx({ amount: 30000, prepaid_face: 33500 })
    const u1 = tx({ date: '2026-12-02', amount: 2000, account_id: null, settles: [r.id] })
    const zero = tx({ date: '2026-12-03', type: 'adjust', amount: -31500, account_id: null, category_id: null, settles: [r.id] })
    const c = prepaidCards([r, u1, zero]).get(r.id)!
    expect(c.left).toBe(0)
    expect(c.parts[0].remain).toBe(30000 - 1791)
  })

  it('合并（用户 2026-12-10）：旧的剩 5、新充 100 送 30，并在一起余 135；先扣旧的，各按各的比例', () => {
    const old = tx({ amount: 10000, prepaid_face: 13000 })
    const spent = tx({ date: '2026-12-02', amount: 12500, account_id: null, settles: [old.id] })
    const neu = tx({ date: '2026-12-05', amount: 10000, prepaid_face: 13000, settles: [old.id] })
    const eat = tx({ date: '2026-12-06', amount: 2000, account_id: null, settles: [neu.id] })
    const c = prepaidCards([old, spent, neu]).get(neu.id)!
    expect(c.parts.map((p) => p.r.id)).toEqual([old.id, neu.id])
    expect(c.left).toBe(13500)
    const c2 = prepaidCards([old, spent, neu, eat]).get(old.id)!
    const u = c2.uses.find((x) => x.tx.id === eat.id)!
    expect(u.parts.map((h) => [h.r.id, h.face, h.counted])).toEqual([
      [old.id, 500, 385],
      [neu.id, 1500, 1154],
    ])
    expect(u.counted).toBe(1539)
    expect(c2.parts[0].remain).toBe(0) // 旧的扣完了，100 一分不差
  })

  it('合并之前就有的扣储值只从当时已经充了的那几笔里扣', () => {
    const old = tx({ amount: 1000, prepaid_face: 1000 })
    const neu = tx({ date: '2026-12-09', amount: 5000, prepaid_face: 5000, settles: [old.id] })
    const early = tx({ date: '2026-12-03', amount: 1500, account_id: null, settles: [neu.id] })
    const u = prepaidCards([old, neu, early]).get(old.id)!.uses[0]
    expect(u.parts.map((h) => h.r.id)).toEqual([old.id])
    expect(u.over).toBe(500)
  })

  it('mergeEdits / unmergeEdits：头指向头、关着的恢复；取消后各算各的', async () => {
    const { mergeEdits, unmergeEdits } = await import('./prepaid')
    const a = tx({ amount: 1000, prepaid_face: 1000, prepaid_closed: true })
    const b = tx({ date: '2026-12-05', amount: 2000, prepaid_face: 2000 })
    const cs = prepaidCards([a, b])
    const edits = mergeEdits([a, b], cs.get(b.id)!, [cs.get(a.id)!])
    expect(edits).toEqual([{ ...a, settles: [b.id], prepaid_closed: null }])
    const merged = prepaidCards([edits[0], b]).get(b.id)!
    expect(merged.parts.length).toBe(2)
    expect(merged.closed).toBe(false)
    const back = unmergeEdits(merged)
    expect(prepaidCards([...back, b]).get(a.id)!.parts.length).toBe(1)
  })

  it('校准存「平台显示的余额」（用户 2026-12-10）：之后补记校准之前的扣费，校准后的余额不变', () => {
    const r = tx({ amount: 10000, prepaid_face: 10000 })
    const cal = tx({ date: '2026-12-15', type: 'adjust', amount: -2000, prepaid_face: 8000, account_id: null, category_id: null, settles: [r.id] })
    const back = tx({ date: '2026-12-08', amount: 2000, account_id: null, settles: [r.id] })
    expect(prepaidCards([r, cal]).get(r.id)!.left).toBe(8000)
    const c = prepaidCards([r, cal, back]).get(r.id)!
    expect(c.left).toBe(8000) // 平台的 80 里本来就扣过那 20
    expect(c.uses.find((u) => u.cal)!.delta).toBe(0) // 补记之后，那次校准其实没差
    expect(c.uses.find((u) => u.tx.id === back.id)!.counted).toBe(2000)
  })

  it('总闸：审查员抓到的几种绕过「余额不够」都拦住，正常改动放行', async () => {
    const { prepaidGuard, unmergeEdits } = await import('./prepaid')
    // 取消合并（扣过钱）
    const A = tx({ amount: 10000, prepaid_face: 10000 })
    const a1 = tx({ date: '2026-12-02', amount: 9500, account_id: null, settles: [A.id] })
    const B = tx({ date: '2026-12-05', amount: 10000, prepaid_face: 10000, settles: [A.id] })
    const b1 = tx({ date: '2026-12-06', amount: 5000, account_id: null, settles: [A.id] })
    const m = [A, a1, B, b1]
    const ed = unmergeEdits(prepaidCards(m).get(A.id)!)
    expect(prepaidGuard(m, m.map((t) => ed.find((e) => e.id === t.id) ?? t))).toMatch(/取消合并/)
    // 扣费挪到合并的两次充值之间
    expect(prepaidGuard(m, m.map((t) => (t.id === b1.id ? { ...t, date: '2026-12-03' } : t)))).toMatch(/余额不够/)
    // 删掉一次「多了」的校准，后面靠它扣的钱就不够了
    const C = tx({ amount: 10000, prepaid_face: 10000 })
    const c1 = tx({ date: '2026-12-02', amount: 10000, account_id: null, settles: [C.id] })
    const up = tx({ date: '2026-12-03', type: 'adjust', amount: 5000, prepaid_face: 5000, account_id: null, category_id: null, settles: [C.id] })
    const c2 = tx({ date: '2026-12-04', amount: 5000, account_id: null, settles: [C.id] })
    const cb = [C, c1, up, c2]
    expect(prepaidGuard(cb, cb.filter((t) => t.id !== up.id))).toMatch(/余额不够/)
    // 扣过的储值：恢复成普通支出、改类型、删掉
    expect(prepaidGuard(cb, cb.map((t) => (t.id === C.id ? { ...t, prepaid_face: null } : t)))).toMatch(/取消摊销/)
    expect(prepaidGuard(cb, cb.map((t) => (t.id === C.id ? { ...t, type: 'income' as const } : t)))).toMatch(/改类型/)
    expect(prepaidGuard(cb, cb.filter((t) => t.id !== C.id))).toMatch(/不能删除/)
    // 到账改得比已经扣掉的还少
    expect(prepaidGuard(cb, cb.map((t) => (t.id === C.id ? { ...t, amount: 3000, prepaid_face: 3000 } : t)))).toMatch(/余额不够/)
    // 正常的：改备注、删一笔扣费、余额够的新扣费
    expect(prepaidGuard(cb, cb.map((t) => (t.id === c2.id ? { ...t, note: '奶茶' } : t)))).toBeNull()
    expect(prepaidGuard(cb, cb.filter((t) => t.id !== c2.id))).toBeNull()
    expect(prepaidGuard([A], [A, tx({ date: '2026-12-02', amount: 100, account_id: null, settles: [A.id] })])).toBeNull()
    expect(prepaidGuard([], [tx({})])).toBeNull()
  })

  it('合并前单独给某一组校准过：合并时换算成整组的余额，每一刻的余额不变、不吞别的组的钱', async () => {
    const { mergeEdits, prepaidGuard } = await import('./prepaid')
    const B = tx({ date: '2026-12-01', amount: 10000, prepaid_face: 10000 })
    const A = tx({ date: '2026-12-02', amount: 5000, prepaid_face: 5000 })
    const cal = tx({ date: '2026-12-03', type: 'adjust', amount: -1000, prepaid_face: 4000, account_id: null, category_id: null, settles: [A.id] })
    const u = tx({ date: '2026-12-04', amount: 9000, account_id: null, settles: [B.id] })
    const book = [B, A, cal, u]
    const cs = prepaidCards(book)
    const ed = mergeEdits(book, cs.get(A.id)!, [cs.get(B.id)!])
    expect(ed.find((t) => t.id === cal.id)?.prepaid_face).toBe(14000) // 那一刻 B 还剩 100 + A 校准成 40
    const after = book.map((t) => ed.find((e) => e.id === t.id) ?? t)
    expect(prepaidCards(after).get(A.id)!.left).toBe(cs.get(A.id)!.left + cs.get(B.id)!.left)
    expect(prepaidGuard(book, after)).toBeNull()
  })

  it('总闸（第二轮复查）：不误拦、拦得准', async () => {
    const { prepaidGuard, unmergeEdits, prepaidBlocksDelete } = await import('./prepaid')
    // 旧卡扣过、新卡合并进来一次没动：新卡能删、能取消合并（每笔扣费落点不变）
    const A = tx({ amount: 10000, prepaid_face: 10000, note: 'A' })
    const a1 = tx({ date: '2026-12-02', amount: 9500, account_id: null, settles: [A.id] })
    const B = tx({ date: '2026-12-05', amount: 20000, prepaid_face: 20000, settles: [A.id], note: 'B' })
    const m = [A, a1, B]
    expect(prepaidGuard(m, m.filter((t) => t.id !== B.id))).toBeNull()
    expect(prepaidBlocksDelete(m, B.id)).toBeNull()
    expect(prepaidBlocksDelete(m, A.id)).toMatch(/不能删除/)
    const ed = unmergeEdits(prepaidCards(m).get(A.id)!)
    expect(prepaidGuard(m, m.map((t) => ed.find((e) => e.id === t.id) ?? t))).toBeNull()
    // 旧数据本来就超：挪一笔的日子只是换了哪一笔超，不拦；再多超就拦
    const C = tx({ amount: 10000, prepaid_face: 10000 })
    const c1 = tx({ date: '2026-12-02', amount: 8000, account_id: null, settles: [C.id] })
    const c2 = tx({ date: '2026-12-03', amount: 8000, account_id: null, settles: [C.id] })
    const old = [C, c1, c2]
    expect(prepaidGuard(old, old.map((t) => (t.id === c1.id ? { ...t, date: '2026-12-04' } : t)))).toBeNull()
    expect(prepaidGuard(old, old.map((t) => (t.id === c1.id ? { ...t, amount: 9000 } : t)))).toMatch(/余额不够/)
    // 合并过、校准过：充值挪过校准那天要拦
    const D = tx({ date: '2026-12-01', amount: 10000, prepaid_face: 10000 })
    const cal = tx({ date: '2026-12-08', type: 'adjust', amount: -9500, prepaid_face: 500, account_id: null, category_id: null, settles: [D.id] })
    const E = tx({ date: '2026-12-10', amount: 33500, prepaid_face: 33500, settles: [D.id] })
    const g = [D, cal, E]
    expect(prepaidGuard(g, g.map((t) => (t.id === E.id ? { ...t, date: '2026-12-07' } : t)))).toMatch(/校准过/)
    expect(prepaidGuard(g, g.map((t) => (t.id === E.id ? { ...t, date: '2026-12-12' } : t)))).toBeNull()
    // 校准、扣储值早于第一笔充值
    expect(prepaidGuard(g, g.map((t) => (t.id === cal.id ? { ...t, date: '2026-11-30' } : t)))).toMatch(/校准的日子/)
    // 和储值无关的改动走快路径
    const plain = tx({})
    expect(prepaidGuard([...g, plain], [...g, { ...plain, amount: 999999 }])).toBeNull()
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

  it('扣过的储值不能删；列表只列同一边、没关的（正在扣的那组关了也列）', () => {
    const r = tx({ amount: 10000, prepaid_face: 10000 })
    const shut = tx({ amount: 5000, prepaid_face: 5000, prepaid_closed: true })
    const u = tx({ amount: 100, account_id: null, settles: [r.id] })
    expect(prepaidBlocksDelete([r, u], r.id)).toMatch(/扣过/)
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
      const same = cards.filter((c) => c.t.type === type)
      // 三成并到同一边的某一笔上（合并）
      const into = same.length && r() < 0.3 ? same[int(0, same.length - 1)].t.id : null
      const t = tx({ date: day(), type, amount: paid, prepaid_face: face, account_id: r() < 0.5 ? 'wx' : 'boc', category_id: type === 'income' ? 'job' : 'food', settles: into ? [into] : null })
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
      // 校准：随便多少（页面上有上限，这里故意乱来，算法要自己兜住）
      const abs = r() < 0.5
      book.push(tx({ date: day(), type: 'adjust', amount: int(-30000, 30000) || 1, prepaid_face: abs ? int(0, 60000) : null, account_id: null, category_id: null, settles: [c.t.id] }))
    } else {
      book.push(tx({ date: day(), type, amount: int(1, 20000), account_id: r() < 0.3 ? null : 'wx', category_id: type === 'income' ? 'job' : 'food' }))
    }
  }
  return book
}

describe('储值：400 份乱账的不变量', () => {
  it('Σ折算 + 留在储值那天的 ≡ 实付（每一笔）；用完 ≡ 一分不差；校准计 0；只扣已经充了的；每个账户每天的余额不变；日期不动', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const book = randomBook(seed)
      const cs = prepaidCards(book)
      for (const c of new Set(cs.values())) {
        for (const p of c.parts) {
          const a = c.uses.reduce((s, u) => s + u.parts.filter((h) => h.r.id === p.r.id).reduce((x, h) => x + h.counted, 0), 0)
          if (a + p.remain !== p.paid) expect.fail(`seed ${seed}：${p.r.id} Σa ${a} + 留 ${p.remain} ≠ 实付 ${p.paid}`)
          // 最后一次动它的是扣费、而且扣到了 0：卡里的钱一分不剩
          const last = [...c.uses].reverse().find((u) => u.parts.some((h) => h.r.id === p.r.id))
          if (last && !last.cal && p.left === 0 && p.remain !== 0) expect.fail(`seed ${seed}：${p.r.id} 扣完了还留 ${p.remain}`)
          if (p.remain < 0 || p.remain > p.paid || p.left < 0) expect.fail(`seed ${seed}：${p.r.id} 越界 留${p.remain} 余${p.left}`)
        }
        for (const u of c.uses) {
          if (u.cal && u.counted !== 0) expect.fail(`seed ${seed}：校准计了 ${u.counted}`)
          for (const h of u.parts) if (h.r.date > u.tx.date) expect.fail(`seed ${seed}：${u.tx.id} 扣到了之后才充的 ${h.r.id}`)
        }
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
        for (const c of new Set(cs.values())) if (c.r.type === side) want += c.uses.reduce((s, u) => s + u.over, 0)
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
