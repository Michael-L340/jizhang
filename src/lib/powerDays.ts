// 用电记录（2026-12-11 起）：每块表每天记一个数 = 当天用了几度（南网 App 上第二天才出，用户：「计入差额，而不是读数」）。纯函数。
// 电量是 0.01 度、钱是分。原来的电表读数（0011 meter_readings）和每日备注（0013 meter_notes）不再显示（用户：「原来的读数就不用管了」），
// 云端原样留着、不删。电表清单和各自的计价方式存在参数里（power.meters，见 prefs.ts 的 METERS_PREF）。
// 漏记的日子就当没有：不提示、不列空行、预计不往回补（用户 2026-12-11：「如果我忘记记了那就忘记了，不要提示」）。
import { addDays, daysBetween, daysInMonth } from './date'
import type { DayUsage, UsageBucket, WeekdaySlot } from './meter'
import { costBetween, monthCost, type Pricing } from './powerTier'
import type { MeterDay } from '../types'

/** 一块电表：编号（存在每天那一行的 meter 列里，永远不改、不复用）、名字（「A室」）、计价方式 */
export interface MeterSpec {
  no: number
  name: string
  pricing: Pricing
}

/** 最多几块表；名字最长几个字 */
export const METER_MAX = 4
export const METER_NAME_MAX = 6
/** 一天最多记多少度（0.01 度）：和库里的 check 一样 */
export const DAY_MAX = 1_000_000
/** 一天的数比日均多这么多倍：八成是把电表读数填进来了（照样能存，按钮改「照样保存」） */
export const DOUBT_TIMES = 4

/** 没设过电表清单（power.meters 没这一行、或坏了）：一块「电表」，按深圳阶梯 */
export const DEFAULT_METERS: readonly MeterSpec[] = [{ no: 1, name: '电表', pricing: { kind: 'sz' } }]

/**
 * 参数里存的样子（prefs.value 最多 200 字）：[{"n":1,"name":"A室","p":"sz"},{"n":2,"name":"B室","p":0.68}]，
 * p = "sz" 是深圳阶梯，数字是固定单价（元/度），null 是固定单价没填。
 */
export function serializeMeters(ms: readonly MeterSpec[]): string {
  return JSON.stringify(ms.map((m) => ({ n: m.no, name: m.name, p: m.pricing.kind === 'sz' ? 'sz' : m.pricing.price })))
}

/** 读参数里的电表清单；坏了（别的版本写的、手改坏的）就是默认那一块。编号重复、名字空的整份不认 */
export function parseMeters(value: string | undefined): MeterSpec[] {
  if (!value) return [...DEFAULT_METERS]
  try {
    const raw: unknown = JSON.parse(value)
    if (!Array.isArray(raw) || !raw.length || raw.length > METER_MAX) return [...DEFAULT_METERS]
    const out: MeterSpec[] = []
    for (const x of raw) {
      const o = x as { n?: unknown; name?: unknown; p?: unknown }
      if (!Number.isInteger(o.n) || (o.n as number) < 1 || (o.n as number) > 99) return [...DEFAULT_METERS]
      if (typeof o.name !== 'string' || !o.name.trim() || [...o.name].length > METER_NAME_MAX) return [...DEFAULT_METERS]
      const pricing: Pricing | null = o.p === 'sz' ? { kind: 'sz' } : o.p === null ? { kind: 'flat', price: null } : typeof o.p === 'number' && o.p > 0 && o.p < 100 ? { kind: 'flat', price: o.p } : null
      if (!pricing) return [...DEFAULT_METERS]
      out.push({ no: o.n as number, name: o.name.trim(), pricing })
    }
    return new Set(out.map((m) => m.no)).size === out.length ? out : [...DEFAULT_METERS]
  } catch {
    return [...DEFAULT_METERS]
  }
}

/** 新加一块表的编号：比用过的都大（删掉的编号不复用：那块表的记录还在云端，复用了会冒出来） */
export function nextMeterNo(ms: readonly MeterSpec[], used: readonly number[]): number {
  return Math.max(0, ...ms.map((m) => m.no), ...used) + 1
}

/** 一块表一天一行：id 由「表 + 日期」推出（6d646179 = "mday"），两台手机记同一天是同一行，再记一次 = 改 */
export function dayIdFor(meter: number, day: string): string {
  return `6d646179-${String(meter).padStart(4, '0')}-4000-8000-0000${day.replaceAll('-', '')}`
}

/** 一块表的记录：日期 → 用了多少（0.01 度） */
export function dayMap(rows: readonly MeterDay[], meter: number): Map<string, number> {
  return new Map(rows.filter((r) => r.meter === meter).map((r) => [r.day, r.centi_kwh]))
}

/** 最后记的那一天 */
export function lastDay(map: ReadonlyMap<string, number>): string | null {
  let best: string | null = null
  for (const d of map.keys()) if (best === null || d > best) best = d
  return best
}

/**
 * 「记一笔」默认填哪天：这块表上次记到的后一天（南网要晚一两天才出数：12/11 时 10 号还是「暂无数据」），
 * 没记过、或已经记到昨天以后，就填昨天
 */
export function nextEntryDay(map: ReadonlyMap<string, number>, today: string): string {
  const y = addDays(today, -1)
  const d = lastDay(map)
  return d && d < y ? addDays(d, 1) : y
}

/** start..end 每天用了多少，给 meterChart.dailyOption 画：记了 = 盖满 24 小时，没记 = 0（画成空） */
export function daysRange(map: ReadonlyMap<string, number>, start: string, end: string): DayUsage[] {
  const out: DayUsage[] = []
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const v = map.get(d)
    out.push({ date: d, used: v ?? 0, coveredHours: v === undefined ? 0 : 24 })
  }
  return out
}

const monthStart = (ymd: string) => `${ymd.slice(0, 8)}01`
const monthEnd = (ymd: string) => `${ymd.slice(0, 8)}${String(daysInMonth(ymd.slice(0, 7))).padStart(2, '0')}`

/** 周（周一到周日）/ 月：最近 count 段，最前面一天都没记的那几段去掉；没记全的段 coveredHours < spanHours（画浅色） */
export function dayBuckets(map: ReadonlyMap<string, number>, unit: 'week' | 'month', today: string, count = 12): UsageBucket[] {
  const starts: string[] = []
  if (unit === 'week') {
    const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7
    const mon = addDays(today, -dow)
    for (let i = count - 1; i >= 0; i--) starts.push(addDays(mon, -7 * i))
  } else {
    let s = monthStart(today)
    starts.push(s)
    for (let i = 1; i < count; i++) starts.unshift((s = monthStart(addDays(s, -1))))
  }
  const out = starts.map((from) => {
    const to = unit === 'week' ? addDays(from, 6) : monthEnd(from)
    const days: string[] = []
    let used = 0
    let n = 0
    for (let d = from; d <= to; d = addDays(d, 1)) {
      days.push(d)
      const v = map.get(d)
      if (v !== undefined) {
        used += v
        n++
      }
    }
    return { from, to, used, coveredHours: n * 24, spanHours: days.length * 24, days }
  })
  const first = out.findIndex((b) => b.coveredHours > 0)
  return first < 0 ? [] : out.slice(first)
}

/** 一周里哪天最费电：今天以前 weeks 周里记了的日子，按星期几平均 */
export function dayWeekdays(map: ReadonlyMap<string, number>, today: string, weeks: number): WeekdaySlot[] {
  const used = new Array<number>(7).fill(0)
  const count = new Array<number>(7).fill(0)
  for (let i = 1; i <= weeks * 7; i++) {
    const d = addDays(today, -i)
    const v = map.get(d)
    if (v === undefined) continue
    const k = (new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7
    used[k] += v
    count[k]++
  }
  return used.map((u, k) => ({ dow: k + 1, perDay: count[k] ? u / count[k] : null, days: count[k] }))
}

export interface MonthStat {
  /** 几月 */
  month: number
  /** 本月记了的那几天加起来（0.01 度） */
  used: number
  /** 近 avgDays 天（不含今天）记了的那几天的平均；一天都没记 = null */
  avg: number | null
  /** 平均了几天 */
  avgDays: number
  /** 到月底预计：最后记的那天往后的日子按日均补；以前漏记的不补 */
  projected: number | null
  cost: number | null
  projCost: number | null
}

export function monthStat(map: ReadonlyMap<string, number>, p: Pricing, today: string, avgDays: number): MonthStat {
  const m0 = monthStart(today)
  const m1 = monthEnd(today)
  let used = 0
  for (let d = m0; d <= m1; d = addDays(d, 1)) used += map.get(d) ?? 0
  let s = 0
  let n = 0
  for (let i = 1; i <= avgDays; i++) {
    const v = map.get(addDays(today, -i))
    if (v !== undefined) {
      s += v
      n++
    }
  }
  const avg = n ? s / n : null
  const last = lastDay(map)
  const from = last !== null && last >= m0 ? addDays(last, 1) : m0
  const blank = from > m1 ? 0 : daysBetween(from, m1) + 1
  const projected = avg === null ? null : used + avg * blank
  const month = Number(today.slice(5, 7))
  return { month, used, avg, avgDays: n, projected, cost: monthCost(p, used, month), projCost: projected === null ? null : monthCost(p, projected, month) }
}

/** 某一天花了多少钱（分）：阶梯接着这个月前面几天的累计算（这天跨档，跨过去的那几度按新档算）。没记 = null */
export function dayCost(map: ReadonlyMap<string, number>, p: Pricing, day: string): number | null {
  const v = map.get(day)
  if (v === undefined) return null
  let pre = 0
  for (let d = monthStart(day); d < day; d = addDays(d, 1)) pre += map.get(d) ?? 0
  return costBetween(p, pre, pre + v, Number(day.slice(5, 7)))
}

/** 「12345.6」「9.17」→ 0.01 度；空、负数、三位小数、超过 DAY_MAX = null */
export function parseKwh(text: string): number | null {
  const t = text.trim()
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(t)) return null
  const v = Math.round(Number(t) * 100)
  return v <= DAY_MAX ? v : null
}

/** 记的数和南网 App 一样写两位小数（9.17）；估出来的（预计、日均）用 meter.fmtKwh 写一位 */
export const fmtKwh2 = (centi: number) => (centi / 100).toFixed(2)

/**
 * 首页「用电」那一行：几块表近 avgDays 天日均加起来（哪块表一天都没记就不算它）。一块表都没有日均 = null；
 * days = 平均了几天（取几块表里最多的那个，和用电页「近 N 天日均」一个写法）
 */
export function homeDaily(rows: readonly MeterDay[], meters: readonly MeterSpec[], today: string, avgDays: number): { avg: number; days: number } | null {
  const st = meters.map((m) => monthStat(dayMap(rows, m.no), m.pricing, today, avgDays))
  const has = st.filter((s) => s.avg !== null)
  if (!has.length) return null
  return { avg: has.reduce((a, s) => a + (s.avg ?? 0), 0), days: Math.max(...has.map((s) => s.avgDays)) }
}
