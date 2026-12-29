// 设置 → 参数（0014，2026-11-09）：用户自己调的几个数，存云端 prefs 表，一项一行。
// 纯函数；读写走 store 的 savePref / removePref（和用电备注同一套待传队列）。
//
// 每一项的 id 是登记表里写死的 uuid（不是随机的）：两台手机改同一项是同一行，按 id 覆盖。
// **登记过的 id 永远不改、不复用**：改了，云端那行就成了没人认的孤儿，这一项悄悄回到默认。
// 新参数只往后接，id 末尾编号 +1（prefs.test.ts 守着不重复）。
//
// 页面上的样子（用户 2026-11-09 看效果图选「甲」）：每项三个常用值的胶囊 + 一格「自定义」，点了出输入框；
// 只收范围内的整数，填坏了不改值。电价是输入框，可以不填。

import { parsePrice } from './meter'
import { parseMeters, type MeterSpec } from './powerDays'
import type { Pref } from '../types'

export type NumPrefKey = 'power.avgDays' | 'power.hourDays' | 'power.weekdayWeeks' | 'power.usageDays' | 'power.usageSegs'
export type PrefKey = NumPrefKey | 'power.price' | 'power.meters' | 'credit.byRepay' | 'credit.interestCat' | 'plan.salary'

export interface NumPrefSpec {
  key: NumPrefKey
  id: string
  /** 没设过 / 设坏了就用它。和改成可调之前写死的那个数一样 */
  def: number
  min: number
  max: number
  /** 胶囊上的几个常用值和上面写的字 */
  presets: readonly (readonly [number, string])[]
  /** 自定义输入框前后的字：「近 [14] 天」 */
  pre: string
  unit: string
  /** 参数页上的名字和一行小字 */
  name: string
  sub: string
  /** 留在登记表里、参数页不再列（2026-12-11 用电改成按天记，没有钟点了：id 不能删，删了云端那行成孤儿） */
  retired?: true
}

export const NUM_PREFS: readonly NumPrefSpec[] = [
  {
    key: 'power.avgDays',
    id: '70726566-0000-4000-8000-000000000001',
    def: 14,
    min: 1,
    max: 90,
    presets: [
      [7, '7天'],
      [14, '14天'],
      [30, '30天'],
    ],
    pre: '近',
    unit: '天',
    name: '日均统计天数',
    sub: '用于首页、日均、均线和本月预计',
  },
  {
    key: 'power.hourDays',
    id: '70726566-0000-4000-8000-000000000002',
    retired: true,
    def: 30,
    min: 1,
    max: 365,
    presets: [
      [7, '7天'],
      [30, '30天'],
      [90, '90天'],
    ],
    pre: '最近',
    unit: '天',
    name: '一天里几点最费电',
    sub: '统计近几天的读数',
  },
  {
    key: 'power.weekdayWeeks',
    id: '70726566-0000-4000-8000-000000000003',
    def: 26,
    min: 1,
    max: 104,
    presets: [
      [13, '三个月'],
      [26, '半年'],
      [52, '一年'],
    ],
    pre: '最近',
    unit: '周',
    name: '一周里哪天最费电',
    sub: '统计时长',
  },
  {
    key: 'power.usageDays',
    id: '70726566-0000-4000-8000-000000000004',
    def: 30,
    // 再多手机上一根柱子不到 3 个像素，点不中
    min: 7,
    max: 90,
    presets: [
      [14, '14天'],
      [30, '30天'],
      [60, '60天'],
    ],
    pre: '显示',
    unit: '天',
    name: '每天用了多少度 · 按日',
    sub: '显示天数',
  },
  {
    key: 'power.usageSegs',
    id: '70726566-0000-4000-8000-000000000005',
    def: 12,
    min: 3,
    max: 36,
    presets: [
      [6, '6段'],
      [12, '12段'],
      [24, '24段'],
    ],
    pre: '最近',
    unit: '段',
    name: '每天用了多少度 · 按周按月',
    sub: '按周、按月显示的段数',
  },
]

/** 电价（元/度）。value '' = 没填；云端一行都没有 = 还没决定（store 拿这台手机上原来存的电价补上，见 store.ts 的 adoptLocalPrice） */
export const PRICE_PREF = { key: 'power.price', id: '70726566-0000-4000-8000-000000000006' } as const

/**
 * 甲：白条支出按还款日算（2026-12-09，lib/byRepay.ts；2026-12-29 起只拆分期的单，界面上叫「分期按还款日算」）。
 * **默认开**（用户 2026-12-09 发布前定的「打开」，破了「默认值 = 上线前的数」那条规矩）：没设过 = 开，'0' = 关。
 * 关掉写 '0'，不能删行（删了就回到默认的开）。
 */
export const BY_REPAY_PREF = { key: 'credit.byRepay', id: '70726566-0000-4000-8000-000000000007' } as const
/** 开了甲以后，多付的利息 / 手续费整笔算到哪个支出分类（分类 id）；'' / 没有 / 分类不在了 = 按比例算进那几单 */
export const INTEREST_CAT_PREF = { key: 'credit.interestCat', id: '70726566-0000-4000-8000-000000000008' } as const

/**
 * 用电：有几块表、各叫什么、各按什么计价（2026-12-11，用户：「两个账户」「A室 B室」「深圳市居民用电」）。
 * value 是 JSON（powerDays.serializeMeters）。没有这一行 = 一块「电表」：以前填过电价就按那个单价算（上线那一刻界面上的钱不变），没填过按深圳阶梯。
 */
export const METERS_PREF = { key: 'power.meters', id: '70726566-0000-4000-8000-000000000009' } as const

/** 账户页「收入分配方案」那张单子（2026-12-14，lib/salaryPlan.ts 的紧凑格式）。没有这一行 = 空单子 */
export const SALARY_PREF = { key: 'plan.salary', id: '70726566-0000-4000-8000-00000000000a' } as const

export function salaryPlanValue(prefs: readonly Pref[]): string | undefined {
  return rowOf(prefs, SALARY_PREF.id)?.value
}

export function metersOf(prefs: readonly Pref[]): MeterSpec[] {
  const row = rowOf(prefs, METERS_PREF.id)
  if (row) return parseMeters(row.value)
  const price = pricePref(prefs)
  return parseMeters(undefined).map((m) => (price ? { ...m, pricing: { kind: 'flat' as const, price } } : m))
}

export function byRepayOn(prefs: readonly Pref[]): boolean {
  return rowOf(prefs, BY_REPAY_PREF.id)?.value !== '0'
}

/** 现在生效的「利息 / 手续费」分类：只认还在的支出分类 */
export function interestCatOf(prefs: readonly Pref[], categories: readonly { id: string; kind: string; is_archived?: boolean }[]): string | null {
  const v = rowOf(prefs, INTEREST_CAT_PREF.id)?.value ?? ''
  // 归档了的分类不再往里记（和删了一样，回到按比例）
  return v && categories.some((c) => c.id === v && c.kind === 'expense' && !c.is_archived) ? v : null
}

export function numSpec(key: NumPrefKey): NumPrefSpec {
  const s = NUM_PREFS.find((p) => p.key === key)
  if (!s) throw new Error(`没有登记的参数：${key}`)
  return s
}

/** 输入框里的字 → 这一项的值。不是范围内的整数 = undefined（不改，还是原来的数） */
export function parseNum(text: string, spec: NumPrefSpec): number | undefined {
  const s = text.trim()
  if (!/^\d{1,6}$/.test(s)) return undefined
  const n = Number(s)
  return n >= spec.min && n <= spec.max ? n : undefined
}

function rowOf(prefs: readonly Pref[], id: string): Pref | undefined {
  return prefs.find((p) => p.id === id)
}

/** 现在生效的值：没设过、或云端那行解析不了（别的版本写坏的、范围改过的）就是默认 */
export function numPref(prefs: readonly Pref[], key: NumPrefKey): number {
  const spec = numSpec(key)
  const row = rowOf(prefs, spec.id)
  return (row && parseNum(row.value, spec)) ?? spec.def
}

/** 改过（和默认不一样）的有几项，设置页那一行的副标题用 */
export function changedCount(prefs: readonly Pref[]): number {
  return NUM_PREFS.filter((s) => !s.retired && numPref(prefs, s.key) !== s.def).length
}

/** 胶囊上的字；不是常用值就是 null（那格「自定义」上写这个数） */
export function presetLabel(spec: NumPrefSpec, v: number): string | null {
  return spec.presets.find(([n]) => n === v)?.[1] ?? null
}

/** 一个值怎么念：常用值用胶囊上的字（「半年」），别的写「20 周」 */
export function valueLabel(spec: NumPrefSpec, v: number): string {
  return presetLabel(spec, v) ?? `${v}${spec.unit}`
}

/** 电价：没这一行 = undefined（还没决定）；'' 或解析不了 = null（没填，只显示度数）；否则元/度 */
export function pricePref(prefs: readonly Pref[]): number | null | undefined {
  const row = rowOf(prefs, PRICE_PREF.id)
  if (!row) return undefined
  return parsePrice(row.value) ?? null
}

export function prefRow(id: string, key: PrefKey, value: string, now: string): Pref {
  return { id, key, value, updated_at: now }
}
