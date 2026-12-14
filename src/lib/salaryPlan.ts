// 收入分配方案（页面名用户定的；代码里叫 salary。账户页最底下的入口 → /salary，用户 2026-12-14 拿自己的 Excel 截图要的）：
// 到手 → 一级分配（用户自己建、自己起名，如「分配」「再分配」）→ 每组里的二级项目（如「日常」）一项一项减
// （负数 = 加回来）→ 每组末尾剩余 → 下一组接着分 → 最终剩余。最多两级（用户 2026-12-14）。
// 只算，不动账本（用户选的）；到手自己填；只存一份，每月改数；一开始什么组都没有。
// 存在参数表 prefs 的一行（SALARY_PREF），两台手机一样。value 上限 200 字，所以用紧凑格式、限组数、条数和名字长度：
//   「v2|到手分|组名=名字:分,名字:分|组名=名字:分」。名字里的 | : , = 存的时候去掉。
//   v1.8.3 存的是「到手分|名字:分,…|名字:分,…」（固定两组），读的时候换成「分配」「再分配」两组，空着的组不要。
// 纯函数，不依赖 store / api。

import { fmtYuan } from './money'

export interface PlanItem {
  name: string
  /** 分，可以是负的（加回来） */
  cents: number
}

/** 一级分配：一组二级项目 */
export interface PlanGroup {
  name: string
  items: PlanItem[]
}

export interface SalaryPlan {
  /** 到手，分 */
  income: number
  groups: PlanGroup[]
}

/** 200 字的上限：「v2|」3 + 到手 10 + 3 ×（竖线 + 6 字 + 等号）+ 8 ×（8 字 + 冒号 + 10 位数 + 逗号）= 197 */
export const MAX_GROUPS = 3
export const GROUP_NAME_MAX = 6
/** 所有组加起来最多几项 */
export const MAX_ITEMS = 8
export const NAME_MAX = 8
/** 一个数最多 ±9999999.99 元（9 位数 + 负号） */
export const CENTS_MAX = 999_999_999

export const EMPTY_PLAN: SalaryPlan = { income: 0, groups: [] }

export function cleanName(s: string, max = NAME_MAX): string {
  return [...s.replace(/[|:,=]/g, '').trim()].slice(0, max).join('')
}

function clampCents(n: number): number {
  return Math.max(-CENTS_MAX, Math.min(CENTS_MAX, Math.trunc(n)))
}

function parseItems(s: string): PlanItem[] {
  if (!s) return []
  const out: PlanItem[] = []
  for (const part of s.split(',')) {
    const i = part.lastIndexOf(':')
    if (i < 0) continue
    const n = Number(part.slice(i + 1))
    if (!Number.isFinite(n)) continue
    out.push({ name: cleanName(part.slice(0, i)), cents: clampCents(n) })
  }
  return out
}

/** 组数、总条数超了的截掉（别的版本写多了也不会撑破） */
function capped(income: number, groups: PlanGroup[]): SalaryPlan {
  let room = MAX_ITEMS
  const out = groups.slice(0, MAX_GROUPS).map((g) => {
    const items = g.items.slice(0, room)
    room -= items.length
    return { name: g.name, items }
  })
  return { income: clampCents(income), groups: out }
}

/** 云端那行 → 单子。没有、坏的 = 空单子 */
export function parsePlan(value: string | undefined | null): SalaryPlan {
  if (!value) return EMPTY_PLAN
  const parts = value.split('|')
  if (parts[0] === 'v2') {
    const income = Number(parts[1])
    if (!Number.isFinite(income)) return EMPTY_PLAN
    const groups = parts.slice(2).map((g) => {
      const i = g.indexOf('=')
      return i < 0 ? null : { name: cleanName(g.slice(0, i), GROUP_NAME_MAX), items: parseItems(g.slice(i + 1)) }
    })
    return capped(income, groups.filter((g): g is PlanGroup => g !== null))
  }
  // v1.8.3 的老格式：固定两组「分配」「再分配」，空着的组不要（新规矩：组由用户自己建）
  const [inc, a = '', b = ''] = parts
  const income = Number(inc)
  if (!Number.isFinite(income)) return EMPTY_PLAN
  const legacy = [
    { name: '分配', items: parseItems(a) },
    { name: '再分配', items: parseItems(b) },
  ].filter((g) => g.items.length)
  return capped(income, legacy)
}

export function serializePlan(p: SalaryPlan): string {
  const items = (xs: PlanItem[]) => xs.map((x) => `${cleanName(x.name)}:${clampCents(x.cents)}`).join(',')
  return ['v2', String(clampCents(p.income)), ...p.groups.map((g) => `${cleanName(g.name, GROUP_NAME_MAX)}=${items(g.items)}`)].join('|')
}

export function itemCount(p: SalaryPlan): number {
  return p.groups.reduce((n, g) => n + g.items.length, 0)
}

export interface PlanRun {
  /** 每组每一项减完还剩多少 */
  lefts: number[][]
  /** 每组末尾剩余（= 下一组从这个数开始） */
  ends: number[]
  /** 最终剩余 */
  final: number
}

/** 一项一项减：剩余 = 上一行剩余 − 这一项；没有组时最终剩余 = 到手 */
export function runPlan(p: SalaryPlan): PlanRun {
  let left = p.income
  const ends: number[] = []
  const lefts = p.groups.map((g) => {
    const xs = g.items.map((x) => (left -= x.cents))
    ends.push(left)
    return xs
  })
  return { lefts, ends, final: left }
}

export function isEmptyPlan(p: SalaryPlan): boolean {
  return p.income === 0 && p.groups.length === 0
}

/** 整数元不带小数（和 Excel 那张一样），有角分才写两位；负数带「-」 */
export function planYuan(cents: number): string {
  const abs = Math.abs(cents)
  const body = abs % 100 === 0 ? (abs / 100).toLocaleString('en-US') : fmtYuan(abs)
  return cents < 0 ? `-${body}` : body
}

/**
 * 「到手 + 加回来的」这一整条怎么分：扣掉的每一项一段，最后剩下的一段（页面顶上那条横条用）。
 * 合计 ≤ 0 或最后是负的（分超了）时只按扣掉的比例画，剩余一段为 0。
 */
export function planShares(p: SalaryPlan): { name: string; cents: number; ratio: number; rest?: true }[] {
  const items = p.groups.flatMap((g) => g.items)
  const pool = p.income + items.filter((x) => x.cents < 0).reduce((s, x) => s - x.cents, 0)
  const spent = items.filter((x) => x.cents > 0)
  const rest = Math.max(0, runPlan(p).final)
  const base = Math.max(pool, spent.reduce((s, x) => s + x.cents, 0) + rest, 1)
  return [...spent.map((x) => ({ name: x.name, cents: x.cents, ratio: x.cents / base })), { name: '剩余', cents: rest, ratio: rest / base, rest: true as const }]
}
