// 数字登记表（2026-12-16，用户：「再也不犯这种低级错误」「要解决的是一类问题」）。
// 根源：以前数字由 AI 自己写进句子，App 只查「这个数出现过没有」，不管它说的是什么：加错、收支混加、挂错分类、
// 说反方向、说错时间全放过。现在 App 算出来的每个数都登记成一条「事实」，带着名字、时间、由哪几笔组成；
// AI 只能在句子里放代号（{a3}、{a3.占}），名字、时间、多还是少、数字都由 App 填（fill.ts）。纯函数。
import { fmtYuan, yuanNumber } from '../money'

export type Side = 'expense' | 'income' | 'transfer' | 'balance' | 'debt' | 'prepaid' | 'power' | 'user'
export interface Range {
  from: string
  to: string
}
export interface Val {
  /** 元 = 分，度 = 0.01 度，其余是本来的数 */
  n: number
  unit: '元' | '度' | '%' | '笔' | '天' | '日期' | ''
  text: string
  /** 给 AI 看的 */
  json: number | string
  /** 填进句子时写在数前面的词（「日均」「原价」），句子里已经有了就不写 */
  pre?: string
  /** 差：正 = 多，负 = 少。「多」「少」由 App 写 */
  diff?: boolean
  /** 和这条事实的时间不一样时（上期） */
  range?: Range
  /** 占比的分母（「支出」「日常开支」） */
  of?: string
}
/** 由哪一笔组成、这一笔计了多少。加起来 = main（有 items 的都守这条） */
export interface Item {
  id: string
  /** 计在哪天（白条一单会拆在几天，各算各的） */
  day: string
  cents: number
}
export interface Fact {
  key: string
  /** group = 合计 / 分类，item = 一笔，calc = 算出来的，state = 余额、欠款这类没有时间范围的 */
  kind: 'group' | 'item' | 'calc' | 'state'
  name: string
  /** 句子里出现这些名字时，后面放它是对的 */
  names: string[]
  side: Side
  main: Val
  facets: Record<string, Val>
  range?: Range
  /** 一笔的日子 */
  date?: string
  items: Item[]
  /** App 自己写的说明（「原价488元，退了488元」），第一次提到时带上 */
  note?: string
  /** 在同一张表里从大到小排第几、一共几个：「最大的」只准说第 1 个 */
  rank?: number
  of?: number
  /** 名次是在哪一小堆里排的（只查了午餐就只能说「午餐里最大」）；没有 = 全部里排的 */
  rankIn?: string
  /** 在上一级分类里排第几（「日常开支里午餐最多」） */
  sub?: { in: string; rank: number; of: number }
  /** 算出来的：加的是哪几个代号（「A、B，加起来 C」要逐个对上） */
  terms?: string[]
  /** 算出来的：牵着哪几笔（再拿去相加时查重用） */
  uses?: string[]
  /** 比上期：变化最大的、多得最多的、少得最多的，各排第几 */
  gapRank?: number
  upRank?: number
  downRank?: number
  /** 「比上期」比的是哪一段 */
  vs?: Range
  /** 上一级分类（「日常开支里午餐」算说清楚了） */
  path?: string[]
  /** 余额、欠款、预计：句子里怎么说算说了它（正则），说了才省掉名字 */
  said?: string
  /** 「用中国银行还完本期」是哪个账户 */
  pays?: string
  /** 余额、欠款是谁的（「花呗」「微信」）：省名字时得说了是谁的 */
  who?: string[]
}

export class Registry {
  list: Fact[] = []
  private users = 0
  /** 这之前的已经作废（账本变过）：旧气泡点开还认得，AI 不能再引用 */
  private from = 0
  private stamp = ''
  add(f: Omit<Fact, 'key' | 'names' | 'facets' | 'items'> & Partial<Pick<Fact, 'names' | 'facets' | 'items'>>): Fact {
    const key = f.side === 'user' ? `u${++this.users}` : `a${this.list.length - this.users + 1}`
    const full: Fact = { ...f, key, names: f.names ?? [f.name], facets: f.facets ?? {}, items: f.items ?? [] }
    this.list.push(full)
    return full
  }
  get(key: string): Fact | undefined {
    return this.list.find((f) => f.key === key)
  }
  /** 还作数的 */
  live(): Fact[]
  live(key: string): Fact | undefined
  live(key?: string): Fact[] | Fact | undefined {
    const now = this.from ? this.list.slice(this.from) : this.list
    return key === undefined ? now : now.find((f) => f.key === key)
  }
  /** 第几份账本：作废一次加一。对话里记着每句话是哪一份的，对不上的不再发 */
  epoch = 0
  /** 账本换了一份（记了新账、别的设备同步过来）：以前查的数全部作废 */
  expire(stamp: string): void {
    if (this.stamp !== '' && this.stamp !== stamp) {
      this.from = this.list.length
      this.epoch++
    }
    this.stamp = stamp
  }
  /** 一份副本：每一问在副本上登记，答完了才换上去。取消的、出错的、晚到的都碰不到正在用的这份 */
  fork(): Registry {
    const r = new Registry()
    Object.assign(r, this, { list: [...this.list] })
    return r
  }
  /** 放不下没给 AI 看的：登记的也不留 */
  rollback(n: number): void {
    for (const f of this.list.splice(n)) if (f.side === 'user') this.users--
  }
}

/** 分 → 「1,234.5元」：不写没用的 .00 */
export const yuanText = (cents: number): string => `${fmtYuan(Math.round(cents)).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')}元`
export const md = (d: string): string => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
export const rangeText = (r: Range): string => (r.from === r.to ? md(r.from) : `${md(r.from)}–${md(r.to)}`)

export const yuanV = (cents: number, pre?: string, extra: Partial<Val> = {}): Val => ({ n: Math.round(cents), unit: '元', text: yuanText(cents), json: yuanNumber(Math.round(cents)), pre, ...extra })
export const diffV = (cents: number): Val => ({ n: cents, unit: '元', diff: true, text: cents === 0 ? '持平' : yuanText(Math.abs(cents)), json: cents === 0 ? '持平' : `${cents > 0 ? '多' : '少'}${yuanNumber(Math.abs(cents))}` })
export const countV = (n: number, unit: '笔' | '天' = '笔'): Val => ({ n, unit, text: `${n}${unit}`, json: n })
export const degV = (centi: number, pre?: string): Val => ({ n: centi, unit: '度', text: `${yuanNumber(Math.round(centi))}度`, json: yuanNumber(Math.round(centi)), pre })
export const dateV = (d: string, pre?: string): Val => ({ n: 0, unit: '日期', text: md(d), json: d, pre })
export const pctV = (a: number, b: number, of: string): Val | null => {
  if (b <= 0) return null
  const p = Math.round((a / b) * 100)
  return { n: p, unit: '%', text: `${p}%`, json: `${p}%`, of }
}

/** 一条事实 → 给 AI 看的一行。和登记表同一份数据，两边不会不一样 */
export function rowOf(f: Fact, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ref: f.key,
    名: f.name,
    [f.main.unit === '度' ? '度' : f.main.unit === '%' ? '百分比' : f.main.unit === '元' ? '元' : '数']: f.main.json,
    ...Object.fromEntries(Object.entries(f.facets).map(([k, v]) => [k, v.json])),
    ...(f.note ? { 说明: f.note } : {}),
    ...extra,
  }
}
