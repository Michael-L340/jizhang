import { describe, expect, it } from 'vitest'
import { Registry } from './registry'
import { factsOf, ledgerLinkOf, queryOf } from './facts'
import { OUTER_FORBIDDEN, safeOptions } from './guard'
import { runLook, runLooks, type Look, type LookCtx } from './lookup'
import { normNote, oneoffSpends, NEVER_ONEOFF, ALWAYS_ONEOFF, ONEOFF_RARE_MAX } from './oneoff'
import { catMapOf, catPathOf } from './book'
import { historyOf, MAX_BYTES, MAX_LOOKS, runTurn } from './run'
import { intentSystem } from './prompt'
import { outerBook, outerList } from '../facade'
import { addDays } from '../date'
import { dayMap, monthStat } from '../powerDays'
import { sourceRows } from './source'
import { fill } from './fill'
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
  return { book: outerBook(raw, ACCS, fadj, mode), pool: outerList(raw, ACCS, mode), cats: CATS, accounts: ACCS, meterDays: [], meterSpecs: [], avgDays: 14, todayYmd: T, facts: new Registry() }
}
const base = { kind: 'expense' as const, from: '2026-12-01', to: T, cats: [], keyword: '', account: '', min: null, max: null }
const sumOf = (p: Partial<Extract<Look, { do: 'sum' }>>, c = ctxOf(RAW)) => runLook({ do: 'sum', by: '', ...base, ...p }, c) as Record<string, never>
const listOf = (p: Partial<Extract<Look, { do: 'list' }>>, c = ctxOf(RAW)) => runLook({ do: 'list', sort: 'amount', limit: 15, ...base, ...p }, c) as { 明细: Record<string, unknown>[]; 共几条: number; err?: string }

describe('查账：合计、拆分、明细', () => {
  it('日常 + 经常一起查：907.44，占比由 App 算好（不是 82%）；各类占比、比上期带着名字', () => {
    expect(sumOf({ cats: ['日常开支', '经常生活开支'] }).合计).toMatchObject({ 名: '日常开支和经常生活开支', 元: 907.44, 占: '59%' })
    expect(sumOf({ by: '一级' })).toMatchObject({ 合计: { 元: 1547.19, 比上期: '多1447.19' }, 按一级拆: [{ ref: 'a2', 名: '日常开支', 元: 792.21, 占: '51%', 比上期: '多692.21' }, { 名: '非经常生活消费', 元: 490.46 }, { 名: '娱乐消费' }, { 名: '经常生活开支', 元: 115.23 }] })
  })
  it('笔数不算退款；和原价差在哪，一笔笔写出来', () => {
    expect(sumOf({})).toMatchObject({ 合计: { 笔数: 7 }, 原价合计元: 1982.79, 和原价差在: [{ 名: '退款', 元: 435.6, 方向: '从原价里减', 分别是: [{ 日期: '2026-12-14', 元: 435.6, 说明: '抵的是12/13 晚餐488元' }] }] })
  })
  it('两边混着加（231+488=526，用户遇到过）：支出扣掉的 526 写明是 488 和 38 两笔，收入那边代收的 231 不混进来', () => {
    const meal = tx('2026-12-13', 'expense', 48800, 'dinner')
    const fee = tx('2026-12-13', 'income', 23100, 'salary', { note: '代收水费' })
    const c = ctxOf([meal, fee, tx('2026-12-14', 'income', 48800, 'dinner', { is_offset: true, settles: [meal.id] }), tx('2026-12-10', 'income', 3800, 'move', { is_offset: true, note: '运费退回' }), tx('2026-12-13', 'expense', 23100, 'salary', { is_offset: true, settles: [fee.id], note: '交水费' }), tx('2026-12-02', 'expense', 10000, 'lunch')])
    const out = sumOf({}, c)
    expect(out).toMatchObject({ 合计: { 元: 62 }, 和原价差在: [{ 名: '退款', 元: 526, 分别是: [{ 元: 488 }, { 元: 38, 名: '运费退回' }] }] })
    expect(JSON.stringify(out)).not.toContain('231')
    expect(sumOf({ kind: 'income' }, c)).toMatchObject({ 合计: { 元: 0 }, 和原价差在: [{ 名: '替别人垫付', 元: 231, 分别是: [{ 说明: '抵的是12/13 代收水费231元' }] }] })
  })
  it('抵扣、摊销同一套：扣储值写明原价和从哪笔里扣，充值写明只剩没扣的', () => {
    const card = tx('2026-12-01', 'expense', 30000, 'iOther', { note: '理发店', prepaid_face: 40000 })
    const c = ctxOf([card, tx('2026-12-10', 'expense', 4000, 'iOther', { account_id: null, settles: [card.id] })])
    expect(sumOf({}, c)).toMatchObject({ 合计: { 元: 300 }, 原价合计元: 340, 和原价差在: [{ 名: '充值摊到以后的', 元: 30, 分别是: [{ 说明: '充值实付300元，这里只剩还没扣掉的部分' }] }, { 名: '扣储值和原价的差', 元: 10, 分别是: [{ 说明: '原价40元，从「理发店」里扣，按比例计' }] }] })
    expect(listOf({}, c).明细).toMatchObject([{ 元: 270 }, { 元: 30, 原价: 40 }])
  })
  it('明细按实付排：488 退了 435.6 只剩 52.4，不再是最大的一笔', () => {
    const r = listOf({})
    expect(r.明细[0]).toMatchObject({ 元: 679.91 })
    expect(r.明细.find((x) => x.元 === 52.4)).toMatchObject({ 原价: 488, 退款: 435.6, 说明: '原价488元，退了435.6元' })
    const paid = r.明细.map((x) => Number(x.元))
    expect(paid).toEqual([...paid].sort((a, b) => b - a))
    expect(r.共几条).toBe(7)
    expect(JSON.stringify(r)).not.toContain('id-') // 真实 id 不出手机
  })
  it('分类名对不上 = 报错，不放宽成查全部；重名要写全；归档的也查得到', () => {
    expect(sumOf({ cats: ['咖啡'] })).toHaveProperty('err')
    expect(sumOf({ cats: ['其他'] }).err).toContain('非经常生活消费·其他')
    expect(sumOf({ cats: ['非经常生活消费·其他'] }).合计).toMatchObject({ 元: 292.46 })
    expect(sumOf({ cats: ['奶茶'] }).合计).toMatchObject({ 元: 0 })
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
    for (const p of [{ keyword: '聚餐' }, { min: 400 }, { account: '中国银行' }]) expect(sumOf(p, c).合计).toMatchObject({ 元: 80, 笔数: 1 })
    expect(listOf({ keyword: '聚餐' }, c).明细).toMatchObject([{ 元: 80, 原价: 460 }])
    expect(factsOf(c.book, CATS, { kind: 'expense', from: '2026-12-01', to: T, parentId: null, childId: null, keyword: '聚餐' }, T)).toMatchObject({ total: 8000, count: 1 })
  })
  it('按还款日拆开的白条单并成一条，写明哪天下单、整单多少', () => {
    const o = tx('2026-11-11', 'expense', 90000, 'move', { account_id: 'hb', installments: 3, note: '耳机' })
    const raw = [o, tx('2026-12-08', 'transfer', 30000, null, { account_id: 'boc', to_account_id: 'hb' })]
    const c = { ...ctxOf(raw), book: outerBook(raw, ACCS, [], 'inner', { credits: ACCS.filter((a) => a.kind === 'credit') }) }
    expect(listOf({ from: '2026-11-01' }, c).明细).toMatchObject([{ 元: 900, 说明: '11/11下单，整单900元，按还款日分开计' }])
    expect(listOf({}, c).明细).toMatchObject([{ 日期: '2026-12-08', 元: 300, 原价: 900 }])
    // 钱够不够：App 直接算好
    expect(runLook({ do: 'credit', account: '' }, c)).toMatchObject({ 本期合计: { 元: 300 }, 账户里有: { 元: -300 }, 够不够: { 名: '还本期不够，缺', 元: 600 } })
  })
  it('月底预计：日常按天推，一次性的不推，上个月有这个月没有的房租加上', () => {
    const cats = [...CATS, cat('rent', 'expense', '房租', 'reg')]
    const raw = [tx('2026-11-02', 'expense', 180000, 'rent'), tx('2026-11-03', 'expense', 5000, 'phone'), tx('2026-12-03', 'expense', 5000, 'phone'), tx('2026-12-05', 'expense', 100000, 'move'), tx('2026-12-06', 'expense', 16000, 'lunch')]
    expect(runLook({ do: 'forecast' }, { ...ctxOf(raw), cats })).toMatchObject({ 预计: { 元: 3160, 说明: '已花1,210元 + 日常开支还会花150元 + 还没付的房租1,800元' }, 由这几块组成: [{ 元: 1210 }, { 说明: '日常开支日均10元 × 剩下15天' }, { 名: '房租', 元: 1800 }] })
  })
  it('和上期比：差得多的排前面，直接给出是哪几笔', () => {
    expect(runLook({ do: 'compare', from: '2026-12-01', to: T }, ctxOf(RAW))).toMatchObject({ 合计: { 比上期: '多1447.19' }, 按差得多少排: [{ 名: '日常开支', 比上期: '多692.21', 这段最大的几笔: [{ 元: 679.91 }, {}, {}], 上期最大的几笔: [{ 元: 100 }] }, {}, {}, {}] })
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

describe('2026-12-16 和 Codex 一起查出来的', () => {
  const cards = { credits: ACCS.filter((a) => a.kind === 'credit') }
  it('整月比整月：11月比的是10月整个月，31号那天不漏；还没开始记账的那段不给「比上期」；日均从开始记账那天算', () => {
    const c = ctxOf([tx('2026-10-31', 'expense', 7700, 'lunch'), tx('2026-11-10', 'expense', 10000, 'lunch')])
    expect(sumOf({ from: '2026-11-01', to: '2026-11-30' }, c).合计).toMatchObject({ 上期: 77, 比上期: '多23' })
    const late = ctxOf([tx('2026-12-07', 'expense', 10000, 'lunch')])
    expect(sumOf({}, late).合计).toMatchObject({ 元: 100, 日均: 10 })
    expect(sumOf({}, late).合计).not.toHaveProperty('比上期')
    expect(runLook({ do: 'compare', from: '2026-12-01', to: T }, late)).toHaveProperty('err')
  })
  it('白条按还款日拆在两天：写一段日子，不全算到一天头上', () => {
    const o = tx('2026-10-11', 'expense', 90000, 'move', { account_id: 'hb', installments: 3 })
    const raw = [o, tx('2026-11-08', 'transfer', 30000, null, { account_id: 'boc', to_account_id: 'hb' }), tx('2026-12-08', 'transfer', 30000, null, { account_id: 'boc', to_account_id: 'hb' })]
    const c = { ...ctxOf(raw), book: outerBook(raw, ACCS, [], 'inner', cards) }
    expect(listOf({ from: '2026-11-01' }, c).明细).toMatchObject([{ 日期: '11/8–12/8', 元: 600 }])
  })
  it('一次性开支：只扣算在这段里的退款', () => {
    const o = tx('2026-11-11', 'expense', 90000, 'move', { account_id: 'hb' })
    const raw = [o, tx('2026-11-20', 'income', 20000, 'move', { account_id: 'hb', is_offset: true, settles: [o.id] }), tx('2026-12-08', 'transfer', 70000, null, { account_id: 'boc', to_account_id: 'hb' })]
    const c = { ...ctxOf(raw), book: outerBook(raw, ACCS, [], 'inner', cards) }
    const list = listOf({}, c).明细.reduce((x, r) => x + Number(r.元), 0)
    expect(runLook({ do: 'oneoff', from: '2026-12-01', to: T }, c)).toMatchObject({ 合计: { 元: list } })
  })
  it('月底预计：房租改了备注不再当没付；日常退款比花的多时不往后推成负数；按还款日算时加上这个月要还的旧单', () => {
    const cats = [...CATS, cat('rent', 'expense', '房租', 'reg')]
    const rent = (d: string, note: string) => tx(d, 'expense', 180000, 'rent', { note })
    const c = { ...ctxOf([rent('2026-10-02', '房租'), rent('2026-11-02', '房租'), rent('2026-12-02', '12月的')]), cats }
    expect(runLook({ do: 'forecast' }, c)).toMatchObject({ 预计: { 元: 1800 } })
    const back = ctxOf([tx('2026-12-05', 'expense', 1000, 'lunch'), tx('2026-12-06', 'income', 5000, 'lunch', { is_offset: true }), tx('2026-12-07', 'expense', 9000, 'move')])
    expect(runLook({ do: 'forecast' }, back)).toMatchObject({ 由这几块组成: [{ 元: 50 }, { 元: 0 }] })
    // 只有分期的旧单按还款日算进这个月（用户 2026-12-29）：分三期的 600 这个月到期 200；一次还清的留在下单那个月，不加
    const old = tx('2026-11-20', 'expense', 60000, 'move', { account_id: 'jd', installments: 3 })
    const accounts = [...ACCS, acc('jd', '京东白条', 'credit', { repay_day: 17 })]
    const on = { ...ctxOf([old]), accounts, byRepay: true }
    expect(runLook({ do: 'forecast' }, on)).toMatchObject({ 预计: { 元: 200 }, 由这几块组成: [{}, {}, { 名: '京东白条这个月要还的旧单', 元: 200 }] })
    expect(runLook({ do: 'forecast' }, { ...on, facts: new Registry(), byRepay: false })).toMatchObject({ 预计: { 元: 0 } })
    const once = { ...ctxOf([{ ...old, installments: null }]), accounts, byRepay: true }
    expect(runLook({ do: 'forecast' }, once)).toMatchObject({ 预计: { 元: 0 } })
  })
  it('白条逾期：只算过了还款日还没还的', () => {
    const c = ctxOf([tx('2026-11-20', 'expense', 5000, 'move', { account_id: 'hb' }), tx('2026-12-10', 'expense', 3000, 'move', { account_id: 'hb' })])
    const r = runLook({ do: 'credit', account: '花呗' }, c) as { 白条: Record<string, unknown>[] }
    expect(r.白条[0]).toMatchObject({ 元: 80, 逾期: 50 })
  })
  it('用电：一段时间的电费和用电页那个月的数一样，不按天各舍入一次', () => {
    const meterDays = Array.from({ length: 16 }, (_, i) => ({ id: `m${i}`, meter: 1, day: addDays('2026-12-01', i), centi_kwh: 1237 + i * 211, note: null })) as unknown as LookCtx['meterDays']
    const c = { ...ctxOf([]), meterDays, meterSpecs: [{ no: 1, name: 'A室', pricing: { kind: 'sz' } }] as unknown as LookCtx['meterSpecs'] }
    const want = monthStat(dayMap(meterDays, 1), { kind: 'sz' } as never, T, 14)
    const r = runLook({ do: 'power', from: '2026-12-01', to: T }, c) as { 电表: Record<string, unknown>[] }
    expect(want.cost).toBeGreaterThan(0)
    expect(r.电表[0]).toMatchObject({ 电费: want.cost! / 100 })
  })
  it('计算：负号留着；笔数除、用户的数除不当比例；光秃秃的数字不许加减；同一笔不加两遍', () => {
    const c = ctxOf(RAW)
    sumOf({ by: '一级' }, c)
    const u = c.facts.add({ kind: 'calc', name: '', names: [], side: 'user', main: { n: -50, unit: '', text: '-50', json: '-50' } })
    const calc = (expr: string) => runLook({ do: 'calc', expr } as Look, c) as { 元?: number; 值?: unknown; err?: string }
    const text = (expr: string) => (calc(expr).err ? 'err' : c.facts.list[c.facts.list.length - 1].main.text)
    expect(text(`a1+${u.key}`)).toBe('1,497.19元')
    expect(text('a1.笔数/2')).toBe('3.5笔')
    expect(text('a2/a1')).toBe('51%')
    for (const bad of ['a1+500', 'a1+a1', 'a1+a2', 'a2+a2.上期+a2', 'a1.占+a2.占', `${c.facts.add({ kind: 'calc', name: '算出来', side: 'expense', main: { n: 1, unit: '元', text: '', json: 1 }, uses: c.facts.get('a1')!.items.map((x) => `${x.id}|${x.day}`) }).key}+a1`]) expect([bad, calc(bad).err === undefined]).toEqual([bad, false])
  })
  it('按账户拆和单查这个账户是同一个数：退款退到别的账户，也跟着原来那笔', () => {
    const o = tx('2026-12-05', 'expense', 10000, 'move')
    const c = ctxOf([o, tx('2026-12-06', 'income', 2000, 'move', { is_offset: true, settles: [o.id], account_id: 'boc' })])
    expect(sumOf({ by: '账户' }, c)).toMatchObject({ 按账户拆: [{ 名: '微信', 元: 80 }] })
    expect(sumOf({ account: '微信' }, c).合计).toMatchObject({ 元: 80 })
  })
  it('查账卡和正文的日均是同一个数；以前某天的总资产带着日子', () => {
    const c = ctxOf([tx('2026-12-07', 'expense', 10000, 'lunch')])
    const avg = factsOf(c.book, CATS, { kind: 'expense', from: '2026-12-01', to: T, parentId: null, childId: null, keyword: '' }, T)
    expect(avg).toMatchObject({ days: 10 })
    runLook({ do: 'balance', on: '2026-11-30' }, c)
    expect(c.facts.list.filter((f) => /总资产|白条欠款/.test(f.name)).map((f) => f.date)).toEqual(['2026-11-30', '2026-11-30'])
  })
  it('一级里面谁最多：日常开支里午餐最多，哪怕全部里不是第一', () => {
    const c = ctxOf([tx('2026-12-02', 'expense', 900, 'move'), tx('2026-12-03', 'expense', 500, 'lunch'), tx('2026-12-04', 'expense', 100, 'dinner')])
    sumOf({ by: '二级' }, c)
    const ctx = { facts: c.facts, todayYmd: T, catNames: CATS.map((x) => x.name), accNames: [] }
    const key = (n: string) => c.facts.list.find((f) => f.name === n)!.key
    expect(fill(`日常开支里午餐{${key('午餐')}}最多。`, ctx).problems).toEqual([])
    for (const s of [`午餐{${key('午餐')}}最多。`, `日常开支里晚餐{${key('晚餐')}}最多。`]) expect([s, fill(s, ctx).problems.length]).toEqual([s, 1])
  })
  it('和上期比：谁花得最多在全部里排，不是在变化最大的8类里排', () => {
    const cats = [...CATS, ...Array.from({ length: 9 }, (_, i) => cat(`z${i}`, 'expense', `类${i}`))]
    const raw = [tx('2026-11-02', 'expense', 99900, 'z8'), tx('2026-12-02', 'expense', 100000, 'z8'), ...Array.from({ length: 8 }, (_, i) => tx('2026-12-03', 'expense', 10000, `z${i}`))]
    const c = { ...ctxOf(raw), cats }
    runLook({ do: 'compare', from: '2026-12-01', to: T }, c)
    expect(c.facts.list.filter((f) => /^类/.test(f.name) && f.kind === 'group').map((f) => f.rank)).toEqual(Array(8).fill(2))
  })
  it('够不够：点了名的账户按它自己算', () => {
    const c = ctxOf([tx('2026-12-01', 'income', 10000, 'salary', { account_id: 'boc' }), tx('2026-12-01', 'expense', 10000, 'lunch'), tx('2026-12-09', 'expense', 5000, 'move', { account_id: 'hb' })])
    expect(runLook({ do: 'credit', account: '' }, c)).toMatchObject({ 够不够: { 名: '还本期不够，缺', 元: 50 }, 只用一个账户还: [{ 名: '只用中国银行还本期，还剩', 元: 50 }] })
    const ctx = { facts: c.facts, todayYmd: T, catNames: [], accNames: ['微信', '中国银行'] }
    expect([fill('中国银行够还。', ctx).problems.length, fill('中国银行不够还。', ctx).problems.length, fill('钱够还。', ctx).problems.length]).toEqual([0, 1, 1])
  })
  it('只列了前几笔：不知道谁最少', () => {
    const c = ctxOf(RAW)
    listOf({ limit: 2 }, c)
    expect(c.facts.list.map((f) => [f.rank, f.of])).toEqual([[1, undefined], [2, undefined]])
  })
  it('点一个数看来源：列出来的加起来正好是它；后来删掉的单独一行', () => {
    const c = ctxOf(RAW)
    sumOf({ by: '一级' }, c)
    for (const f of c.facts.list) {
      const { rows, gone } = sourceRows(f, c.pool as Transaction[], ACCS)
      expect([f.name, rows.reduce((x, r) => x + r.cents, 0) + gone]).toEqual([f.name, f.main.n])
      const cut = sourceRows(f, (c.pool as Transaction[]).filter((t) => t.id !== dinner.id), ACCS)
      expect(cut.rows.reduce((x, r) => x + r.cents, 0) + cut.gone).toBe(f.main.n)
    }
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
    { do: 'compare', from: '2026-12-01', to: T }, { do: 'forecast' }, { do: 'oneoff', from: '2026-12-01', to: T }, { do: 'balance', on: '' }, { do: 'balance', on: '2026-12-11' }, { do: 'credit', account: '' }, { do: 'prepaid' }, { do: 'power', from: '2026-12-01', to: T },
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
    expect(JSON.stringify(withIt.facts.list)).not.toMatch(/哨兵|77777|88888|66666|55555|44444/)
    // 对照：里页面查得到（证明这几种查法本来看得见）
    expect(JSON.stringify(looks.map((l) => runLook(l, ctxOf([...RAW, ...secret]))))).toMatch(/哨兵XYZ/)
  })
  it('可点的选项也过一遍', () => {
    expect(safeOptions(['看看隐藏的', '上个月'], 'outer')).toEqual(['上个月'])
    expect(safeOptions(['看看隐藏的'], 'inner')).toHaveLength(1)
  })
})

describe('一问一答', () => {
  const run = (replies: (object | string)[], msg = '这个月钱都花哪了', turns: Parameters<typeof runTurn>[0]['turns'] = [], look = ctxOf(RAW)) => {
    const sent: string[] = []
    const counts: number[] = []
    let i = 0
    const ask = async (_s: string, m: { content: string }[]) => {
      sent.push(JSON.stringify(m))
      counts.push(m.length)
      const r = replies[Math.min(i++, replies.length - 1)]
      return { content: typeof r === 'string' ? r : JSON.stringify(r) }
    }
    return runTurn({ ask, system: '系统', turns, msg, look, now: () => 0 }).then((r) => ({ ...r, sent, counts }))
  }
  const look = { look: [{ do: 'sum', from: '2026-12-01', to: T, by: '一级' }] }
  it('查一次再答：数、名字、占比都是 App 填的；用户的原话每一轮都在', async () => {
    const r = await run([look, { reply: '{a2}最多，{a2.占}。', actions: [] }])
    expect(r.text).toBe('12/1–12/16日常开支792.21元最多，占支出的51%。')
    expect(r.sent).toHaveLength(2)
    expect(r.sent.every((s) => s.includes('这个月钱都花哪了'))).toBe(true)
  })
  it('写错了 → 打回重来；改对了就用对的', async () => {
    const r = await run([look, { reply: '日常和经常一共占82%', actions: [] }, { look: [{ do: 'sum', from: '2026-12-01', to: T, cats: ['日常开支', '经常生活开支'] }] }, { reply: '这两类{a8.占}。', actions: [] }])
    expect(r.sent[2]).toContain('82%')
    expect(r.text).toContain('占支出的59%')
  })
  it('重来还是错 → 那一句整句不要，别的句子照留；一句都不剩就把查到的列出来，绝不显示那个数', async () => {
    const a = await run([look, { reply: '日常开支占82%。{a2}最多。', actions: [] }])
    expect(a.text).toBe('12/1–12/16日常开支792.21元最多。')
    const b = await run([look, { reply: '占82%', actions: [] }])
    expect(b.text).toContain('查到的：')
    expect(b.text).toContain('支出合计1,547.19元')
    expect(b.text).not.toContain('82%')
  })
  it('追问时看得见上一句查到的、和填好后用户看到的话', async () => {
    const c = ctxOf(RAW)
    const a = await run([look, { reply: '{a2}', actions: [] }], '钱花哪了', [], c)
    const b = await run([{ look: [{ do: 'calc', expr: 'u1/a1' }] }, { reply: '{a2.占}', actions: [] }], '81%？？', a.turns, { ...c, facts: a.facts })
    expect(b.sent[0]).toContain('App 为这句话查到的')
    expect(b.sent[0]).toContain('用户看到的】12/1–12/16日常开支792.21元')
    expect(b.sent[0]).toContain('u1=81%')
    expect(b.text).toContain('51%')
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
    expect(worst.text).not.toContain('82%')
  })
  it('回空的、截断的：再要一次；还不行才算没听懂', async () => {
    expect((await run(['', { reply: '好', actions: [] }])).text).toBe('好')
    expect((await run(['{"reply":"半截'])).intent).toBeNull()
  })
  it('记账卡片不多跑一趟：用户刚说的数可以写，自己编的数那句不要', async () => {
    const card = [{ op: 'new', kind: 'expense', parent: '日常开支', child: '午餐', amount: 25 }]
    const r = await run([{ reply: '午餐25元。一共28元。', actions: card }], '午饭25')
    expect([r.sent.length, r.text]).toEqual([1, '午餐25元。'])
  })
  it('账本变过：以前查的数作废，不能再引用；没变就还能用', async () => {
    const c = ctxOf(RAW)
    const a = await run([look, { reply: '{a2}', actions: [] }], '钱花哪了', [], c)
    expect((await run([{ reply: '{a2}', actions: [] }], '再说一遍', a.turns, { ...c, facts: a.facts })).text).toContain('792.21元')
    const more = [...RAW, tx('2026-12-15', 'expense', 100, 'lunch')]
    const b = await run([{ reply: '{a2}', actions: [] }], '再说一遍', a.turns, { ...ctxOf(more), facts: a.facts })
    expect(b.text).not.toContain('792.21')
    expect(b.sent[0]).toContain('都作废了')
    expect(b.sent[0]).not.toContain('App 为这句话查到的')
    // 再下一问也不能把旧的又发出去
    const d = await run([{ reply: '好', actions: [] }], '再问', [...a.turns, ...b.turns], { ...ctxOf(more), facts: b.facts })
    expect(d.sent[0]).not.toContain('App 为这句话查到的')
    expect(d.sent[0]).toContain('都作废了')
  })
  it('中途取消、出错：不再发请求，登记的也不留', async () => {
    const c = ctxOf(RAW)
    let asked = 0
    const ask = async () => ({ content: JSON.stringify(asked++ ? { reply: '{a1}', actions: [] } : look) })
    const r = await runTurn({ ask, system: '', turns: [], msg: '花了500？', look: c, stopped: () => asked > 1 })
    expect([r.intent, asked, c.facts.list.length]).toEqual([null, 2, 0])
    await expect(runTurn({ ask: async () => { throw new Error('断了') }, system: '', turns: [], msg: '花了500？', look: c })).rejects.toThrow()
    expect(c.facts.list.length).toBe(0)
  })
  it('上一问取消得晚：碰不到下一问已经用上的登记表', async () => {
    const c = ctxOf(RAW)
    let fail: (e: Error) => void = () => undefined
    const slow = runTurn({ ask: () => new Promise((_, no) => (fail = no)), system: '', turns: [], msg: '花了500？', look: c })
    const b = await run([look, { reply: '{a2}', actions: [] }], '钱花哪了', [], c)
    fail(new Error('取消'))
    await expect(slow).rejects.toThrow()
    expect(b.facts.get('a2')?.name).toBe('日常开支')
  })
  it('攒了几百张待确认的卡片：只带最近的，请求不会超限', () => {
    const drafts = Array.from({ length: 300 }, (_, i) => ({ key: `d${i}`, status: 'pending', kind: 'expense', offset: false, parentId: null, childId: null, amount: 100, accountId: null, toAccountId: null, installments: null, date: T, note: '二十个字的备注二十个字的备注二十个字' })) as never
    const s = intentSystem({ cats: CATS, accounts: ACCS, drafts, meters: [], meterSpecs: [], prepaid: { expense: [], income: [], nameOf: () => '' }, inner: false, todayYmd: T } as never)
    expect(s.length).toBeLessThan(20000)
    expect(s).toContain('d299')
  })
  it('两次都没写对、又只查了明细：把查到的几笔列出来', async () => {
    const r = await run([{ look: [{ do: 'list', from: '2026-12-01', to: T, limit: 1 }] }, { reply: '午餐花了八十七元。', actions: [] }], '最大一笔')
    expect(r.text).toBe('查到的：\n12/2 午餐679.91元')
  })
  it('解释功能：说明里的例子可以写，账本里的数不行', async () => {
    expect((await run([{ reply: '充500送100的，到账填600。', actions: [] }], '摊销是什么')).text).toBe('充500送100的，到账填600。')
    for (const reply of ['你这个月花了1560元。', '午餐20元。', '午餐花了 500 元。', '午餐花了五毛。']) expect((await run([{ reply, actions: [] }], '摊销是什么')).text).toBe('未能核对，请换个问法。')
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
