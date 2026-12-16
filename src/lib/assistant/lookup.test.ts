import { describe, expect, it } from 'vitest'
import { calcExpr } from './calc'
import { unverified } from './check'
import { factsOf, ledgerLinkOf, queryOf } from './facts'
import { OUTER_FORBIDDEN, safeOptions } from './guard'
import { runLook, runLooks, type Look, type LookCtx } from './lookup'
import { normNote, oneoffSpends, NEVER_ONEOFF, ALWAYS_ONEOFF, ONEOFF_RARE_MAX } from './oneoff'
import { catMapOf, catPathOf } from './book'
import { historyOf, MAX_BYTES, MAX_LOOKS, runTurn } from './run'
import { outerBook, outerList } from '../facade'
import { addDays } from '../date'
import type { Account, Category, Transaction } from '../../types'

const cat = (id: string, kind: 'expense' | 'income', name: string, parent: string | null = null, extra: Partial<Category> = {}): Category => ({ id, kind, parent_id: parent, name, icon: null, sort: 0, is_archived: false, note: null, ...extra })
const CATS = [
  cat('daily', 'expense', '日常开支'), cat('lunch', 'expense', '午餐', 'daily'), cat('dinner', 'expense', '晚餐', 'daily'), cat('dOther', 'expense', '其他', 'daily'),
  cat('reg', 'expense', '经常生活开支'), cat('phone', 'expense', '话费', 'reg'),
  cat('irr', 'expense', '非经常生活消费'), cat('move', 'expense', '搬家', 'irr'), cat('iOther', 'expense', '其他', 'irr'),
  cat('fun', 'expense', '娱乐消费'), cat('game', 'expense', '游戏充值', 'fun'), cat('tea', 'expense', '奶茶', 'daily', { is_archived: true }),
  cat('salary', 'income', '工资/实习'),
]
const acc = (id: string, name: string, kind: Account['kind'] = 'wallet', extra: Partial<Account> = {}) => ({ id, name, kind, sort: 0, is_archived: false, repay_day: null, defer_after_repay: false, facade_offset: null, ...extra }) as Account
const ACCS = [acc('wx', '微信'), acc('boc', '中国银行', 'bank'), acc('hb', '花呗/淘宝', 'credit', { repay_day: 8 })]
let n = 0
const tx = (date: string, type: Transaction['type'], amount: number, category_id: string | null, extra: Partial<Transaction> = {}): Transaction => ({ id: `id-${++n}`, date, type, amount, account_id: 'wx', to_account_id: null, category_id, note: null, installments: null, settles: null, hidden: null, is_offset: null, created_at: `${date}T10:00:00Z`, ...extra })
const T = '2026-12-16'

// 截图里那个月：日常 792.21、非经常 490.46、娱乐 149.29、经常 115.23，晚餐 488 退回来 375.7
const dinner = tx('2026-12-13', 'expense', 48800, 'dinner')
const RAW = [
  dinner, tx('2026-12-14', 'income', 43560, 'dinner', { is_offset: true, settles: [dinner.id] }), tx('2026-12-04', 'expense', 5990, 'dinner'),
  tx('2026-12-02', 'expense', 67991, 'lunch'), tx('2026-12-03', 'expense', 11523, 'phone'), tx('2026-12-05', 'expense', 19800, 'move'), tx('2026-12-12', 'expense', 29246, 'iOther', { note: '护肤保养' }), tx('2026-12-01', 'expense', 14929, 'game'),
  tx('2026-11-10', 'expense', 10000, 'lunch'), tx('2026-12-08', 'transfer', 50000, null, { account_id: 'boc', to_account_id: 'wx' }),
]
const ctxOf = (raw: Transaction[], mode: 'outer' | 'inner' = 'inner', fadj: Parameters<typeof outerBook>[2] = []): LookCtx => {
  const refs: string[] = []
  return { book: outerBook(raw, ACCS, fadj, mode), pool: outerList(raw, ACCS, mode), cats: CATS, accounts: ACCS, meterDays: [], meterSpecs: [], avgDays: 14, todayYmd: T, refOf: (id) => `r${(refs.includes(id) ? refs.indexOf(id) : refs.push(id) - 1) + 1}` }
}
const base = { kind: 'expense' as const, from: '2026-12-01', to: T, cats: [], keyword: '', account: '', min: null, max: null }
const sumOf = (p: Partial<Extract<Look, { do: 'sum' }>>, c = ctxOf(RAW)) => runLook({ do: 'sum', by: '', ...base, ...p }, c) as Record<string, never>
const listOf = (p: Partial<Extract<Look, { do: 'list' }>>, c = ctxOf(RAW)) => runLook({ do: 'list', sort: 'amount', limit: 15, ...base, ...p }, c) as { 明细: Record<string, unknown>[]; 共几条: number; err?: string }

describe('查账：合计、拆分、明细', () => {
  it('日常 + 经常一起查：907.44，占比由 App 算好（不是 82%）；各类占比带着名字', () => {
    expect(sumOf({ cats: ['日常开支', '经常生活开支'] })).toMatchObject({ 合计元: 907.44, 占同期全部支出: '59%' })
    expect(sumOf({ by: '一级' })).toMatchObject({ 合计元: 1547.19, 按一级拆: [{ 名: '日常开支', 元: 792.21 }, { 名: '非经常生活消费', 元: 490.46 }, { 名: '娱乐消费' }, { 名: '经常生活开支', 元: 115.23 }] })
  })
  it('笔数不算退款；退款单独说', () => {
    expect(sumOf({})).toMatchObject({ 笔数: 7, 已扣掉退款: { 笔数: 1, 合计元: 435.6 } })
  })
  it('明细按实付排：488 退了 435.6 只剩 52.4，不再是最大的一笔', () => {
    const r = listOf({})
    expect(r.明细[0]).toMatchObject({ 元: 679.91 })
    expect(r.明细.find((x) => x.元 === 488)).toMatchObject({ 退款元: 435.6, 实付元: 52.4 })
    const paid = r.明细.map((x) => Number(x.实付元 ?? x.元))
    expect(paid).toEqual([...paid].sort((a, b) => b - a))
    expect(r.共几条).toBe(7)
    expect(JSON.stringify(r)).not.toContain('id-') // 真实 id 不出手机
  })
  it('分类名对不上 = 报错，不放宽成查全部；重名要写全；归档的也查得到', () => {
    expect(sumOf({ cats: ['咖啡'] })).toHaveProperty('err')
    expect(sumOf({ cats: ['其他'] }).err).toContain('非经常生活消费·其他')
    expect(sumOf({ cats: ['非经常生活消费·其他'] })).toMatchObject({ 合计元: 292.46 })
    expect(sumOf({ cats: ['奶茶'] })).toMatchObject({ 合计元: 0 })
    expect(sumOf({ account: '建设银行' })).toHaveProperty('err')
  })
  it('金额、关键词、转账', () => {
    expect(listOf({ min: 190, max: 300 }).明细.map((x) => x.元)).toEqual([292.46, 198])
    expect(listOf({ keyword: '护肤' }).共几条).toBe(1)
    expect(listOf({ kind: 'transfer' }).明细[0]).toMatchObject({ 转账: '中国银行→微信', 元: 500 })
  })
  it('按关键词、金额、账户挑：指定了抵哪一笔的退款跟着那一笔走', () => {
    const meal = tx('2026-12-13', 'expense', 46000, 'dinner', { note: '同事聚餐', account_id: 'boc' })
    const c = ctxOf([meal, tx('2026-12-14', 'income', 38000, 'dinner', { is_offset: true, settles: [meal.id], note: '大家转我' }), tx('2026-12-15', 'income', 100, 'dinner', { is_offset: true, note: '没指定' })])
    for (const p of [{ keyword: '聚餐' }, { min: 400 }, { account: '中国银行' }]) expect(sumOf(p, c)).toMatchObject({ 合计元: 80, 笔数: 1 })
    expect(listOf({ keyword: '聚餐' }, c).明细).toMatchObject([{ 元: 460, 实付元: 80 }])
    expect(factsOf(c.book, CATS, { kind: 'expense', from: '2026-12-01', to: T, parentId: null, childId: null, keyword: '聚餐' }, T)).toMatchObject({ total: 8000, count: 1 })
  })
  it('按还款日拆开的白条单并成一条，写明下单日、整单多少、算在哪几天；不然 AI 会当成记错了', () => {
    const o = tx('2026-11-11', 'expense', 90000, 'move', { account_id: 'hb', installments: 3, note: '耳机' })
    const raw = [o, tx('2026-12-08', 'transfer', 30000, null, { account_id: 'boc', to_account_id: 'hb' })]
    const c = { ...ctxOf(raw), book: outerBook(raw, ACCS, [], 'inner', { credits: ACCS.filter((a) => a.kind === 'credit') }) }
    expect(listOf({ from: '2026-11-01' }, c).明细).toMatchObject([{ 元: 900, 整单元: 900, 下单日: '2026-11-11', 按还款日计入: ['2026-11-11', '2026-12-08'] }])
    expect(listOf({}, c).明细).toMatchObject([{ 元: 300, 整单元: 900, 按还款日计入: ['2026-12-08'] }])
  })
  it('查询卡片：分类名对不上改成关键词搜，不查全部', () => {
    const q = queryOf({ kind: 'expense', parent: '咖啡', child: '', keyword: '', from: '2026-12-01', to: T }, CATS)
    expect(q).toMatchObject({ parentId: null, keyword: '咖啡' })
    expect(factsOf(RAW, CATS, q, T).total).toBe(0)
    expect(new URLSearchParams(ledgerLinkOf(q).split('?')[1]).get('q')).toBe('咖啡') // 点进流水也带着词
    expect(queryOf({ kind: 'expense', parent: '日常开支', child: '夜宵', keyword: '', from: '2026-12-01', to: T }, CATS)).toMatchObject({ parentId: 'daily', childId: null, keyword: '夜宵' })
  })
  it('一轮查太多：放不下的那几项说放不下，不截半截', () => {
    const many = Array.from({ length: 300 }, (_, i) => tx('2026-12-10', 'expense', 100 + i, 'lunch', { note: `很长很长很长很长的备注${i}` }))
    const l: Look = { do: 'list', sort: 'amount', limit: 40, ...base }
    expect(runLooks([l, l, l], ctxOf(many)).map((x) => 'err' in x)).toEqual([false, true, true])
  })
})

describe('里外：外页面下不管怎么查都查不到藏起来的', () => {
  const secret = [
    tx('2026-12-11', 'expense', 77777, 'move', { hidden: true, note: '哨兵XYZ' }), tx('2026-12-11', 'income', 88888, 'salary', { hidden: true, note: '哨兵XYZ' }), tx('2026-12-11', 'transfer', 66666, null, { hidden: true, note: '哨兵XYZ', to_account_id: 'boc' }),
    tx('2026-12-11', 'expense', 55555, 'lunch', { hidden: true, note: '哨兵XYZ', prepaid_face: 55555 }), tx('2026-12-11', 'adjust', 44444, null, { note: '哨兵XYZ' }),
  ]
  const fadj = [{ id: 'f1', date: '2026-12-11', account_id: 'wx', cents: 33333, created_at: '2026-12-11T00:00:00Z' }] as never
  const looks: Look[] = [
    ...(['expense', 'income', 'transfer'] as const).flatMap((kind): Look[] => [{ do: 'list', sort: 'amount', limit: 40, ...base, kind }, { do: 'list', sort: 'date', limit: 40, ...base, kind, keyword: '哨兵' }, ...(['', '一级', '二级', '日', '账户', '备注'] as const).map((by): Look => ({ do: 'sum', by, ...base, kind }))]),
    { do: 'oneoff', from: '2026-12-01', to: T }, { do: 'balance', on: '' }, { do: 'balance', on: '2026-12-11' }, { do: 'credit', account: '' }, { do: 'prepaid' }, { do: 'power', from: '2026-12-01', to: T },
  ]
  it('每种查法的结果里都没有那几笔的备注、金额，也没有里外相关的字；和根本没记那几笔时一模一样', () => {
    const without = ctxOf(RAW, 'outer', fadj)
    const withIt = ctxOf([...RAW, ...secret], 'outer', fadj)
    for (const l of looks) {
      const a = JSON.stringify(runLook(l, withIt))
      expect(a).toBe(JSON.stringify(runLook(l, without)))
      expect(a).not.toMatch(/哨兵|777\.77|888\.88|666\.66|555\.55|444\.44/)
      for (const w of OUTER_FORBIDDEN) expect(a).not.toContain(w)
    }
    // 对照：里页面查得到（证明这几种查法本来看得见）
    expect(JSON.stringify(looks.map((l) => runLook(l, ctxOf([...RAW, ...secret]))))).toMatch(/哨兵XYZ/)
  })
  it('可点的选项也过一遍', () => {
    expect(safeOptions(['看看隐藏的', '上个月'], 'outer')).toEqual(['上个月'])
    expect(safeOptions(['看看隐藏的'], 'inner')).toHaveLength(1)
  })
})

describe('算式和核对', () => {
  it('只认四则运算', () => {
    expect(calcExpr('(792.21+115.23)/1557.19*100')).toBe(58.27)
    expect(calcExpr('-3 + 2×（4-1）')).toBe(3)
    for (const x of ['1/0', '2**3', 'alert(1)', '(1+2', '1+', '']) expect(calcExpr(x)).toBeNull()
  })
  it('回答里的钱和百分比要在查到的结果里；说粗一点可以；日期笔数不查', () => {
    const ev = ['{"合计元":792.21,"占":"51%","日期":"2026-12-13"}']
    expect(unverified('12月13日共43笔，792.21元，也就是792元，占51%', ev)).toEqual([])
    expect(unverified('合计占82%，另外 ¥115.23 和 488元', ev)).toEqual(['82%', '¥115.23', '488元'])
    const two = ['{"房租":1800,"结婚":600,"占":"51%","另":"31%"}']
    expect(unverified('房租1800元、结婚600元，合计2400元，差1200元', two)).toEqual([])
    expect(unverified('合计2400元', two)).toEqual(['2400元']) // 没写出是哪两个数加的，不放过
    expect(unverified('日常51%、经常31%，合计82%', two)).toEqual(['82%'])
    expect(unverified('13元', ev)).toEqual(['13元']) // 日期里的数不能当证据
  })
})

describe('一问一答', () => {
  const run = (replies: (object | string)[], msg = '这个月钱都花哪了', turns: Parameters<typeof runTurn>[0]['turns'] = []) => {
    const sent: string[] = []
    const counts: number[] = []
    let i = 0
    const ask = async (_s: string, m: { content: string }[]) => {
      sent.push(JSON.stringify(m))
      counts.push(m.length)
      const r = replies[Math.min(i++, replies.length - 1)]
      return { content: typeof r === 'string' ? r : JSON.stringify(r) }
    }
    return runTurn({ ask, system: '系统', turns, msg, look: ctxOf(RAW), now: () => 0 }).then((r) => ({ ...r, sent, counts }))
  }
  const look = { look: [{ do: 'sum', from: '2026-12-01', to: T, by: '一级' }] }
  it('查一次再答；用户的原话每一轮都在', async () => {
    const r = await run([look, { reply: '日常开支792.21元最多。', actions: [] }])
    expect(r.intent!.reply).toContain('792.21')
    expect(r.sent).toHaveLength(2)
    expect(r.sent.every((s) => s.includes('这个月钱都花哪了'))).toBe(true)
    expect(r.doubts).toEqual([])
  })
  it('把占比说错（没算过的 82%）→ 打回重来；改对了就不标', async () => {
    const r = await run([look, { reply: '日常和经常一共占82%', actions: [] }, { look: [{ do: 'calc', expr: '(792.21+115.23)/1547.19*100' }] }, { reply: '日常和经常一共占58.65%', actions: [] }])
    expect(r.sent[2]).toContain('82%')
    expect(r.intent!.reply).toContain('58.65%')
    expect(r.doubts).toEqual([])
  })
  it('重来还是错 → 把那个数标出来；算式里自己写的数不能当证据', async () => {
    const r = await run([{ look: [{ do: 'calc', expr: '82+0.5' }] }, { reply: '占82%', actions: [] }])
    expect(r.doubts).toEqual(['82%'])
  })
  it('追问时看得见上一句查到的数和说过的话', async () => {
    const a = await run([look, { reply: '日常开支792.21元', actions: [] }])
    const b = await run([{ reply: '792.21元没错', actions: [] }], '81%？？', a.turns)
    expect(b.sent[0]).toContain('App 为这句话查到的')
    expect(b.sent[0]).toContain('81%？？')
    expect(b.doubts).toEqual([])
    expect(historyOf([...a.turns, ...a.turns, ...a.turns]).filter((m) => m.content.includes('App 为这句话查到的'))).toHaveLength(2)
  })
  it('一直要查 → 到顶就停，不会没完没了；条数、大小不超服务端上限', async () => {
    const big = { look: Array.from({ length: 6 }, () => ({ do: 'list', from: '2026-01-01', to: T, limit: 40 })) }
    const old = Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: '问'.repeat(300), data: i % 2 ? undefined : '数'.repeat(12000) }))
    const r = await run([big], '随便', old)
    expect(r.sent.length).toBe(MAX_LOOKS + 1)
    expect(Math.max(...r.counts)).toBeLessThanOrEqual(30)
    for (const s of r.sent) expect(new TextEncoder().encode(s).length).toBeLessThanOrEqual(MAX_BYTES)
    const worst = await run(['', look, look, look, look, { reply: '82%' }, look, { reply: '82%' }], '随便', old)
    expect(Math.max(...worst.counts)).toBeLessThanOrEqual(30)
    expect(worst.intent).not.toBeNull()
  })
  it('回空的、截断的：再要一次；还不行才算没听懂', async () => {
    expect((await run(['', { reply: '好', actions: [] }])).intent!.reply).toBe('好')
    expect((await run(['{"reply":"半截'])).intent).toBeNull()
  })
  it('记账卡片不多跑一趟', async () => {
    const r = await run([{ reply: '两笔共28元。', actions: [{ op: 'new', kind: 'expense', parent: '日常开支', child: '午餐', amount: 25 }] }], '午饭25饮料3')
    expect(r.sent).toHaveLength(1)
    expect(r.doubts).toEqual([])
  })
})

describe('一次性开支：换成建表二分之后，和原来逐笔扫整本的结果一样', () => {
  // 原来那版（2026-12-16 前）照抄，只当标准答案
  const id = (t: Transaction) => t.split?.id ?? t.id
  const old = (txs: readonly Transaction[], from: string, to: string) => {
    const byId = catMapOf(CATS)
    const real = (t: Transaction) => t.type === 'expense' && t.is_offset !== true && t.amount > 0
    const at = (t: Transaction, lo: string, hi: string) => {
      const p = catPathOf(t, byId)!
      const note = normNote(t.note)
      const s = new Set<string>()
      for (const x of txs) {
        if (!real(x) || x.date < lo || x.date > hi) continue
        const q = catPathOf(x, byId)
        if (q && q.parent.id === p.parent.id && (note ? normNote(x.note) === note : (q.child?.id ?? '') === (p.child?.id ?? ''))) s.add(id(x))
      }
      return note ? s.size <= 1 : s.size <= ONEOFF_RARE_MAX
    }
    return txs.filter((t) => {
      if (!real(t) || t.date < from || t.date > to) return false
      const root = catPathOf(t, byId)?.parent.name
      if (!root || (NEVER_ONEOFF as readonly string[]).includes(root)) return false
      return (ALWAYS_ONEOFF as readonly string[]).includes(root) || (t.date >= addDays(to, -89) ? at(t, addDays(to, -89), to) : at(t, addDays(t.date, -89), t.date))
    })
  }
  it('正好第 90 天也算在内；同一单拆成几片只算一次', () => {
    const t0 = '2026-06-01'
    const same = (d: string) => tx(d, 'expense', 100, 'game', { note: '会员' })
    const at = (d: string) => oneoffSpends([same(d), same(t0)], CATS, t0, T).some((t) => t.date === t0)
    expect([at(addDays(t0, -89)), at(addDays(t0, -90))]).toEqual([false, true])
    const o = tx('2026-05-01', 'expense', 900, 'game', { note: '耳机' })
    const bits = [{ ...o, id: 'a@1', date: '2026-05-20', amount: 400, split: o }, { ...o, id: 'a@2', date: t0, amount: 500, split: o }]
    expect(oneoffSpends(bits, CATS, '2026-05-01', T)).toMatchObject([{ amount: 900 }])
  })
  it('60 份乱账、长短两种范围', () => {
    let seed = 7
    const rnd = (k: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k
    for (let b = 0; b < 60; b++) {
      const book = Array.from({ length: 80 }, () => tx(addDays('2025-12-01', rnd(380)), rnd(9) ? 'expense' : 'income', 1 + rnd(9999), ['game', 'fun', 'move', 'lunch'][rnd(4)], { note: rnd(2) ? null : `备注${rnd(8)}`, is_offset: rnd(10) === 0 }))
      // 拆成两片的白条单
      const s = book[0]
      if (s.type === 'expense') book.push({ ...s, id: `${s.id}@x`, date: addDays(s.date, 40), split: s })
      for (const from of ['2025-12-01', '2026-11-01']) {
        const want = new Set(old(book, from, T).map(id))
        expect(new Set(oneoffSpends(book, CATS, from, T).map(id))).toEqual(want)
      }
    }
  })
})
