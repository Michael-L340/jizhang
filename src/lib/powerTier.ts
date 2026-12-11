// 电费怎么算（2026-12-11，用户：「我们先用深圳市居民用电测试一下吧」「按档位来的，不是峰谷」）。纯函数。
// 电量全程是 0.01 度（centi），钱是分；阶梯按「一块表一个自然月」算（供电局是一个户号一个抄表周期，App 按自然月估，用户 2026-12-11 说可以）。
// 几块表各算各的阶梯，再加起来（用户：「两个账户……暂定分开来吧」）。

/** 一套阶梯：每月几度以内是一档、二档（再往上是三档），每档每度几分（带小数，算完整月再四舍五入到分） */
export interface TierPlan {
  /** 夏季月份（含两头） */
  summer: readonly [number, number]
  /** 夏季一档、二档的上限（度） */
  summerCaps: readonly [number, number]
  /** 非夏季一档、二档的上限（度） */
  otherCaps: readonly [number, number]
  /** 一、二、三档每度几分 */
  prices: readonly [number, number, number]
}

/**
 * 深圳居民一户一表（深圳市发改委《深圳市居民生活电价价目表》）：65.42 / 70.42 / 95.42 分，不含政府性基金及附加；
 * 加上每度约 0.866875 分的基金及附加 = 账单上的 66.286875 / 71.286875 / 96.286875 分（App 用这一组）。
 * 5–10 月夏季 260 / 600 度，其余 200 / 400 度。低保、五保户减免和「一户多人口」加档不管。
 */
export const SZ_RESIDENT: TierPlan = {
  summer: [5, 10],
  summerCaps: [260, 600],
  otherCaps: [200, 400],
  prices: [66.286875, 71.286875, 96.286875],
}

/** 计价方式：深圳居民阶梯，或固定单价（元/度，没填 = null，只显示度数） */
export type Pricing = { kind: 'sz' } | { kind: 'flat'; price: number | null }

export function isSummer(month: number, plan: TierPlan = SZ_RESIDENT): boolean {
  return month >= plan.summer[0] && month <= plan.summer[1]
}

/** 这个月一档、二档的上限（度） */
export function capsOf(month: number, plan: TierPlan = SZ_RESIDENT): readonly [number, number] {
  return isSummer(month, plan) ? plan.summerCaps : plan.otherCaps
}

/** 这个月用了 centi 要多少钱（分，还没四舍五入）：分段算，450 度 = 200×一档 + 200×二档 + 50×三档 */
function rawCost(centi: number, month: number, plan: TierPlan): number {
  const [c1, c2] = capsOf(month, plan).map((x) => x * 100)
  const u = Math.max(0, centi)
  const a = Math.min(u, c1)
  const b = Math.min(Math.max(u - c1, 0), c2 - c1)
  const c = Math.max(u - c2, 0)
  return (a * plan.prices[0] + b * plan.prices[1] + c * plan.prices[2]) / 100
}

/** 一个月用了 centi 要多少钱（分） */
export function tierCost(centi: number, month: number, plan: TierPlan = SZ_RESIDENT): number {
  return Math.round(rawCost(centi, month, plan))
}

/**
 * 月内一段（本月累计从 from 用到 to）花了多少钱（分）：一天的钱 = 月初到前一天 → 月初到这一天。
 * 这一天正好跨档，跨过去的那几度按新档算。一个月每天的钱加起来和整月按阶梯算最多差天数那么多分（各自四舍五入）。
 */
export function tierCostBetween(from: number, to: number, month: number, plan: TierPlan = SZ_RESIDENT): number {
  return Math.round(rawCost(to, month, plan) - rawCost(from, month, plan))
}

/** 本月累计用到 centi 时在第几档、离下一档还差多少（0.01 度；第三档 = null） */
export function tierOf(centi: number, month: number, plan: TierPlan = SZ_RESIDENT): { tier: 1 | 2 | 3; toNext: number | null } {
  const [c1, c2] = capsOf(month, plan).map((x) => x * 100)
  if (centi <= c1) return { tier: 1, toNext: c1 - centi }
  if (centi <= c2) return { tier: 2, toNext: c2 - centi }
  return { tier: 3, toNext: null }
}

/** 按计价方式算一个月 centi 度多少钱（分）；固定单价没填 = null */
export function monthCost(p: Pricing, centi: number, month: number): number | null {
  if (p.kind === 'sz') return tierCost(centi, month)
  return p.price ? Math.round(centi * p.price) : null
}

/** 月内一段（from → to，本月累计）多少钱（分）；固定单价没填 = null */
export function costBetween(p: Pricing, from: number, to: number, month: number): number | null {
  if (p.kind === 'sz') return tierCostBetween(from, to, month)
  return p.price ? Math.round((to - from) * p.price) : null
}
