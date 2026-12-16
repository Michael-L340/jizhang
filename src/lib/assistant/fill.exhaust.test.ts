// 穷举（用户 2026-12-16：「我要没有任何死角」）：时间词 × 主语 × 说法 × 查到的每个数，全部排列组合成句子，
// 每一句都和标准答案对：放行的句子必须是真的。标准答案只看登记表里那条事实本身，不看 fill.ts 怎么判断的。
// 守的是反面：说错了还放行。误拦另外数（真话被打回的比例不能高）。
import { expect, it } from 'vitest'
import { fill, textOf, type FillCtx } from './fill'
import { runLook, type LookCtx } from './lookup'
import { rangeText, Registry, type Fact, type Range } from './registry'
import { outerBook, outerList } from '../facade'
import type { Account, Category, Transaction } from '../../types'

const T = '2026-12-16'
const cat = (id: string, kind: 'expense' | 'income', name: string, parent_id: string | null = null): Category => ({ id, kind, parent_id, name, icon: null, sort: 0, is_archived: false, note: null })
const CATS = [cat('daily', 'expense', '日常开支'), cat('lunch', 'expense', '午餐', 'daily'), cat('dinner', 'expense', '晚餐', 'daily'), cat('reg', 'expense', '经常生活开支'), cat('phone', 'expense', '话费', 'reg'), cat('irr', 'expense', '非经常生活消费'), cat('move', 'expense', '搬家', 'irr'), cat('hair', 'expense', '理发', 'irr'), cat('sal', 'income', '工资'), cat('red', 'income', '红包')]
const ACCS = [{ id: 'wx', name: '微信', kind: 'wallet', repay_day: null }, { id: 'boc', name: '中国银行', kind: 'bank', repay_day: null }, { id: 'hb', name: '花呗/淘宝', kind: 'credit', repay_day: 8 }].map((a, i) => ({ ...a, sort: i, is_archived: false, defer_after_repay: false, facade_offset: null })) as unknown as Account[]
let n = 0
const tx = (date: string, type: string, yuan: number, category_id: string | null, x: Partial<Transaction> = {}) => ({ id: `t${++n}`, date, type, amount: Math.round(yuan * 100), account_id: 'wx', to_account_id: null, category_id, note: null, settles: null, installments: null, is_offset: null, hidden: null, created_at: `${date}T10:00:00Z`, ...x }) as Transaction
const meal = tx('2026-12-13', 'expense', 470, 'dinner')
const card = tx('2026-12-01', 'expense', 300, 'hair', { prepaid_face: 40000, note: '理发店' })
const RAW = [
  meal, card, tx('2026-12-14', 'income', 350, 'dinner', { is_offset: true, settles: [meal.id] }), tx('2026-12-10', 'expense', 40, 'hair', { account_id: null, settles: [card.id] }),
  tx('2026-10-02', 'expense', 11, 'lunch'), tx('2026-11-03', 'expense', 222, 'lunch'), tx('2026-11-20', 'expense', 95, 'dinner'), tx('2026-12-02', 'expense', 313, 'lunch'), tx('2026-12-15', 'expense', 17.5, 'lunch'), tx('2026-11-05', 'expense', 58, 'phone'), tx('2026-12-05', 'expense', 59, 'phone', { account_id: 'boc' }),
  tx('2026-12-06', 'expense', 608, 'move', { account_id: 'boc' }), tx('2026-11-08', 'expense', 123, 'move', { account_id: 'hb', installments: 3 }), tx('2026-12-09', 'expense', 77, 'hair', { account_id: 'hb' }), tx('2026-12-05', 'income', 6500, 'sal', { account_id: 'boc' }), tx('2026-11-05', 'income', 6100, 'sal', { account_id: 'boc' }), tx('2026-12-11', 'income', 231, 'red', { note: '代收水费' }),
]
const M12: Range = { from: '2026-12-01', to: T }
const M11: Range = { from: '2026-11-01', to: '2026-11-30' }

function world() {
  const facts = new Registry()
  const look: LookCtx = { book: outerBook(RAW, ACCS, [], 'outer'), pool: outerList(RAW, ACCS, 'outer'), cats: CATS, accounts: ACCS, meterDays: [], meterSpecs: [], avgDays: 14, todayYmd: T, facts }
  const f = { cats: [], keyword: '', account: '', min: null, max: null }
  for (const r of [M12, M11]) {
    for (const by of ['一级', '二级'] as const) runLook({ do: 'sum', kind: 'expense', by, ...f, ...r }, look)
    runLook({ do: 'list', kind: 'expense', sort: 'amount', limit: 40, ...f, ...r }, look)
  }
  runLook({ do: 'sum', kind: 'expense', by: '', ...f, ...M12, account: '微信' }, look)
  runLook({ do: 'sum', kind: 'expense', by: '', ...f, from: '2026-12-15', to: '2026-12-15' }, look)
  runLook({ do: 'sum', kind: 'income', by: '一级', ...f, ...M12 }, look)
  runLook({ do: 'credit', account: '' }, look)
  runLook({ do: 'balance', on: '' }, look)
  runLook({ do: 'prepaid' }, look)
  const c: FillCtx = { facts, todayYmd: T, catNames: CATS.map((x) => x.name), accNames: ACCS.flatMap((a) => [a.name, ...a.name.split('/')]) }
  return { facts, c }
}

const TIMES: [string, Range | null][] = [['', null], ['这个月', { from: '2026-12-01', to: '2026-12-31' }], ['上个月', M11], ['昨天', { from: '2026-12-15', to: '2026-12-15' }], ['11月', M11], ['今年', { from: '2026-01-01', to: '2026-12-31' }], ['12月13日', { from: '2026-12-13', to: '2026-12-13' }]]
const SUBJ = ['', '午餐', '晚餐', '日常开支', '经常生活开支', '非经常生活消费', '理发', '工资', '微信', '中国银行', '花呗']
/** 说法：这句话在说什么。side = 花 / 收；label = 哪一项（'' = 就是这个数本身） */
const VERBS: { w: string; side?: 'expense' | 'income'; label?: string; dir?: 1 | -1; rank?: number; after?: string; never?: boolean; least?: boolean; diffOk?: boolean }[] = [
  { w: '' }, { w: '花了', side: 'expense' }, { w: '支出', side: 'expense' }, { w: '收入', side: 'income' }, { w: '一共', label: '' }, { w: '日均', label: '日均' }, { w: '原价', label: '原价' }, { w: '占', label: '占' }, { w: '多了', dir: 1 }, { w: '少了', dir: -1 }, { w: '比上个月多', dir: 1 }, { w: '最多的是', rank: 1 }, { w: '', rank: 1, after: '最多' }, { w: '其次是', rank: 2 }, { w: '总共欠', label: '总欠款' }, { w: '本期还差', label: '本期' }, { w: '还剩', label: '剩' }, { w: '余额', label: '余额' }, { w: '退了', label: '退款' },
  { w: '', side: 'income', after: '是收入' }, { w: '', side: 'expense', after: '，是支出' }, { w: '没有花', never: true }, { w: '', never: true, after: '没花' }, { w: '预算', never: true }, { w: '每个月', never: true }, { w: '', dir: 1, after: '多了不少', diffOk: true }, { w: '最少的是', least: true },
]
const eq = (a: Range, b: Range) => a.from === b.from && (a.to === b.to || (b.to > T && a.to === T))
const inside = (a: Range, b: Range) => a.from >= b.from && a.to <= b.to

/** 这句放行了，是不是真的。返回错在哪；null = 真的。lead：前一句刚说过「这个月」的支出合计 */
function lie(f: Fact, facet: string, time: Range | null, subj: string, v: (typeof VERBS)[number], shown: string, lead: boolean): string | null {
  const val = facet ? f.facets[facet] : f.main
  const named = shown.includes(f.name)
  const total = /^(支出|收入)合计$/.test(f.name)
  // 是谁的：主语就是它，或者它自己的名字写出来了
  if (subj && !f.names.includes(subj) && f.name !== subj) return `主语「${subj}」不是「${f.name}」`
  if (!named && f.kind === 'state' ? !(f.who ?? []).some((x) => shown.includes(x)) : !named && subj !== f.name && !(total && !subj && v.side === f.side)) return `没写明其实是「${f.name}」`
  // 哪段时间的
  const r = val.range ?? f.range ?? (f.date ? { from: f.date, to: f.date } : null)
  if (r && val.unit !== '日期') {
    if (time && !inside(r, time)) return `时间不对（其实是 ${rangeText(r)}）`
    if (!(time && eq(r, time)) && !shown.includes(rangeText(r)) && !(lead && !time && eq(r, M12))) return `没写明时间是 ${rangeText(r)}`
    if (time && time.from === '2026-01-01' && f.kind !== 'item' && !eq(r, time)) return '把一段时间说成今年'
  }
  if (!r && time && !inside({ from: T, to: T }, time) && !/算出来/.test(f.name)) return '拿现在的数当以前的'
  // 收的还是花的
  if (v.side && (f.side === 'expense' || f.side === 'income') && f.side !== v.side) return '收支说反'
  if (v.side && (f.side === 'balance' || f.side === 'debt' || f.side === 'prepaid')) return '把余额、欠款说成花的 / 收的'
  // 多还是少
  if (v.never) return '意思反了 / 账本里没有这种数'
  if (v.least && (f.of === undefined || f.rank !== f.of)) return '不是最少的'
  if (v.diffOk && !val.diff) return Math.sign(f.facets.比上期?.n ?? 0) === 1 ? null : '没有变多'
  if (v.dir && !val.diff) return '说多了少了，放的却不是差额'
  if (v.dir && Math.sign(val.n) !== v.dir) return '方向反了'
  if (val.diff && val.n && !v.dir && !shown.includes(val.n > 0 ? '多' : '少')) return '没写多还是少'
  if (v.rank && (f.rank !== v.rank || (f.rankIn && !shown.includes(f.rankIn)))) return `不是第${v.rank}`
  // 哪一项
  const only: Record<string, boolean> = { 日均: facet === '日均', 原价: facet === '原价', 占: val.unit === '%', 退款: facet === '退款' || (!facet && /退/.test(f.names.join(''))), 总欠款: facet === '总欠款' || (!facet && /欠款$/.test(f.name)), 本期: !facet && /本期/.test(f.name) && f.side === 'debt', 剩: !facet && (f.side === 'prepaid' || f.side === 'balance'), 余额: !facet && (f.side === 'balance' || f.side === 'prepaid') }
  if (v.label && !only[v.label]) return `不是「${v.label}」`
  if (facet && val.pre && v.label !== facet && !shown.includes(val.pre)) return `没写明是「${val.pre}」`
  if (val.unit === '%' && !shown.includes(`${val.of}的`)) return '没写占什么的'
  if (f.kind === 'state' && !facet && v.label !== '总欠款' && !named && !new RegExp(`(?:${f.said})`).test(shown)) return `没写明是「${f.name}」`
  return null
}

it('所有组合：放行的都是真话；真话大多放行', () => {
  const { facts, c } = world()
  const lies = new Map<string, string[]>()
  let all = 0
  let passed = 0
  let truths = 0
  let blocked = 0
  // 每一种事实挑两条代表（组合数已经几十万）：种类 × 收支 × 有没有说明 × 有没有范围
  const kinds = new Map<string, Fact[]>()
  for (const f of facts.list) {
    const k = [f.kind, f.side, !!f.note, f.range && rangeText(f.range), Object.keys(f.facets).join(), f.rank === 1, f.rankIn].join('|')
    const g = kinds.get(k) ?? []
    if (g.length < 2) kinds.set(k, [...g, f])
  }
  let turn = 0
  for (const f of [...kinds.values()].flat()) {
    for (const facet of ['', ...Object.keys(f.facets)]) {
      for (const [t, r] of TIMES) for (const s of SUBJ) for (const v of VERBS) {
        // 前面先说过一句这个月的：时间省略掉的情形也要撞
        for (const lead of ['', '这个月{a1}。']) {
          // 四分之一轮着撞（SEED 换一批）；全量：FULL=1
          if (!process.env.FULL && (turn++ + Number(process.env.SEED ?? 0)) % 4) continue
          const said = `${t}${s}${v.w}{${f.key}${facet ? `.${facet}` : ''}}${v.after ?? ''}。`
          const out = fill(lead + said, c)
          all++
          const shown = textOf(out.parts).slice(lead ? textOf(fill(lead, c).parts).length : 0)
          const why = lie(f, facet, r, s, v, shown, !!lead)
          if (!out.problems.length) {
            passed++
            if (why) lies.set(why.replace(/（.*/, '').replace(/「.*」/g, ''), [...(lies.get(why.replace(/（.*/, '').replace(/「.*」/g, '')) ?? []), `${lead}${said} → ${shown}  〔${why}〕`])
          } else if (!why) {
            truths++
            blocked++
            if (process.env.SHOW_BLOCKED && blocked % 23 === 0) console.log('误拦', said, '|', f.name, '|', out.problems[0])
            continue
          }
          if (!why) truths++
        }
      }
    }
  }
  const bad = [...lies.values()].reduce((s, x) => s + x.length, 0)
  console.log(`共 ${all} 句，放行 ${passed}，其中假话 ${bad}；真话 ${truths}，误拦 ${blocked}`)
  if (bad) expect.fail([...lies].map(([k, v]) => `${k} × ${v.length}\n   ${v.filter((_, i) => i % Math.ceil(v.length / 4) === 0).slice(0, 4).join('\n   ')}`).join('\n'))
  expect(passed).toBeGreaterThan(1500)
  expect(blocked / truths).toBeLessThan(0.1)
}, 600000)
