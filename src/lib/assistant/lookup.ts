// 助手的「查账」：AI 点单，App 在手机上查，只把这一次查到的交给它（用户 2026-12-16 同意把查到的明细和备注发出去；
// 整本账永远不发）。纯函数、只读。
// 只吃当前模式那本账：book = 首页那本 otxs，pool = outerList（白条账单、摊销要原始流水），外页面的东西天然不含藏起来的。
// 查不到、对不上的一律回 err 让 AI 换个查法，**绝不悄悄放宽范围**（以前分类名对不上就变成查全部，数字全错）。
import { catLabel, catMapOf, catPathOf, findAccount } from './book'
import { calcExpr } from './calc'
import { followOrigin, originOf, prevRange, refundsByOrigin } from './facts'
import { normNote, oneoffSpends } from './oneoff'
import { balances, bookedDate, creditBill, isCredit, netFlow } from '../compute'
import { addDays, daysBetween, monthOf } from '../date'
import { yuanNumber } from '../money'
import { dayCost, dayMap, monthStat, type MeterSpec } from '../powerDays'
import { prepaidCards, uniqueCards } from '../prepaid'
import type { Account, Category, MeterDay, Transaction } from '../../types'

export const SUM_BY = ['', '一级', '二级', '月', '周', '日', '账户', '备注'] as const
export type SumBy = (typeof SUM_BY)[number]

export interface LookFilter {
  kind: 'expense' | 'income' | 'transfer'
  from: string
  to: string
  /** 「一级」「二级」或「一级·二级」，几个之间是「或」；空 = 不限 */
  cats: string[]
  keyword: string
  account: string
  /** 元 */
  min: number | null
  max: number | null
}

export type Look =
  | ({ do: 'sum'; by: SumBy } & LookFilter)
  | ({ do: 'list'; sort: 'amount' | 'date'; limit: number } & LookFilter)
  | { do: 'oneoff'; from: string; to: string }
  | { do: 'balance'; on: string }
  | { do: 'credit'; account: string }
  | { do: 'prepaid' }
  | { do: 'power'; from: string; to: string }
  | { do: 'calc'; expr: string }

export interface LookCtx {
  book: readonly Transaction[]
  pool: readonly Transaction[]
  cats: readonly Category[]
  accounts: readonly Account[]
  meterDays: readonly MeterDay[]
  meterSpecs: readonly MeterSpec[]
  avgDays: number
  todayYmd: string
  /** 这一笔的代号（r1、r2…）：发给 AI 的是代号，不是真实 id */
  refOf: (id: string) => string
}

export const LIST_MAX = 40
const GROUP_MAX = 31
/** 一轮查询结果最多多少字：超了的那几项让 AI 缩小范围再查 */
export const ROUND_CHARS = 6000

const y = yuanNumber
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : '—')

type CatTest = (t: Transaction) => boolean

/** 分类名 → 判断函数。历史里用过、后来归档的也认；重名的要求写全 */
function catTest(names: readonly string[], kind: 'expense' | 'income', cats: readonly Category[], byId: ReadonlyMap<string, Category>): CatTest | string {
  if (!names.length) return () => true
  const pool = cats.filter((c) => c.kind === kind)
  const ids = new Set<string>()
  for (const raw of names) {
    const [a, b] = raw.split(/[·/>]/).map((s) => s.trim())
    const hit = b
      ? pool.filter((c) => c.name === b && c.parent_id && byId.get(c.parent_id)?.name === a)
      : pool.filter((c) => c.name === a && !c.parent_id)
    const found = hit.length || b ? hit : pool.filter((c) => c.name === a && c.parent_id)
    if (!found.length) return `没有叫「${raw}」的${kind === 'income' ? '收入' : '支出'}分类，换分类表里的名字，或者用 keyword 查`
    if (!b && found.length > 1 && found[0].parent_id) return `「${raw}」有好几个：${found.map((c) => `${byId.get(c.parent_id!)?.name}·${c.name}`).join('、')}，写全再查`
    for (const c of found) ids.add(c.id)
  }
  return (t) => {
    const p = catPathOf(t, byId)
    return !!p && (ids.has(p.parent.id) || (!!p.child && ids.has(p.child.id)))
  }
}

interface Picked {
  rows: Transaction[]
  /** 同一段时间、同一类型的全部（算「占全部」用） */
  all: number
  prev: { from: string; to: string; total: number }
}

function pick(f: LookFilter, c: LookCtx, byId: ReadonlyMap<string, Category>): Picked | string {
  const ct = f.kind === 'transfer' ? () => true : catTest(f.cats, f.kind, c.cats, byId)
  if (typeof ct === 'string') return ct
  const acc = f.account ? findAccount(c.accounts, f.account) : null
  if (f.account && !acc) return `没有叫「${f.account}」的账户`
  const kw = normNote(f.keyword).toLowerCase()
  const lo = f.min === null ? null : Math.round(f.min * 100)
  const hi = f.max === null ? null : Math.round(f.max * 100)
  const origin = followOrigin(c.book)
  const test = (row: Transaction): boolean => {
    const t = origin(row)
    if (acc && t.account_id !== acc.id && t.to_account_id !== acc.id) return false
    const abs = Math.abs(t.split ? t.split.amount : t.amount)
    if ((lo !== null && abs < lo) || (hi !== null && abs > hi)) return false
    if (!ct(t)) return false
    if (!kw) return true
    const p = f.kind === 'transfer' ? null : catPathOf(t, byId)
    return [normNote(t.note), p?.parent.name ?? '', p?.child?.name ?? ''].some((s) => s.toLowerCase().includes(kw))
  }
  const pr = prevRange(f.from, f.to)
  const rows: Transaction[] = []
  let all = 0
  let prev = 0
  for (const raw of c.book) {
    const now = raw.date >= f.from && raw.date <= f.to
    const before = raw.date >= pr.from && raw.date <= pr.to
    if (!now && !before) continue
    const t = netFlow(raw)
    if (t.type !== f.kind) continue
    if (now) all += t.amount
    if (!test(t)) continue
    if (now) rows.push(t)
    if (before) prev += t.amount
  }
  return { rows, all, prev: { ...pr, total: prev } }
}

const monday = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7))

function sum(l: Extract<Look, { do: 'sum' }>, c: LookCtx, byId: ReadonlyMap<string, Category>): object {
  const p = pick(l, c, byId)
  if (typeof p === 'string') return { err: p }
  const total = p.rows.reduce((s, t) => s + t.amount, 0)
  const end = l.to < c.todayYmd ? l.to : c.todayYmd
  const days = Math.max(1, daysBetween(l.from, end) + 1)
  const name = (t: Transaction): string => {
    if (l.by === '月') return monthOf(t.date)
    if (l.by === '周') return `${monday(t.date)} 那周`
    if (l.by === '日') return t.date
    if (l.by === '账户') return c.accounts.find((a) => a.id === t.account_id)?.name ?? '未指定账户'
    if (l.by === '备注') return normNote(t.note) || '（没写备注）'
    const path = catPathOf(t, byId)
    return l.by === '一级' ? (path?.parent.name ?? '未分类') : catLabel(path)
  }
  const spent = new Set<string>()
  let refunds = 0
  let back = 0
  const groups = new Map<string, { total: number; ids: Set<string> }>()
  for (const t of p.rows) {
    // 笔数只数真的花（收）的那几笔：退款不算一笔；按还款日拆开的几片算一笔
    const real = t.amount > 0
    if (real) spent.add(originOf(t))
    else if (t.amount < 0) {
      refunds++
      back -= t.amount
    }
    if (!l.by) continue
    const k = name(t)
    const g = groups.get(k) ?? { total: 0, ids: new Set<string>() }
    g.total += t.amount
    if (real) g.ids.add(originOf(t))
    groups.set(k, g)
  }
  const timed = l.by === '月' || l.by === '周' || l.by === '日'
  const list = [...groups].sort((a, b) => (timed ? (a[0] < b[0] ? -1 : 1) : b[1].total - a[1].total))
  const shown = timed ? list.slice(-GROUP_MAX) : list.slice(0, GROUP_MAX)
  const rest = list.length - shown.length
  const filtered = l.cats.length > 0 || !!l.keyword || !!l.account || l.min !== null || l.max !== null
  const word = l.kind === 'income' ? '收入' : l.kind === 'transfer' ? '转账' : '支出'
  return {
    范围: `${l.from} 到 ${l.to}`,
    合计元: y(total),
    笔数: spent.size,
    ...(refunds ? { 已扣掉退款: { 笔数: refunds, 合计元: y(back) } } : {}),
    天数: days,
    日均元: y(Math.round(total / days)),
    ...(filtered ? { [`占同期全部${word}`]: pct(total, p.all), [`同期全部${word}元`]: y(p.all) } : {}),
    上一段同样长: { 范围: `${p.prev.from} 到 ${p.prev.to}`, 合计元: y(p.prev.total), 差元: y(total - p.prev.total) },
    ...(l.by ? { [`按${l.by}拆`]: shown.map(([k, g]) => ({ 名: k, 元: y(g.total), 笔数: g.ids.size, ...(timed ? {} : { 占这次合计: pct(g.total, total) }) })) } : {}),
    ...(rest ? { 没列的组数: rest } : {}),
  }
}

/** 同一单的几片并起来；指定了抵哪一笔的退款并到那一笔上，给出实付 */
function list(l: Extract<Look, { do: 'list' }>, c: LookCtx, byId: ReadonlyMap<string, Category>): object {
  const p = pick(l, c, byId)
  if (typeof p === 'string') return { err: p }
  const refunds = refundsByOrigin(c.book)
  const merged = new Map<string, { t: Transaction; amount: number; days: Set<string> }>()
  const here = new Set(p.rows.filter((t) => t.amount > 0).map(originOf))
  for (const t of p.rows) {
    if (t.amount === 0) continue
    const to = t.amount < 0 ? t.settles?.[0] : undefined
    if (to && here.has(to)) continue // 已经并到那一笔的「退款」里了
    const k = originOf(t)
    const m = merged.get(k)
    if (m) {
      m.amount += t.amount
      m.days.add(t.date)
    } else merged.set(k, { t, amount: t.amount, days: new Set([t.date]) })
  }
  const items = [...merged].map(([id, m]) => {
    const back = m.amount > 0 ? (refunds.get(id) ?? 0) : 0
    return { ...m, back, net: m.amount - back }
  })
  items.sort((a, b) => (l.sort === 'amount' ? b.net - a.net : 0) || (a.t.date < b.t.date ? 1 : a.t.date > b.t.date ? -1 : a.t.created_at < b.t.created_at ? 1 : -1))
  const acc = (id: string | null) => c.accounts.find((a) => a.id === id)?.name ?? ''
  return {
    范围: `${l.from} 到 ${l.to}`,
    共几条: items.length,
    ...(items.length > l.limit ? { 只列了: l.limit } : {}),
    明细: items.slice(0, l.limit).map(({ t, amount, back, net, days }) => ({
      ref: c.refOf(t.id),
      日期: t.date,
      ...(t.split ? { 下单日: bookedDate(t), 整单元: y(t.split.amount), 按还款日计入: [...days].sort() } : {}),
      ...(t.prepaid_face != null ? { 摊销充值: '这里只剩还没扣掉的部分' } : {}),
      ...(t.type === 'transfer' ? { 转账: `${acc(t.account_id)}→${acc(t.to_account_id)}` } : { 分类: catLabel(catPathOf(t, byId)) || '未分类', 账户: acc(t.account_id) }),
      ...(normNote(t.note) ? { 备注: normNote(t.note).slice(0, 30) } : {}),
      元: y(amount),
      ...(amount < 0 ? { 这是退款: true } : {}),
      ...(back ? { 退款元: y(back), 实付元: y(net) } : {}),
    })),
  }
}

function credit(name: string, c: LookCtx, byId: ReadonlyMap<string, Category>): object {
  const one = name ? findAccount(c.accounts, name) : null
  if (name && (!one || !isCredit(one))) return { err: `没有叫「${name}」的白条` }
  const accs = one ? [one] : c.accounts.filter((a) => isCredit(a) && !a.is_archived)
  const bal = balances(c.pool as Transaction[], c.accounts as Account[])
  return {
    白条: accs.map((a) => {
      const b = creditBill(c.pool as Transaction[], a, c.todayYmd)
      const row = (r: (typeof b.rows)[number]) => ({ 东西: normNote(r.tx.note).slice(0, 20) || catLabel(catPathOf(r.tx, byId)), 下单: r.tx.date, 到期: r.due.date, 期: `${r.due.seq}/${r.due.of}`, 元: y(r.due.amount), 还欠元: y(r.due.amount - r.paid) })
      const open = b.rows.filter((r) => r.due.amount > r.paid)
      const later = b.upcoming.filter((r) => r.due.amount > r.paid)
      return {
        名: a.name, 总欠款元: y(Math.max(0, -(bal[a.id] ?? 0))), 本期还款日: b.dueDate ?? '没有固定还款日', 本期该还元: y(b.total), 本期已还元: y(b.paid), 本期还差元: y(b.left), 其中逾期元: y(b.overdueTotal),
        本期没还的: open.slice(0, 12).map(row), 往后还有: { 期数: later.length, 合计元: y(later.reduce((s, r) => s + r.due.amount - r.paid, 0)), 最近几期: later.slice(0, 6).map(row) },
      }
    }),
  }
}

function power(l: Extract<Look, { do: 'power' }>, c: LookCtx): object {
  return {
    电表: c.meterSpecs.map((m) => {
      const map = dayMap(c.meterDays, m.no)
      const s = monthStat(map, m.pricing, c.todayYmd, c.avgDays)
      const days = [...map].filter(([d]) => d >= l.from && d <= l.to).sort((a, b) => (a[0] < b[0] ? -1 : 1))
      let cost: number | null = 0
      for (const [d] of days) {
        const v = dayCost(map, m.pricing, d)
        cost = v === null || cost === null ? null : cost + v
      }
      return {
        名: m.name, 范围: `${l.from} 到 ${l.to}`, 用电度: y(days.reduce((a, [, v]) => a + v, 0)), 记了几天: days.length, 电费元: cost === null ? '没填电价' : y(Math.round(cost)),
        每天度: Object.fromEntries(days.slice(-GROUP_MAX).map(([d, v]) => [d, y(v)])),
        本月: { 已用度: y(s.used), 预计度: s.projected === null ? null : y(Math.round(s.projected)), 预计电费元: s.projCost === null ? null : y(Math.round(s.projCost)) },
      }
    }),
  }
}

export function runLook(l: Look, c: LookCtx): object {
  const byId = catMapOf(c.cats)
  switch (l.do) {
    case 'sum':
      return sum(l, c, byId)
    case 'list':
      return list(l, c, byId)
    case 'oneoff': {
      const items = oneoffSpends(c.book, c.cats, l.from, l.to)
      return { 范围: `${l.from} 到 ${l.to}`, 笔数: items.length, 合计元: y(items.reduce((s, t) => s + t.amount, 0)), 明细: items.slice(0, 20).map((t) => ({ ref: c.refOf(t.id), 日期: t.date, 分类: catLabel(catPathOf(t, byId)), 备注: normNote(t.note).slice(0, 30), 元: y(t.amount) })) }
    }
    case 'balance': {
      const upTo = l.on && l.on < c.todayYmd ? c.book.filter((t) => bookedDate(t) <= l.on) : c.book
      const bal = balances(upTo as Transaction[], c.accounts as Account[])
      const live = c.accounts.filter((a) => !a.is_archived)
      const assets = live.filter((a) => !isCredit(a))
      const debts = live.filter(isCredit)
      return {
        日期: l.on && l.on < c.todayYmd ? l.on : c.todayYmd,
        账户: assets.map((a) => ({ 名: a.name, 元: y(bal[a.id] ?? 0) })), 总资产元: y(assets.reduce((s, a) => s + (bal[a.id] ?? 0), 0)),
        白条余额: debts.map((a) => ({ 名: a.name, 元: y(bal[a.id] ?? 0) })), 白条欠款元: y(debts.reduce((s, a) => s + Math.max(0, -(bal[a.id] ?? 0)), 0)),
      }
    }
    case 'credit':
      return credit(l.account, c, byId)
    case 'prepaid':
      return { 摊销: uniqueCards(prepaidCards(c.pool)).map((k) => ({ 名: k.parts.map((p) => normNote(p.r.note) || catLabel(catPathOf(p.r, byId))).join('、'), 充值日: k.r.date, 实付元: y(k.paid), 到账元: y(k.face), 余额元: y(k.left), ...(k.closed ? { 不再摊销: true } : {}) })) }
    case 'power':
      return power(l, c)
    case 'calc': {
      const v = calcExpr(l.expr)
      return v === null ? { err: `算式「${l.expr}」算不了，只能用数字和 + - * / ( )` } : { 算式: l.expr, 得: v }
    }
  }
}

/** 一轮里的几项一起查。整轮超过 ROUND_CHARS 的，后面那几项不给数，让 AI 分开查 */
export function runLooks(ls: readonly Look[], c: LookCtx): object[] {
  let used = 0
  return ls.map((l) => {
    const r = runLook(l, c)
    const n = JSON.stringify(r).length
    if (used + n > ROUND_CHARS && used > 0) return { err: '这一轮查得太多，放不下，下一轮单独查这一项' }
    used += n
    return r
  })
}

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
/** 等的时候显示「正在查…」 */
export function lookLabel(l: Look): string {
  if (l.do === 'calc') return '计算'
  if (l.do === 'balance') return '账户余额'
  if (l.do === 'credit') return l.account || '白条账单'
  if (l.do === 'prepaid') return '摊销'
  const range = `${md(l.from)}–${md(l.to)}`
  if (l.do === 'power') return `${range} 用电`
  if (l.do === 'oneoff') return `${range} 一次性开支`
  const what = l.cats.length ? l.cats.slice(0, 2).join('、') : l.keyword || (l.kind === 'income' ? '收入' : l.kind === 'transfer' ? '转账' : '支出')
  return `${range} ${what}${l.do === 'list' ? '明细' : ''}`
}
