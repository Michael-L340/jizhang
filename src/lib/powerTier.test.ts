import { describe, expect, it } from 'vitest'
import { costBetween, monthCost, tierCost, tierCostBetween, tierOf } from './powerTier'

describe('深圳居民阶梯', () => {
  it('非夏季 450 度 = 200×一档 + 200×二档 + 50×三档（不是 450 度全按三档）', () => {
    // 变异：rawCost 整月按到达的那一档算 → 450×96.29 ≈ 43329，红
    expect(tierCost(45000, 1)).toBe(Math.round(200 * 66.286875 + 200 * 71.286875 + 50 * 96.286875))
  })
  it('夏季（5–10 月）分界是 260 / 600 度', () => {
    // 变异：夏季也用 200 / 400 → 多出 60 度按二档，红
    expect(tierCost(30000, 7)).toBe(Math.round(260 * 66.286875 + 40 * 71.286875))
    expect(tierCost(30000, 4)).toBe(Math.round(200 * 66.286875 + 100 * 71.286875))
    expect(tierCost(30000, 11)).toBe(tierCost(30000, 4))
  })
  it('每天的钱加起来 ≈ 整月（各自四舍五入，差不过天数分），跨档那天按新档', () => {
    for (const month of [1, 7]) {
      let acc = 0
      let sum = 0
      const days = [523, 812, 690, 1544, 2001, 733, 4120, 950, 15000, 8800, 30000, 12345]
      for (const d of days) {
        sum += tierCostBetween(acc, acc + d, month)
        acc += d
      }
      expect(Math.abs(sum - tierCost(acc, month))).toBeLessThanOrEqual(days.length)
    }
    // 199 → 201 度：1 度一档 + 1 度二档
    expect(tierCostBetween(19900, 20100, 12)).toBe(Math.round(66.286875 + 71.286875))
  })
  it('档位和还差几度进下一档', () => {
    expect(tierOf(15000, 12)).toEqual({ tier: 1, toNext: 5000 })
    expect(tierOf(20000, 12)).toEqual({ tier: 1, toNext: 0 })
    expect(tierOf(20001, 12)).toEqual({ tier: 2, toNext: 19999 })
    expect(tierOf(60001, 6)).toEqual({ tier: 3, toNext: null })
  })
  it('固定单价：元/度 × 度；没填电价 = null', () => {
    expect(monthCost({ kind: 'flat', price: 0.68 }, 10000, 12)).toBe(6800)
    expect(monthCost({ kind: 'flat', price: null }, 10000, 12)).toBeNull()
    expect(costBetween({ kind: 'flat', price: 0.5 }, 100, 300, 12)).toBe(100)
  })
})
