// 助手的「查账」：AI 点单，App 在手机上查，只把这一次查到的交给它（用户 2026-12-16 同意把查到的明细和备注发出去；
// 整本账永远不发）。只读。
// 只吃当前模式那本账：book = 首页那本 otxs，pool = outerList（原始记录），外页面的东西天然不含藏起来的。
// 查不到、对不上的一律回 err 让 AI 换个查法，**绝不悄悄放宽范围**（以前分类名对不上就变成查全部，数字全错）。
// 每个数都登记进 facts（registry.ts），AI 拿到的每一行带着代号，回答里只能放代号、不能自己写数字（fill.ts）。
// 合计和原价不一样的地方（退款、垫付、摊销、扣储值、白条按还款日、还款差额）统一由 bridge.ts 拆开，一项不漏。
import { catLabel, catMapOf, catPathOf, findAccount } from './book'
import { bridgeOf, originOf, piecesOf, type Piece } from './bridge'
import { calcFact } from './calc'
import { followOrigin, prevRange } from './facts'
import { ENOUGH, SHORT } from './fill'
import { NEVER_ONEOFF, normNote, oneoffSpends } from './oneoff'
import { countV, dateV, degV, diffV, md, pctV, rangeText, Registry, rowOf, yuanText, yuanV, type Fact, type Item, type Range, type Val } from './registry'
import { balances, bookedDate, creditBill, isCredit, offsetLinkOf } from '../compute'
import { splitsOnRepay } from '../byRepay'
import { addDays, daysBetween, monthOf, monthRange as monthEnds, shiftMonth } from '../date'
import { rangeDays } from '../range'
import { dayMap, monthStat, type MeterSpec } from '../powerDays'
import { costBetween } from '../powerTier'
import { prepaidCards, prepaidIdOf, uniqueCards } from '../prepaid'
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
  /** 元，比的是记的那笔原价 */
  min: number | null
  max: number | null
}

export type Look =
  | ({ do: 'sum'; by: SumBy } & LookFilter)
  | ({ do: 'list'; sort: 'amount' | 'date'; limit: number } & LookFilter)
  | { do: 'compare'; from: string; to: string }
  | { do: 'forecast' }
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
  facts: Registry
  /** 「白条支出按还款日算」开着：以前下的分期单这个月还，也算这个月的支出（月底预计要加上） */
  byRepay?: boolean
}

export const LIST_MAX = 40
const GROUP_MAX = 31
/** 每一种差额最多一笔笔写出几条，其余并成一行（合计照样对得上） */
const PIECE_MAX = 10
/** 一轮查询结果最多多少字：超了的那几项让 AI 缩小范围再查 */
export const ROUND_CHARS = 7000

const WORD = { expense: '支出', income: '收入', transfer: '转账' } as const
type Kind = LookFilter['kind']
type ById = ReadonlyMap<string, Category>

interface Idx {
  rawById: Map<string, Transaction>
  splitIds: Set<string>
}
const cache = new WeakMap<readonly Transaction[], { pool: readonly Transaction[]; idx: Idx }>()
function idxOf(c: LookCtx): Idx {
  const hit = cache.get(c.book)
  if (hit?.pool === c.pool) return hit.idx
  const idx = { rawById: new Map(c.pool.map((t) => [t.id, t])), splitIds: new Set(c.book.flatMap((t) => (t.split ? [t.split.id] : []))) }
  cache.set(c.book, { pool: c.pool, idx })
  return idx
}

/** 分类名 → 判断函数。历史里用过、后来归档的也认；重名的要求写全 */
function catTest(names: readonly string[], kind: 'expense' | 'income', cats: readonly Category[], byId: ById): ((t: Transaction) => boolean) | string {
  if (!names.length) return () => true
  const pool = cats.filter((c) => c.kind === kind)
  const ids = new Set<string>()
  for (const raw of names) {
    const [a, b] = raw.split(/[·/>]/).map((s) => s.trim())
    const hit = b ? pool.filter((c) => c.name === b && c.parent_id && byId.get(c.parent_id)?.name === a) : pool.filter((c) => c.name === a && !c.parent_id)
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
  prevRows: Transaction[]
  pieces: Piece[]
  /** 同一段时间、同一类型的全部（算「占全部」用） */
  all: number
  prev: Range
}

function pick(f: LookFilter, c: LookCtx, byId: ById): Picked | string {
  const ct = f.kind === 'transfer' ? () => true : catTest(f.cats, f.kind, c.cats, byId)
  if (typeof ct === 'string') return ct
  const acc = f.account ? findAccount(c.accounts, f.account) : null
  if (f.account && !acc) return `没有叫「${f.account}」的账户`
  const { rawById, splitIds } = idxOf(c)
  const kw = normNote(f.keyword).toLowerCase()
  const lo = f.min === null ? null : Math.round(f.min * 100)
  const hi = f.max === null ? null : Math.round(f.max * 100)
  /** 按备注、账户、金额挑时看的是用户记的那一笔；退款、垫付看它抵的那一笔 */
  const seen = (t: Transaction): Transaction => {
    const raw = rawById.get(originOf(t)) ?? t
    const to = offsetLinkOf(raw)
    const o = to ? rawById.get(to) : undefined
    return o && o.is_offset !== true && o.type !== raw.type ? o : raw
  }
  const free = !acc && lo === null && hi === null && !kw
  const test = (t: Transaction): boolean => {
    if (!ct(t)) return false
    if (free) return true
    const o = seen(t)
    if (acc && o.account_id !== acc.id && o.to_account_id !== acc.id) return false
    const abs = Math.abs(o.amount)
    if ((lo !== null && abs < lo) || (hi !== null && abs > hi)) return false
    if (!kw) return true
    const p = f.kind === 'transfer' ? null : catPathOf(t, byId)
    return [normNote(o.note), p?.parent.name ?? '', p?.child?.name ?? ''].some((s) => s.toLowerCase().includes(kw))
  }
  const prev = prevRange(f.from, f.to)
  const rows: Transaction[] = []
  const prevRows: Transaction[] = []
  let all = 0
  for (const t of c.book) {
    if (t.type !== f.kind) continue
    const now = t.date >= f.from && t.date <= f.to
    if (!now && !(t.date >= prev.from && t.date <= prev.to)) continue
    if (now) all += t.amount
    if (test(t)) (now ? rows : prevRows).push(t)
  }
  const raws = c.pool.filter((t) => t.type === f.kind && t.is_offset !== true && t.date >= f.from && t.date <= f.to && test(t))
  return { rows, prevRows, pieces: piecesOf(rows, raws, rawById, splitIds), all, prev }
}

const monthRange = (ym: string): Range => {
  const { start, end } = monthEnds(ym)
  return { from: start, to: end }
}
const monday = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7))
const total = (rows: readonly Transaction[]) => rows.reduce((s, t) => s + t.amount, 0)
const itemsOf = (rows: readonly Transaction[]): Item[] => rows.map((t) => ({ id: originOf(t), day: t.date, cents: t.amount }))
/** 笔数只数真的花（收）的那几笔：退款不算一笔；按还款日拆开的几片算一笔 */
const countOf = (rows: readonly Transaction[]) => new Set(rows.flatMap((t) => (t.amount > 0 ? [originOf(t)] : []))).size
const labelOf = (t: Transaction, byId: ById): string => {
  const p = catPathOf(t, byId)
  return normNote(t.note).slice(0, 20) || p?.child?.name || p?.parent.name || (t.type === 'transfer' ? '转账' : '未分类')
}
const compact = (o: Record<string, Val | null>): Record<string, Val> => Object.fromEntries(Object.entries(o).filter((e): e is [string, Val] => e[1] !== null))
/** 从大到小排好的：记下名次。并列的同一名（「最大的」说哪个都对） */
function ranked(fs: Fact[], within?: string, cut = false): void {
  fs.forEach((f, i) => {
    f.rank = i && fs[i - 1].main.n === f.main.n ? fs[i - 1].rank : i + 1
    f.of = cut ? undefined : fs.length
    f.rankIn = within
  })
}
/** 「比上期」变化的名次：变化最大、多得最多、少得最多 */
function rankedDiff(fs: Fact[]): void {
  const n = (f: Fact) => f.facets.比上期?.n ?? 0
  const put = (k: 'gapRank' | 'upRank' | 'downRank', list: Fact[]) => list.forEach((f, i) => (f[k] = i && Math.abs(n(list[i - 1])) === Math.abs(n(f)) ? list[i - 1][k] : i + 1))
  put('gapRank', fs.filter((f) => n(f) !== 0).sort((a, b) => Math.abs(n(b)) - Math.abs(n(a))))
  put('upRank', fs.filter((f) => n(f) > 0).sort((a, b) => n(b) - n(a)))
  put('downRank', fs.filter((f) => n(f) < 0).sort((a, b) => n(a) - n(b)))
}

/** 一笔（一片）和原价不一样：用大白话说清楚 */
function whyText(p: Piece, byId: ById): string {
  const link = p.link ? `${md(p.link.date)} ${labelOf(p.link, byId)}${yuanText(p.link.amount)}` : ''
  switch (p.why) {
    case '退款':
      return link ? `抵的是${link}` : '没指定抵哪一笔，算在退款当天'
    case '垫付':
      return link ? `抵的是${link}` : '没指定抵哪一笔'
    case '扣储值':
      return `原价${yuanText(p.raw.amount)}，从「${p.link ? labelOf(p.link, byId) : '储值'}」里扣，按比例计`
    case '摊销充值':
      return `充值实付${yuanText(p.raw.amount)}，这里只剩还没扣掉的部分`
    case '白条按还款日算':
      return `${md(p.raw.date)}下单，整单${yuanText(p.raw.amount)}，按还款日分开计`
    case '还款差额':
      return p.counted < 0 ? '还白条时少付的，从支出里扣' : '还白条时多付的利息、手续费'
    default:
      return ''
  }
}

/** 原价 → 计入，每一种差额、每一笔都登记、都列出来 */
function bridgeRows(pieces: readonly Piece[], kind: Kind, range: Range, c: LookCtx, byId: ById): Record<string, unknown> {
  const b = bridgeOf(pieces)
  if (!b.parts.length) return {}
  return {
    原价合计元: yuanV(b.list).json,
    和原价差在: b.parts.map((part) => {
      const f = c.facts.add({
        kind: 'group', name: WHY_NAME[part.why], names: [WHY_NAME[part.why], part.why], side: kind, range, main: yuanV(Math.abs(part.cents), undefined),
        items: part.pieces.map((p) => ({ id: p.id, day: `${p.days[0] ?? p.raw.date}${GAP_DAY}`, cents: Math.abs(part.cents) === part.cents ? p.counted - p.list : p.list - p.counted })),
        facets: { 笔数: countV(part.pieces.length) },
      })
      const shown = part.pieces.slice(0, PIECE_MAX)
      const rest = part.pieces.slice(PIECE_MAX)
      const got: Fact[] = []
      const row = rowOf(f, {
        方向: part.cents < 0 ? '从原价里减' : '在原价上加',
        分别是: shown.map((p) => {
          const gap = p.counted - p.list
          // 白条按还款日：写计在哪天（下单那天写在说明里）
          const days = p.days.length ? p.days : [p.raw.date]
          const on = p.raw.is_offset === true || p.raw.type === 'adjust' ? { date: bookedDate(p.raw) } : days[0] === days[days.length - 1] ? { date: days[0] } : { range: { from: days[0], to: days[days.length - 1] } }
          const what = labelOf(p.raw, byId)
          const one = c.facts.add({ kind: 'item', name: what, names: namesOf(p.raw, c, byId, [...(p.link ? [labelOf(p.link, byId)] : []), part.why]), side: kind, ...on, main: yuanV(Math.abs(gap)), items: [{ id: p.id, day: `${p.days[0] ?? p.raw.date}${GAP_DAY}`, cents: Math.abs(gap) }], note: whyText(p, byId) })
          got.push(one)
          return rowOf(one, { 日期: on.date ?? rangeText(on.range!) })
        }),
        ...(rest.length ? { 没列的: { 笔数: rest.length, 元: yuanV(Math.abs(rest.reduce((s, p) => s + p.counted - p.list, 0))).json } } : {}),
      })
      ranked([...got].sort((a, b) => b.main.n - a.main.n), WHY_NAME[part.why], rest.length > 0)
      return row
    }),
  }
}
/** 差额的明细和合计的明细是同一笔的两个数：日子后面做个记号，算式查重时不当成同一笔 */
export const GAP_DAY = '差额'
const WHY_NAME = { 退款: '退款', 垫付: '替别人垫付', 摊销充值: '充值摊到以后的', 扣储值: '扣储值和原价的差', 白条按还款日算: '白条按还款日算的差', 还款差额: '还款差额', 其他: '其他调整' } as const

/** 「花呗/淘宝」说「花呗」也算 */
const partsOf = (name: string | undefined): string[] => (name ? [name, ...name.split('/').map((x) => x.trim()).filter(Boolean)] : [])

function namesOf(t: Transaction, c: LookCtx, byId: ById, more: string[] = []): string[] {
  const p = catPathOf(t, byId)
  return [labelOf(t, byId), p?.child?.name, p?.parent.name, ...[t.account_id, t.to_account_id].flatMap((id) => partsOf(c.accounts.find((a) => a.id === id)?.name)), ...more].filter((x): x is string => !!x)
}

/** 查的是什么：「支出」「日常开支和经常生活开支」「微信的支出」 */
function scopeName(f: LookFilter): { name: string; names: string[] } {
  const cats = f.cats.map((x) => x.split(/[·/>]/).pop()!.trim())
  const w = WORD[f.kind]
  const base = cats.length ? cats.join('和') : f.keyword ? `「${f.keyword}」${w}` : `${w}合计`
  const amt = f.min !== null && f.max !== null ? `${f.min}–${f.max}元的` : f.min !== null ? `${f.min}元以上的` : f.max !== null ? `${f.max}元以下的` : ''
  return { name: `${f.account ? `${f.account}的` : ''}${amt}${base}${cats.length && f.keyword ? `「${f.keyword}」` : ''}`, names: [...cats, ...f.cats.flatMap((x) => x.split(/[·/>]/).map((s) => s.trim())), f.keyword, ...partsOf(f.account)].filter(Boolean) }
}

function sum(l: Extract<Look, { do: 'sum' }>, c: LookCtx, byId: ById): object {
  const p = pick(l, c, byId)
  if (typeof p === 'string') return { err: p }
  const range = { from: l.from, to: l.to }
  const all = total(p.rows)
  const before = total(p.prevRows)
  const end = l.to < c.todayYmd ? l.to : c.todayYmd
  // 刚开始记账时，没记账的日子不摊薄日均（和统计页 rangeDays 同一条）
  const first = firstDay(c)
  const days = rangeDays(l.from, end, first)
  /** 上一段根本还没开始记账：没什么可比的，不给「比上期」 */
  const hasPrev = p.prev.to >= first
  const scope = scopeName(l)
  const filtered = l.cats.length > 0 || !!l.keyword || !!l.account || l.min !== null || l.max !== null
  const w = WORD[l.kind]
  const head = c.facts.add({
    kind: 'group', ...scope, side: l.kind, range, main: yuanV(all), items: itemsOf(p.rows),
    facets: compact({ 笔数: countV(countOf(p.rows)), 天数: countV(days, '天'), 日均: yuanV(all / days, '日均'), 占: filtered ? pctV(all, p.all, w) : null, 上期: hasPrev ? yuanV(before, '', { range: p.prev }) : null, 比上期: hasPrev ? diffV(all - before) : null }),
    vs: p.prev,
  })
  const origin = followOrigin(c.book)
  const name = (t: Transaction): string => {
    if (l.by === '月') return monthOf(t.date)
    if (l.by === '周') return monday(t.date)
    if (l.by === '日') return t.date
    if (l.by === '账户') return c.accounts.find((a) => a.id === origin(t).account_id)?.name ?? '未指定账户'
    if (l.by === '备注') return normNote(t.note) || '没写备注'
    const path = catPathOf(t, byId)
    return l.by === '一级' ? (path?.parent.name ?? '未分类') : catLabel(path)
  }
  const timed = l.by === '月' || l.by === '周' || l.by === '日'
  const groupBy = (rows: readonly Transaction[]) => {
    const m = new Map<string, Transaction[]>()
    for (const t of rows) {
      const k = name(t)
      const g = m.get(k)
      if (g) g.push(t)
      else m.set(k, [t])
    }
    return m
  }
  const groups = l.by ? groupBy(p.rows) : new Map<string, Transaction[]>()
  const olds = l.by && !timed ? groupBy(p.prevRows) : new Map<string, Transaction[]>()
  const sorted = [...groups].map(([k, rows]) => ({ k, rows, n: total(rows) })).sort((a, b) => (timed ? (a.k < b.k ? -1 : 1) : b.n - a.n))
  const shown = timed ? sorted.slice(-GROUP_MAX) : sorted.slice(0, GROUP_MAX)
  const facts = shown.map(({ k, rows, n }) => {
    const old = total(olds.get(k) ?? [])
    const path = k.split('·')
    const r: Range = l.by === '月' ? clip(monthRange(k), range) : l.by === '周' ? clip({ from: k, to: addDays(k, 6) }, range) : l.by === '日' ? { from: k, to: k } : range
    return c.facts.add({
      kind: 'group', name: timed ? scope.name : `${l.account ? `${l.account}的` : ''}${path[path.length - 1]}${l.keyword ? `「${l.keyword}」` : ''}`, names: timed ? scope.names : [...path, ...path.flatMap(partsOf), ...l.keyword ? [l.keyword] : [], ...partsOf(l.account)], path: [...path.slice(0, -1), ...(timed ? [] : l.cats.length === 1 && !l.cats[0].includes('·') ? [l.cats[0]] : [])], vs: timed ? undefined : p.prev, side: l.kind, range: r, main: yuanV(n), items: itemsOf(rows),
      facets: compact({ 笔数: countV(countOf(rows)), 占: timed ? null : pctV(n, all, filtered ? scope.name : w), ...(timed || !hasPrev ? {} : { 上期: yuanV(old, '', { range: p.prev }), 比上期: diffV(n - old) }) }),
    })
  })
  ranked([...facts].sort((a, b) => b.main.n - a.main.n), filtered ? scope.name : undefined, sorted.length > GROUP_MAX)
  if (!timed) rankedDiff(facts)
  // 按二级拆：同一个一级里谁最多（没列全的不算）
  if (l.by === '二级' && sorted.length <= GROUP_MAX) {
    const roots = new Map<string, Fact[]>()
    shown.forEach((g, i) => roots.set(g.k.split('·')[0], [...(roots.get(g.k.split('·')[0]) ?? []), facts[i]]))
    for (const [k, fs] of roots) [...fs].sort((a, b) => b.main.n - a.main.n).forEach((f, i, all) => (f.sub = { in: k, rank: i && all[i - 1].main.n === f.main.n ? all[i - 1].sub!.rank : i + 1, of: fs.length }))
  }
  const rest = sorted.slice(timed ? 0 : GROUP_MAX, timed ? Math.max(0, sorted.length - GROUP_MAX) : undefined)
  return {
    范围: `${l.from} 到 ${l.to}`,
    合计: rowOf(head),
    上期范围: hasPrev ? `${p.prev.from} 到 ${p.prev.to}${p.prev.from < first ? `（${first} 才开始记账，上期不完整）` : ''}` : '那时还没开始记账，没法比',
    ...(l.by ? { [`按${l.by}拆`]: facts.map((f, i) => rowOf(f, timed ? { 名: shown[i].k } : l.by === '二级' ? { 名: shown[i].k } : {})) } : {}),
    ...(rest.length ? { 没列的组: { 几组: rest.length, 元: yuanV(rest.reduce((s, g) => s + g.n, 0)).json } } : {}),
    ...(l.kind === 'transfer' ? {} : bridgeRows(p.pieces, l.kind, range, c, byId)),
  }
}

/** 这本账第一笔收支是哪天 */
const firstDay = (c: LookCtx): string => c.book.reduce((m, t) => ((t.type === 'expense' || t.type === 'income') && t.date < m ? t.date : m), c.todayYmd)

const clip = (r: Range, by: Range): Range => ({ from: r.from < by.from ? by.from : r.from, to: r.to > by.to ? by.to : r.to })

/** 一笔计在哪天；按还款日拆在好几天的写成一段，不能全算到一天头上 */
function onDays(ts: readonly Transaction[], booked: string | null): Pick<Fact, 'date' | 'range'> {
  if (booked) return { date: booked }
  const ds = ts.map((t) => t.date).sort()
  const [a, b] = [ds[0], ds[ds.length - 1]]
  return a === b ? { date: a } : { range: { from: a, to: b } }
}

/** 一笔一行：指定了抵它的退款并进来，写清楚原价多少、为什么不是原价 */
function itemFacts(rows: readonly Transaction[], kind: Kind, c: LookCtx, byId: ById): Fact[] {
  const { rawById } = idxOf(c)
  const here = new Set(rows.flatMap((t) => (t.amount > 0 ? [originOf(t)] : [])))
  const groups = new Map<string, Transaction[]>()
  for (const t of rows) {
    const raw = rawById.get(originOf(t)) ?? t
    const to = offsetLinkOf(raw)
    const k = to && here.has(to) ? to : originOf(t)
    const g = groups.get(k)
    if (g) g.push(t)
    else groups.set(k, [t])
  }
  return [...groups].map(([id, ts]) => {
    const raw = rawById.get(id) ?? ts[0].split ?? ts[0]
    const own = ts.filter((t) => originOf(t) === id)
    const back = total(ts) - total(own)
    const n = total(ts)
    const used = prepaidIdOf(raw, rawById)
    const piece: Piece = { id, raw, list: raw.amount, counted: total(own), days: [], why: null, link: rawById.get(used ?? offsetLinkOf(raw) ?? '') ?? null }
    piece.why = raw.is_offset === true ? (raw.type === 'income' ? '退款' : '垫付') : raw.type === 'adjust' ? '还款差额' : raw.prepaid_face != null ? '摊销充值' : used ? '扣储值' : own.some((t) => t.split) ? '白条按还款日算' : null
    const notes = [piece.why && piece.why !== '退款' && piece.why !== '垫付' ? whyText(piece, byId) : piece.why ? `${piece.why}，${whyText(piece, byId)}` : '', back ? `原价${yuanText(total(own))}，${raw.type === 'income' ? '替别人付掉' : '退了'}${yuanText(-back)}` : '']
    const shape = own[0] ?? ts[0]
    const isBack = raw.is_offset === true
    return c.facts.add({
      kind: 'item', name: labelOf(kind === 'transfer' || shape.category_id ? { ...raw, category_id: shape.category_id } : raw, byId), names: namesOf({ ...raw, category_id: shape.category_id }, c, byId, [...(piece.link ? [labelOf(piece.link, byId)] : []), ...(raw.is_offset === true && piece.why ? [piece.why] : [])]), side: kind,
      ...onDays(own.length ? own : ts, isBack || raw.type === 'adjust' ? bookedDate(raw) : null), main: yuanV(isBack ? -n : n), items: isBack ? itemsOf(ts).map((x) => ({ ...x, cents: -x.cents })) : itemsOf(ts),
      facets: compact({ 原价: n !== raw.amount && !isBack ? yuanV(raw.amount, '原价') : null, 退款: back ? yuanV(-back, raw.type === 'income' ? '替别人付掉' : '退了') : null }),
      note: notes.filter(Boolean).join('；') || undefined,
    })
  })
}

function itemRow(f: Fact, c: LookCtx, byId: ById): Record<string, unknown> {
  const raw = idxOf(c).rawById.get(f.items[0]?.id)
  const acc = (id: string | null | undefined) => c.accounts.find((a) => a.id === id)?.name ?? ''
  if (!raw) return rowOf(f, { 日期: f.date ?? (f.range && rangeText(f.range)) })
  const path = catPathOf({ category_id: c.book.find((t) => originOf(t) === raw.id && t.category_id)?.category_id ?? raw.category_id }, byId)
  return rowOf(f, { 日期: f.date ?? (f.range && rangeText(f.range)), ...(raw.type === 'transfer' ? { 转账: `${acc(raw.account_id)}→${acc(raw.to_account_id)}` } : { 分类: catLabel(path), 账户: acc(raw.account_id) }) })
}

function list(l: Extract<Look, { do: 'list' }>, c: LookCtx, byId: ById): object {
  const p = pick(l, c, byId)
  if (typeof p === 'string') return { err: p }
  // 先按未登记的算好顺序再登记：只登记列出来的那几条
  const { rawById } = idxOf(c)
  const here = new Set(p.rows.flatMap((t) => (t.amount > 0 ? [originOf(t)] : [])))
  const groups = new Map<string, { rows: Transaction[]; n: number; date: string; at: string }>()
  for (const t of p.rows) {
    const raw = rawById.get(originOf(t)) ?? t
    const to = offsetLinkOf(raw)
    const k = to && here.has(to) ? to : originOf(t)
    const g = groups.get(k)
    if (g) {
      g.rows.push(t)
      g.n += t.amount
    } else groups.set(k, { rows: [t], n: t.amount, date: t.date, at: t.created_at })
  }
  const sorted = [...groups.values()].filter((g) => g.rows.some((t) => t.amount !== 0)).sort((a, b) => (l.sort === 'amount' ? b.n - a.n : 0) || (a.date < b.date ? 1 : a.date > b.date ? -1 : a.at < b.at ? 1 : -1))
  const facts = sorted.slice(0, l.limit).map((g) => itemFacts(g.rows, l.kind, c, byId)[0])
  if (l.sort === 'amount' || sorted.length <= l.limit) ranked([...facts].filter((f) => idxOf(c).rawById.get(f.items[0]?.id)?.is_offset !== true).sort((a, b) => b.main.n - a.main.n), l.cats.length || l.keyword || l.account || l.min !== null || l.max !== null ? scopeName(l).name : undefined, sorted.length > l.limit)
  return { 范围: `${l.from} 到 ${l.to}`, 共几条: sorted.length, ...(sorted.length > l.limit ? { 只列了: l.limit, 没列的合计元: yuanV(sorted.slice(l.limit).reduce((s, g) => s + g.n, 0)).json } : {}), 明细: facts.map((f) => itemRow(f, c, byId)) }
}

/** 和上一段同样长的时间比：App 把差得多的几类、每类里最大的几笔直接找出来 */
function compare(l: Range, c: LookCtx, byId: ById): object {
  const f: LookFilter = { kind: 'expense', from: l.from, to: l.to, cats: [], keyword: '', account: '', min: null, max: null }
  const p = pick(f, c, byId) as Picked
  if (p.prev.to < firstDay(c)) return { err: `${rangeText(p.prev)} 还没开始记账，没法比。用 sum 查这一段的` }
  const root = (t: Transaction) => catPathOf(t, byId)?.parent.name ?? '未分类'
  const names = [...new Set([...p.rows, ...p.prevRows].map(root))]
  const head = c.facts.add({ kind: 'group', name: '支出合计', names: [], side: 'expense', range: l, vs: p.prev, main: yuanV(total(p.rows)), items: itemsOf(p.rows), facets: { 上期: yuanV(total(p.prevRows), '', { range: p.prev }), 比上期: diffV(total(p.rows) - total(p.prevRows)) } })
  const top = (rows: Transaction[], n: number, k: string) => {
    // 先挑出最大的几笔再登记：整段全登记的话，AI 随口一个数就能在里面撞上一条
    const spare = { ...c, facts: new Registry() }
    const ids = new Set(itemFacts(rows, 'expense', spare, byId).filter((x) => x.main.n > 0).sort((a, b) => b.main.n - a.main.n).slice(0, n).map((x) => x.items[0].id))
    const { rawById } = idxOf(c)
    const fs = itemFacts(rows.filter((t) => ids.has(originOf(t)) || ids.has(offsetLinkOf(rawById.get(originOf(t)) ?? t) ?? '')), 'expense', c, byId).sort((a, b) => b.main.n - a.main.n)
    ranked(fs, k, true)
    return fs.map((x) => itemRow(x, c, byId))
  }
  const groups = names.map((k) => ({ k, now: p.rows.filter((t) => root(t) === k), old: p.prevRows.filter((t) => root(t) === k) })).sort((a, b) => Math.abs(total(b.now) - total(b.old)) - Math.abs(total(a.now) - total(a.old)))
  const shown = groups.slice(0, 8).map((g) => ({ g, f: c.facts.add({ kind: 'group', name: g.k, names: [g.k], side: 'expense', range: l, vs: p.prev, main: yuanV(total(g.now)), items: itemsOf(g.now), facets: { 笔数: countV(countOf(g.now)), 上期: yuanV(total(g.old), '', { range: p.prev }), 比上期: diffV(total(g.now) - total(g.old)) } }) }))
  // 列的是变化最大的 8 类；谁花得最多要在全部里排
  const now = groups.map((g) => total(g.now)).sort((a, b) => b - a)
  for (const x of shown) Object.assign(x.f, { rank: now.indexOf(x.f.main.n) + 1, of: now.length })
  rankedDiff(shown.map((x) => x.f))
  return {
    这段: `${l.from} 到 ${l.to}`, 上期: `${p.prev.from} 到 ${p.prev.to}`, 合计: rowOf(head),
    按差得多少排: shown.map(({ g, f: x }) =>
      rowOf(x, { 这段最大的几笔: top(g.now, 3, g.k), 上期最大的几笔: top(g.old, 3, g.k) }),
    ),
  }
}

/** 照现在的花法，这个月底一共多少 = 已经花的 + 日常日均 × 剩下几天 + 每月固定、这个月还没出现的 */
function forecast(c: LookCtx, byId: ById): object {
  const ym = monthOf(c.todayYmd)
  const { from, to } = monthRange(ym)
  const now = { from, to: c.todayYmd }
  const inRange = (r: Range) => c.book.filter((t) => t.type === 'expense' && t.date >= r.from && t.date <= r.to)
  const rows = inRange(now)
  const daily = NEVER_ONEOFF[0]
  const root = (t: Transaction) => catPathOf(t, byId)?.parent.name
  const days = daysBetween(from, c.todayYmd) + 1
  const left = daysBetween(c.todayYmd, to)
  const dRows = rows.filter((t) => root(t) === daily)
  // 先取整到分再乘：写给用户看的「日均34.72 × 15」要和结果对得上
  const avg = Math.max(0, Math.round(total(dRows) / days))
  const spent = c.facts.add({ kind: 'group', name: '支出合计', names: [], side: 'expense', range: now, main: yuanV(total(rows)), items: itemsOf(rows) })
  const more = c.facts.add({ kind: 'calc', name: `${daily}还会花`, names: [daily], side: 'expense', main: yuanV(avg * left), said: '还会花|还要花', who: [daily], note: `${daily}日均${yuanText(avg)} × 剩下${left}天`, facets: { 日均: yuanV(avg, '日均'), 剩下天数: { ...countV(left, '天'), pre: '剩下' } } })
  // 固定开支：上个月有、这个月还没出现的「经常生活开支」；或者前两个月都有的同一条（分类 + 备注）
  const m1 = inRange(monthRange(shiftMonth(ym, -1)))
  const m2 = inRange(monthRange(shiftMonth(ym, -2)))
  const key = (t: Transaction) => `${t.category_id}|${normNote(t.note)}`
  const cat = (t: Transaction) => `${t.category_id}`
  const has = (ts: Transaction[], k: string, by: (t: Transaction) => string) => ts.filter((t) => t.amount > 0 && by(t) === k).length
  const fixed = new Map<string, Transaction[]>()
  for (const t of m1) {
    if (t.amount <= 0 || t.split || t.prepaid_face != null || root(t) === daily) continue
    const regular = root(t) === NEVER_ONEOFF[1] && !has(rows, cat(t), cat)
    // 「经常生活开支」只按分类认（上一行）：备注改了「12月房租」不能再当没付
    const monthly = root(t) !== NEVER_ONEOFF[1] && has(m1, key(t), key) === 1 && has(m2, key(t), key) === 1 && !has(rows, key(t), key) && normNote(t.note) !== ''
    if (regular || monthly) fixed.set(regular ? cat(t) : key(t), [...(fixed.get(regular ? cat(t) : key(t)) ?? []), t])
  }
  const fs = [...fixed.values()].map((ts) => c.facts.add({ kind: 'group', name: labelOf(ts[0], byId), names: namesOf(ts[0], c, byId), side: 'expense', range: monthRange(shiftMonth(ym, -1)), main: yuanV(total(ts)), items: itemsOf(ts), note: '上个月有，这个月还没出现' }))
  // 白条按还款日算：以前下的分期单、这个月底前要还的，还了就算这个月的（一次还清的留在下单日，不加）
  if (c.byRepay) {
    for (const a of c.accounts.filter((x) => isCredit(x) && !x.is_archived && x.repay_day !== null)) {
      const bill = creditBill(c.pool as Transaction[], a, c.todayYmd)
      const due = [...bill.rows, ...bill.upcoming].filter((r) => splitsOnRepay(r.tx) && r.due.amount > r.paid && r.due.date <= to && r.tx.date < from)
      const n = due.reduce((s, r) => s + r.due.amount - r.paid, 0)
      if (n) fs.push(c.facts.add({ kind: 'calc', name: `${a.name}这个月要还的旧单`, names: partsOf(a.name), side: 'expense', main: yuanV(n), items: due.map((r) => ({ id: r.tx.id, day: `第${r.due.seq}期`, cents: r.due.amount - r.paid })), note: '以前下的单，还了算在这个月' }))
    }
  }
  const sumN = spent.main.n + more.main.n + fs.reduce((s, f) => s + f.main.n, 0)
  const head = c.facts.add({ kind: 'calc', name: '月底预计一共', names: ['支出', '预计'], side: 'expense', main: yuanV(sumN), said: '(?:月底|预计|估计)(?:预计|估计|大概)?(?:会|要)?(?:花|一共|总共|支出)*', note: [`已花${spent.main.text}`, `${daily}还会花${more.main.text}`, ...fs.map((f) => `${f.kind === 'calc' ? '' : '还没付的'}${f.name}${f.main.text}`)].join(' + ') })
  return { 今天: c.todayYmd, 月底: to, 预计: rowOf(head), 由这几块组成: [rowOf(spent), rowOf(more), ...fs.map((f) => rowOf(f))], 注意: '一次性的开支没有往后推' }
}

function credit(name: string, c: LookCtx, byId: ById): object {
  const one = name ? findAccount(c.accounts, name) : null
  if (name && (!one || !isCredit(one))) return { err: `没有叫「${name}」的白条` }
  const accs = one ? [one] : c.accounts.filter((a) => isCredit(a) && !a.is_archived)
  const bal = balances(c.pool as Transaction[], c.accounts as Account[])
  const bills = accs.map((a) => ({ a, b: creditBill(c.pool as Transaction[], a, c.todayYmd) }))
  const rows = bills.map(({ a, b }) => {
    const due = (r: (typeof b.rows)[number]): Fact => {
      const what = labelOf(r.tx, byId)
      return c.facts.add({ kind: 'item', name: what, names: [...namesOf(r.tx, c, byId), ...partsOf(a.name)], side: 'debt', main: yuanV(r.due.amount - r.paid), items: [{ id: r.tx.id, day: `第${r.due.seq}期`, cents: r.due.amount - r.paid }], note: `${a.name}，${r.due.of > 1 ? `第${r.due.seq}/${r.due.of}期，` : ''}${a.repay_day === null ? '没有固定还款日' : `${md(r.due.date)}到期`}`, facets: { 到期日: dateV(r.due.date, '到期日'), 下单日: dateV(r.tx.date, '下单日') } })
    }
    const late = b.rows.reduce((s, r) => s + (r.state === 'overdue' ? r.due.amount - r.paid : 0), 0)
    const open = b.rows.filter((r) => r.due.amount > r.paid)
    const later = b.upcoming.filter((r) => r.due.amount > r.paid)
    const openF = open.map(due)
    const laterF = later.slice(0, 6).map(due)
    ranked([...openF].sort((x, y) => y.main.n - x.main.n), a.name)
    const owe = Math.max(0, -(bal[a.id] ?? 0))
    const f = c.facts.add({
      kind: 'state', name: `${a.name}本期还差`, names: partsOf(a.name), who: partsOf(a.name), said: NOW_DUE, side: 'debt', main: yuanV(b.left), items: openF.flatMap((x) => x.items), note: b.dueDate ? `${md(b.dueDate)}前还` : '没有固定还款日',
      facets: compact({ 总欠款: yuanV(owe, '总欠款'), 本期该还: yuanV(b.total, '本期该还'), 本期已还: yuanV(b.paid, '已还'), 逾期: late ? yuanV(late, '逾期') : null, 还款日: b.dueDate ? dateV(b.dueDate, '还款日') : null, 往后合计: later.length ? yuanV(later.reduce((s, r) => s + r.due.amount - r.paid, 0), '往后还有') : null, 往后期数: later.length ? { ...countV(later.length), text: `${later.length}期` } : null }),
    })
    return { f, row: rowOf(f, { 本期没还的: openF.slice(0, 12).map((x) => rowOf(x)), 往后最近几期: laterF.map((x) => rowOf(x)) }), owe }
  })
  const assets = c.accounts.filter((a) => !a.is_archived && !isCredit(a))
  const have = assets.reduce((s, a) => s + (balances0(c)[a.id] ?? 0), 0)
  const need = rows.reduce((s, r) => s + r.f.main.n, 0)
  if (one) return { 白条: rows.map((r) => r.row) }
  const needF = c.facts.add({ kind: 'state', name: '白条本期一共还差', names: ['白条', ...(accs.length === 1 ? partsOf(accs[0].name) : [])], who: ['白条'], said: NOW_DUE, side: 'debt', main: yuanV(need), items: rows.flatMap((r) => r.f.items), facets: { 总欠款: yuanV(rows.reduce((s, r) => s + r.owe, 0), '总欠款') } })
  const haveF = c.facts.add({ kind: 'state', name: '所有账户加起来有', names: ['所有账户'], said: '账户(?:里|上)?(?:现在)?(?:一共|总共)?有?', side: 'balance', main: yuanV(have), items: assets.map((a) => ({ id: `账户${a.id}`, day: '', cents: balances0(c)[a.id] ?? 0 })) })
  const restF = c.facts.add({ kind: 'calc', name: have >= need ? '本期还完还剩' : '还本期不够，缺', said: have >= need ? ENOUGH : SHORT, names: ['白条'], side: 'balance', main: yuanV(Math.abs(have - need)), note: `所有账户${haveF.main.text} − ${needF.main.text}` })
  const payF = assets.filter((a) => (balances0(c)[a.id] ?? 0) > 0).slice(0, 8).map((a) => {
    const left = (balances0(c)[a.id] ?? 0) - need
    return c.facts.add({ kind: 'calc', name: `只用${a.name}还本期，${left >= 0 ? '还剩' : '还缺'}`, names: partsOf(a.name), pays: a.name, side: 'balance', main: yuanV(Math.abs(left)), note: `${a.name}余额${yuanText(balances0(c)[a.id] ?? 0)} − ${needF.main.text}` })
  })
  return { 白条: rows.map((r) => r.row), 本期合计: rowOf(needF), 账户里有: rowOf(haveF), 够不够: rowOf(restF), 只用一个账户还: payF.map((f) => rowOf(f)) }
}

/** 说「本期要还 / 这期还差」才算说清楚了是本期的 */
const NOW_DUE = '(?:本期|这期|这一期)(?:白条)?(?:一共|总共)?(?:还差|要还|该还|还要还|还欠|还需要还)'

const balances0 = (c: LookCtx) => balances(c.book as Transaction[], c.accounts as Account[])

function balance(on: string, c: LookCtx): object {
  const past = !!on && on < c.todayYmd
  const bal = balances((past ? c.book.filter((t) => bookedDate(t) <= on) : c.book) as Transaction[], c.accounts as Account[])
  const live = c.accounts.filter((a) => !a.is_archived)
  const when = past ? { date: on } : {}
  const note = past ? `${md(on)}当天` : undefined
  const of = (a: Account) => ({ id: `账户${a.id}`, day: on, cents: bal[a.id] ?? 0 })
  const assets = live.filter((a) => !isCredit(a))
  const debts = live.filter(isCredit)
  const each = assets.map((a) => c.facts.add({ kind: 'state', name: `${a.name}余额`, names: partsOf(a.name), who: partsOf(a.name), said: '余额|(?:里|还|现在|账户)+(?:有|剩)', side: 'balance', main: yuanV(bal[a.id] ?? 0), items: [of(a)], note, ...when }))
  ranked([...each].sort((a, b) => b.main.n - a.main.n))
  const owes = debts.map((a) => c.facts.add({ kind: 'state', name: (bal[a.id] ?? 0) > 0 ? `${a.name}多还的` : `${a.name}欠款`, names: partsOf(a.name), who: partsOf(a.name), said: '(?:总|一)?共?欠款?', side: 'debt', main: yuanV(Math.abs(bal[a.id] ?? 0)), items: [{ ...of(a), cents: Math.abs(bal[a.id] ?? 0) }], note, ...when }))
  const owed = debts.reduce((s, a) => s + Math.max(0, -(bal[a.id] ?? 0)), 0)
  return {
    日期: past ? on : c.todayYmd, 账户: each.map((f) => rowOf(f)),
    总资产: rowOf(c.facts.add({ kind: 'state', name: '总资产', names: ['总资产'], said: '总资产', side: 'balance', main: yuanV(assets.reduce((s, a) => s + (bal[a.id] ?? 0), 0)), items: assets.map(of), note: past ? `${md(on)}当天，不扣白条欠款` : '不扣白条欠款', ...when })),
    白条: owes.map((f) => rowOf(f)), 白条欠款合计: rowOf(c.facts.add({ kind: 'state', name: '白条欠款', names: ['白条', ...(debts.length === 1 ? partsOf(debts[0].name) : [])], said: '白条(?:一共|总共|总)欠款?|白条欠款', side: 'debt', main: yuanV(owed), items: [], note, ...when })),
  }
}

/** 一段时间的电费：按自然月分段、每月只舍入一次，和用电页同一个数。没填电价 = null */
function powerCost(map: ReadonlyMap<string, number>, p: MeterSpec['pricing'], l: Range): number | null {
  let out = 0
  for (let ym = monthOf(l.from); ym <= monthOf(l.to); ym = shiftMonth(ym, 1)) {
    const m = monthRange(ym)
    const sumOf = (from: string, to: string) => [...map].reduce((s, [d, v]) => (d >= from && d <= to ? s + v : s), 0)
    const pre = l.from > m.from ? sumOf(m.from, addDays(l.from, -1)) : 0
    const v = costBetween(p, pre, pre + sumOf(l.from > m.from ? l.from : m.from, l.to < m.to ? l.to : m.to), Number(ym.slice(5)))
    if (v === null) return null
    out += v
  }
  return out
}

function power(l: Extract<Look, { do: 'power' }>, c: LookCtx): object {
  return {
    范围: `${l.from} 到 ${l.to}`,
    电表: c.meterSpecs.map((m) => {
      const map = dayMap(c.meterDays, m.no)
      const s = monthStat(map, m.pricing, c.todayYmd, c.avgDays)
      const days = [...map].filter(([d]) => d >= l.from && d <= l.to).sort((a, b) => (a[0] < b[0] ? -1 : 1))
      const cost = powerCost(map, m.pricing, l)
      const used = days.reduce((a, [, v]) => a + v, 0)
      const dayF = days.slice(-GROUP_MAX).map(([d, v]) => c.facts.add({ kind: 'group', name: `${m.name}用电`, names: [m.name], side: 'power', range: { from: d, to: d }, main: degV(v), items: [{ id: m.name, day: d, cents: v }] }))
      ranked([...dayF].sort((a, b) => b.main.n - a.main.n), m.name)
      const thisMonth = { range: monthRange(monthOf(c.todayYmd)) }
      const f = c.facts.add({
        kind: 'group', name: `${m.name}用电`, names: [m.name], side: 'power', range: { from: l.from, to: l.to }, main: degV(used), items: days.map(([d, v]) => ({ id: m.name, day: d, cents: v })),
        facets: compact({ 记了几天: { ...countV(days.length, '天'), pre: '记了' }, 日均: days.length ? degV(used / days.length, '日均') : null, 电费: cost === null ? null : yuanV(cost, '电费'), 本月预计: s.projected === null ? null : { ...degV(s.projected, '本月预计'), ...thisMonth }, 本月预计电费: s.projCost === null ? null : yuanV(s.projCost, '本月预计电费', thisMonth) }),
      })
      return rowOf(f, { ...(cost === null ? { 电费: '没填电价' } : {}), 每天: dayF.map((x) => ({ ref: x.key, 日: x.range!.from, 度: x.main.json })) })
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
    case 'compare':
      return compare({ from: l.from, to: l.to }, c, byId)
    case 'forecast':
      return forecast(c, byId)
    case 'oneoff': {
      const items = oneoffNet(c.book, c.cats, l.from, l.to)
      const range = { from: l.from, to: l.to }
      /** 这笔由哪几天的几片（加抵它的退款）组成；对不上（退得比花得多）就写一行 */
      const bits = (t: Transaction, net: number): Item[] => {
        const id = originOf(t)
        const xs = itemsOf(c.book.filter((x) => x.type === 'expense' && x.date >= l.from && x.date <= l.to && (originOf(x) === id || (x.amount < 0 && offsetLinkOf(x) === id))))
        return xs.reduce((s, x) => s + x.cents, 0) === net ? xs : [{ id, day: t.date, cents: net }]
      }
      const daysOf = new Map<string, Set<string>>()
      for (const t of c.book) if (t.date >= l.from && t.date <= l.to && t.amount > 0) daysOf.set(originOf(t), (daysOf.get(originOf(t)) ?? new Set()).add(t.date))
      const when = (t: Transaction) => {
        const ds = [...(daysOf.get(originOf(t)) ?? [t.date])].sort()
        return ds.length > 1 ? { range: { from: ds[0], to: ds[ds.length - 1] } } : { date: ds[0] }
      }
      const fs = items.slice(0, 20).map(({ t, net, back }) => c.facts.add({ kind: 'item', name: labelOf(t, byId), names: namesOf(t, c, byId), side: 'expense', ...when(t), main: yuanV(net), items: bits(t, net), note: back ? `原价${yuanText(t.amount)}，退了${yuanText(back)}` : undefined }))
      ranked(fs, '一次性开支', items.length > 20)
      const head = c.facts.add({ kind: 'group', name: '一次性开支', names: ['一次性'], side: 'expense', range, main: yuanV(items.reduce((s, x) => s + x.net, 0)), items: items.flatMap(({ t, net }) => bits(t, net)), facets: { 笔数: countV(items.length) } })
      return { 合计: rowOf(head), 明细: fs.map((f) => itemRow(f, c, byId)) }
    }
    case 'balance':
      return balance(l.on, c)
    case 'credit':
      return credit(l.account, c, byId)
    case 'prepaid':
      return {
        摊销: uniqueCards(prepaidCards(c.pool)).map((k) => {
          const name = k.parts.map((p) => labelOf(p.r, byId)).join('、')
          return rowOf(c.facts.add({ kind: 'state', name: `${name}还剩`, names: [name, ...k.parts.flatMap((p) => namesOf(p.r, c, byId))], who: [name, ...k.parts.map((p) => labelOf(p.r, byId))], said: '(?:还|只)?剩下?|余额', side: 'prepaid', main: yuanV(k.left), items: [{ id: k.r.id, day: '余额', cents: k.left }], note: k.closed ? '已设为不再摊销' : undefined, facets: { 实付: yuanV(k.paid, '实付'), 到账: yuanV(k.face, '到账'), 已用: yuanV(k.used, '已用'), 充值日: dateV(k.r.date, '充值日') } }))
        }),
      }
    case 'power':
      return power(l, c)
    case 'calc': {
      const f = calcFact(l.expr, c.facts)
      return typeof f === 'string' ? { err: f } : rowOf(f)
    }
  }
}

/** 一次性开支，按实付（指定了抵它的退款扣掉；全退了的不算）。查账和清单卡片都用它，两边一个数 */
export function oneoffNet(book: readonly Transaction[], cats: readonly Category[], from: string, to: string): { t: Transaction; net: number; back: number }[] {
  // 只扣算在这段里的退款：抵白条单的退款留在退款那天，上个月退的不能再从这个月还的那一片里扣一遍
  const refunds = new Map<string, number>()
  for (const t of book) {
    const to2 = t.type === 'expense' && t.amount < 0 && t.date >= from && t.date <= to ? offsetLinkOf(t) : null
    if (to2) refunds.set(to2, (refunds.get(to2) ?? 0) - t.amount)
  }
  return oneoffSpends(book, cats, from, to)
    .map((t) => {
      const back = Math.min(refunds.get(originOf(t)) ?? 0, t.amount)
      return { t, back, net: t.amount - back }
    })
    .filter((x) => x.net > 0)
    .sort((a, b) => b.net - a.net)
}

/** 一轮里的几项一起查。整轮超过 ROUND_CHARS 的，后面那几项不给数，让 AI 分开查 */
export function runLooks(ls: readonly Look[], c: LookCtx): object[] {
  let used = 0
  return ls.map((l) => {
    const mark = c.facts.list.length
    const r = runLook(l, c)
    const n = JSON.stringify(r).length
    const err = used + n > ROUND_CHARS && used > 0 ? '这一轮查得太多，放不下，下一轮单独查这一项' : n > ROUND_CHARS * 2 ? '这一项结果太长，缩短时间、加分类，或者把 limit 改小' : null
    if (err) {
      // AI 没看到的数不留在登记表里
      c.facts.rollback(mark)
      return { err }
    }
    used += n
    return r
  })
}

/** 等的时候显示「正在查…」 */
export function lookLabel(l: Look): string {
  if (l.do === 'calc') return '计算'
  if (l.do === 'balance') return '账户余额'
  if (l.do === 'credit') return l.account || '白条账单'
  if (l.do === 'prepaid') return '摊销'
  if (l.do === 'forecast') return '月底预计'
  const range = `${md(l.from)}–${md(l.to)}`
  if (l.do === 'power') return `${range} 用电`
  if (l.do === 'oneoff') return `${range} 一次性开支`
  if (l.do === 'compare') return `${range} 和上期对比`
  const what = l.cats.length ? l.cats.slice(0, 2).join('、') : l.keyword || WORD[l.kind]
  return `${range} ${what}${l.do === 'list' ? '明细' : ''}`
}
