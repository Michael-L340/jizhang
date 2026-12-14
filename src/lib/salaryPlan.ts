// 收入分配方案（页面名用户定的；代码里叫 salary。账户页最底下的入口 → /salary，用户 2026-12-14 拿自己的 Excel 截图要的）：
// 到手 → 一项一项减（负数 = 加回来）→ 剩余 → 再分配 → 最终剩余。
// 只算，不动账本（用户选的）；到手自己填；只存一份，每月改数。
// 存在参数表 prefs 的一行（SALARY_PREF），两台手机一样。value 上限 200 字，所以用紧凑格式、限条数和名字长度：
//   「到手分|名字:分,名字:分|名字:分」 —— 第二段是「再分配」。名字里的 | : , 存的时候去掉。
// 纯函数，不依赖 store / api。

import { fmtYuan } from './money'

export interface PlanItem {
  name: string
  /** 分，可以是负的（加回来） */
  cents: number
}

export interface SalaryPlan {
  /** 到手，分 */
  income: number
  first: PlanItem[]
  /** 再分配 */
  second: PlanItem[]
}

/** 两段加起来最多几项（200 字的上限：8 ×（8 字 + 冒号 + 10 位数 + 逗号）+ 到手 + 两根竖线 < 200） */
export const MAX_ITEMS = 8
export const NAME_MAX = 8
/** 一个数最多 ±9999999.99 元（9 位数 + 负号） */
export const CENTS_MAX = 999_999_999

export const EMPTY_PLAN: SalaryPlan = { income: 0, first: [], second: [] }

export function cleanName(s: string): string {
  return [...s.replace(/[|:,]/g, '').trim()].slice(0, NAME_MAX).join('')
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

/** 云端那行 → 单子。没有、坏的 = 空单子 */
export function parsePlan(value: string | undefined | null): SalaryPlan {
  if (!value) return EMPTY_PLAN
  const [inc, a = '', b = ''] = value.split('|')
  const income = Number(inc)
  if (!Number.isFinite(income)) return EMPTY_PLAN
  const first = parseItems(a)
  const second = parseItems(b).slice(0, Math.max(0, MAX_ITEMS - first.length))
  return { income: clampCents(income), first: first.slice(0, MAX_ITEMS), second }
}

export function serializePlan(p: SalaryPlan): string {
  const items = (xs: PlanItem[]) => xs.map((x) => `${cleanName(x.name)}:${clampCents(x.cents)}`).join(',')
  return `${clampCents(p.income)}|${items(p.first)}|${items(p.second)}`
}

export interface PlanRun {
  /** 第一段每一项减完还剩多少 */
  first: number[]
  /** 第一段减完（= 再分配从这个数开始） */
  mid: number
  second: number[]
  /** 最终剩余 */
  final: number
}

/** 一项一项减：剩余 = 上一行剩余 − 这一项 */
export function runPlan(p: SalaryPlan): PlanRun {
  let left = p.income
  const first = p.first.map((x) => (left -= x.cents))
  const mid = left
  const second = p.second.map((x) => (left -= x.cents))
  return { first, mid, second, final: left }
}

export function isEmptyPlan(p: SalaryPlan): boolean {
  return p.income === 0 && p.first.length === 0 && p.second.length === 0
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
  const items = [...p.first, ...p.second]
  const pool = p.income + items.filter((x) => x.cents < 0).reduce((s, x) => s - x.cents, 0)
  const spent = items.filter((x) => x.cents > 0)
  const rest = Math.max(0, runPlan(p).final)
  const base = Math.max(pool, spent.reduce((s, x) => s + x.cents, 0) + rest, 1)
  return [...spent.map((x) => ({ name: x.name, cents: x.cents, ratio: x.cents / base })), { name: '剩余', cents: rest, ratio: rest / base, rest: true as const }]
}
