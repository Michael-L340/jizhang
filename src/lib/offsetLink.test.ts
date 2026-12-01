// 「抵消」指定抵哪一笔（用户 2026-12-01：「被抵消的那一天流水就平滑了」）。
// 用户视角：11/20 吃拉面 23，12/1 退回 5、指定抵那碗拉面 → 统计里 11/20 是 18、12/1 不扣；余额曲线照钱到账那天走。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { balances, balanceSeries, groupByDay, monthTotals, netBook, netFlow, offsetLinkOf, rawFlow } from './compute'
import { outerBook } from './facade'
import { delayStats } from './more/delay'
import { offsetCandidates, offsetLinks } from './offsetLink'
import type { SearchNames } from './search'
import type { Account, Transaction } from '../types'

const acc = (id: string, name: string): Account => ({ id, name, kind: 'wallet', sort: 0, is_archived: false, repay_day: null, defer_after_repay: false, facade_offset: 0 }) as Account
const ACCS = [acc('wx', '微信'), acc('zfb', '支付宝')]
const tx = (id: string, date: string, type: Transaction['type'], amount: number, extra: Partial<Transaction> = {}): Transaction => ({
  id,
  date,
  type,
  amount,
  account_id: 'wx',
  to_account_id: null,
  category_id: 'lunch',
  note: null,
  installments: null,
  settles: null,
  hidden: null,
  is_offset: null,
  created_at: `${date}T04:00:00Z`,
  ...extra,
})
const NOODLE = tx('noodle', '2026-11-20', 'expense', 2300, { note: '兰州拉面' })
const DINNER = tx('dinner', '2026-12-01', 'expense', 4000, { category_id: 'dinner' })
// 退款：收入 + 抵消，分类是支出那边的；settles 存抵的那一笔
const REFUND = tx('refund', '2026-12-01', 'income', 500, { is_offset: true, settles: ['noodle'], category_id: 'other' })
const BOOK = [NOODLE, DINNER, REFUND]

describe('统计口径：指定了抵哪一笔就算回那一笔的日子和分类', () => {
  it('11/20 那碗拉面算成 18，12/1 只有当天的晚饭 40；分类跟着拉面', () => {
    // 变异：netBook 不挪日子 → 11 月 2300、12 月 3500，红
    const m = monthTotals(netBook(BOOK))
    expect(m.get('2026-11')).toEqual({ expense: 1800, income: 0 })
    expect(m.get('2026-12')).toEqual({ expense: 4000, income: 0 })
    const moved = netBook(BOOK).find((t) => t.id === 'refund')!
    expect(moved).toMatchObject({ date: '2026-11-20', category_id: 'lunch', type: 'expense', amount: -500, booked: { date: '2026-12-01', category_id: 'other' } })
  })
  it('没指定的照旧算在退款当天；指定的那笔删了、或者类型对不上（指到另一笔收入）也当没指定', () => {
    const plain = { ...REFUND, settles: null }
    expect(monthTotals(netBook([NOODLE, DINNER, plain])).get('2026-12')).toEqual({ expense: 3500, income: 0 })
    expect(monthTotals(netBook([DINNER, REFUND])).get('2026-12')).toEqual({ expense: 3500, income: 0 })
    const salary = tx('salary', '2026-11-10', 'income', 300000, { category_id: 'job' })
    expect(netBook([salary, { ...REFUND, settles: ['salary'] }]).find((t) => t.id === 'refund')!.date).toBe('2026-12-01')
    // 指到另一笔抵消也不算
    const other = tx('r2', '2026-11-25', 'income', 100, { is_offset: true })
    expect(netBook([other, { ...REFUND, settles: ['r2'] }]).find((t) => t.id === 'refund')!.date).toBe('2026-12-01')
  })
  it('垫付（支出 + 抵消）同理，算回那一笔收入的日子', () => {
    const salary = tx('salary', '2026-11-10', 'income', 300000, { category_id: 'job' })
    const advance = tx('adv', '2026-12-01', 'expense', 2000, { is_offset: true, settles: ['salary'], category_id: 'job' })
    const m = monthTotals(netBook([salary, advance]))
    expect(m.get('2026-11')).toEqual({ expense: 0, income: 298000 })
    expect(m.get('2026-12') ?? { expense: 0, income: 0 }).toEqual({ expense: 0, income: 0 })
  })
  it('余额不变；rawFlow 换回来和原始那笔一模一样（白条账单吃的就是它）', () => {
    expect(balances(netBook(BOOK), ACCS)).toEqual(balances(BOOK, ACCS))
    for (const t of netBook(BOOK)) expect(rawFlow(t)).toEqual(BOOK.find((x) => x.id === t.id))
    const moved = netBook(BOOK)[2]
    expect(netFlow(moved)).toBe(moved) // 换过的再换一次不动
  })
  it('余额曲线按钱真正到账那天走：11 月底微信还是 -23，12 月才回来 5', () => {
    // 变异：balanceSeries 按 date 排 → 11 月底是 -18，红
    const { byAccount } = balanceSeries(netBook(BOOK), ACCS, ['2026-11', '2026-12'], 'month')
    expect(byAccount.wx).toEqual([-2300, -5800])
  })
  it('记账延迟看自己那天：12/1 记的退款不会被当成补记了 11 天', () => {
    const s = delayStats(netBook([NOODLE, REFUND]), '2026-11-01', '2026-12-31')
    expect(s.late).toBe(0)
  })
  it('外页面：那一笔藏起来了，退款就当没指定（不往看不见的日子上记）', () => {
    const hiddenNoodle = { ...NOODLE, hidden: true }
    const out = outerBook([hiddenNoodle, DINNER, REFUND], ACCS, [], 'outer')
    expect(out.find((t) => t.id === 'refund')!.date).toBe('2026-12-01')
    expect(outerBook([hiddenNoodle, DINNER, REFUND], ACCS, [], 'inner').find((t) => t.id === 'refund')!.date).toBe('2026-11-20')
  })
})

describe('流水页每天的小计（用户选的「方案1」：算回原来那天）', () => {
  it('退款那一行列在 12/1，小计算在 11/20：11/20 是 18、12/1 是 40', () => {
    // 变异：groupByDay 不看抵的是哪一笔 → 11/20 是 23、12/1 是 35，红
    const g = groupByDay(BOOK)
    const day = (d: string) => g.find((x) => x.date === d)!
    expect(day('2026-12-01').items.map((t) => t.id).sort()).toEqual(['dinner', 'refund'])
    expect(day('2026-12-01').expense).toBe(4000)
    expect(day('2026-11-20').expense).toBe(1800)
  })
  it('那一笔整本账里都找不到（删了）就算在自己那天', () => {
    const g = groupByDay([DINNER, REFUND])
    expect(g.find((x) => x.date === '2026-12-01')!.expense).toBe(3500)
  })
  it('只看一个月：看 12 月时 12/1 不扣这 5 块，看 11 月时 11/26 扣（退款不在 11 月的列表里也要扣），和日历一样', () => {
    // 变异：groupByDay 只从列表本身算小计 → 11/26 是 23，红
    const dec = groupByDay([DINNER, REFUND], { pool: BOOK, book: BOOK })
    expect(dec.find((x) => x.date === '2026-12-01')!.expense).toBe(4000)
    const nov = groupByDay([NOODLE], { pool: BOOK, book: BOOK })
    expect(nov.find((x) => x.date === '2026-11-20')!.expense).toBe(1800)
  })
  it('编辑页：那一笔在这本账里看不见时（外页面下藏着），保存不能把指定关系抹掉', () => {
    const src = readFileSync(new URL('../pages/Entry.tsx', import.meta.url), 'utf8')
    // 变异：存 linked 而不是 linkId → 红
    expect(src).toContain('settles: offset && catSide ? (linkId ? [linkId] : null)')
  })
})

describe('挑哪一笔、标签', () => {
  const NAMES: SearchNames = { category: (id) => ({ lunch: '日常开支 午餐', dinner: '日常开支 晚餐' })[id ?? ''] ?? '', account: (id) => (id === 'wx' ? '微信' : '') }
  const LIST = [
    NOODLE,
    DINNER,
    REFUND,
    tx('mc', '2026-11-25', 'expense', 3250, { note: '麦当劳' }),
    tx('salary', '2026-11-10', 'income', 300000, { category_id: 'job' }),
    tx('r2', '2026-11-26', 'income', 300, { is_offset: true, settles: ['mc'] }),
  ]
  it('退款挑支出：自己是抵消的不算；最近的在上面；按分类收窄；搜备注、金额都行', () => {
    expect(offsetCandidates(LIST, 'expense', { catIds: null, query: '', names: NAMES }).map((t) => t.id)).toEqual(['dinner', 'mc', 'noodle'])
    expect(offsetCandidates(LIST, 'expense', { catIds: new Set(['lunch']), query: '', names: NAMES }).map((t) => t.id)).toEqual(['mc', 'noodle'])
    expect(offsetCandidates(LIST, 'expense', { catIds: new Set(['lunch']), query: '拉面', names: NAMES }).map((t) => t.id)).toEqual(['noodle'])
    expect(offsetCandidates(LIST, 'expense', { catIds: null, query: '32.5', names: NAMES }).map((t) => t.id)).toEqual(['mc'])
    expect(offsetCandidates(LIST, 'income', { catIds: null, query: '', names: NAMES }).map((t) => t.id)).toEqual(['salary'])
  })
  it('已退：几次退款加起来；只认对得上的', () => {
    const links = offsetLinks([...LIST, tx('r3', '2026-11-27', 'income', 200, { is_offset: true, settles: ['mc'] }), tx('bad', '2026-11-27', 'income', 999, { is_offset: true, settles: ['salary'] })])
    expect(links.takenOf.get('mc')).toBe(500)
    expect(links.takenOf.get('noodle')).toBe(500)
    expect(links.takenOf.has('salary')).toBe(false)
    expect(links.originOf.get('refund')?.id).toBe('noodle')
  })
  it('settles 只在抵消的收支上当「抵哪一笔」读；转账上的还是白条结清', () => {
    expect(offsetLinkOf(REFUND)).toBe('noodle')
    expect(offsetLinkOf({ ...REFUND, is_offset: null })).toBeNull()
    expect(offsetLinkOf(tx('rp', '2026-12-01', 'transfer', 100, { settles: ['x'] }))).toBeNull()
  })
})
