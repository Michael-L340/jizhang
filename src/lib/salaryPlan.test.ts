import { describe, expect, it } from 'vitest'
import { CENTS_MAX, cleanName, EMPTY_PLAN, MAX_ITEMS, NAME_MAX, parsePlan, planShares, planYuan, runPlan, serializePlan, type SalaryPlan } from './salaryPlan'
import { validateImport } from './validate'
import { SALARY_PREF, prefRow } from './prefs'

// 用户 2026-12-14 拿来的 Excel：到手 6487 → 日常 2100 → 会展湾 -1950 → 存钱（工行）3000 → 剩 3337 → 再分配两笔各 1000 → 最终剩余 1337
const USER: SalaryPlan = {
  income: 648700,
  first: [
    { name: '日常', cents: 210000 },
    { name: '会展湾', cents: -195000 },
    { name: '存钱（工行）', cents: 300000 },
  ],
  second: [
    { name: '招商银行自留', cents: 100000 },
    { name: '再存钱（工行）', cents: 100000 },
  ],
}

describe('收入分配方案', () => {
  it('和用户那张 Excel 每一行的「剩余」一样', () => {
    const r = runPlan(USER)
    expect(r.first).toEqual([438700, 633700, 333700])
    expect(r.mid).toBe(333700)
    expect(r.second).toEqual([233700, 133700])
    expect(r.final).toBe(133700)
    expect(planYuan(r.final)).toBe('1,337')
    expect(planYuan(-195000)).toBe('-1,950')
    expect(planYuan(12345)).toBe('123.45')
  })

  it('存了再读回来一样（负数、角分都在），没有 / 坏的 = 空单子', () => {
    const p = { ...USER, income: 648750 }
    expect(parsePlan(serializePlan(p))).toEqual(p)
    expect(parsePlan(undefined)).toEqual(EMPTY_PLAN)
    expect(parsePlan('')).toEqual(EMPTY_PLAN)
    expect(parsePlan('abc|x:1')).toEqual(EMPTY_PLAN)
    // 一项坏了只丢那一项
    expect(parsePlan('100|a:1,b:xx,c:3|').first.map((x) => x.name)).toEqual(['a', 'c'])
  })

  it('名字里的分隔符去掉、截到上限，不会把别的项拆坏', () => {
    expect(cleanName(' a|b:c,d ')).toBe('abcd')
    expect([...cleanName('一二三四五六七八九十')].length).toBe(NAME_MAX)
    const p: SalaryPlan = { income: 1, first: [{ name: 'x|y:z,w', cents: 5 }], second: [{ name: 'q', cents: 2 }] }
    expect(parsePlan(serializePlan(p))).toEqual({ income: 1, first: [{ name: 'xyzw', cents: 5 }], second: [{ name: 'q', cents: 2 }] })
  })

  it('最满的单子也放得进参数表那一行（value ≤ 200 字，备份校验照样收）', () => {
    const big = { name: '一二三四五六七八', cents: -CENTS_MAX }
    const half = MAX_ITEMS / 2
    const p: SalaryPlan = { income: -CENTS_MAX, first: Array(half).fill(big), second: Array(MAX_ITEMS - half).fill(big) }
    const v = serializePlan(p)
    expect([...v].length).toBeLessThanOrEqual(200)
    const snap = validateImport({ accounts: [], categories: [], transactions: [], prefs: [prefRow(SALARY_PREF.id, SALARY_PREF.key, v, '2026-12-14T00:00:00.000Z')] })
    expect(parsePlan(snap.prefs[0].value)).toEqual(p)
    // 超了的数压到上限，不会撑破
    expect(parsePlan(serializePlan({ income: 1e12, first: [], second: [] })).income).toBe(CENTS_MAX)
  })

  it('读回来超过上限的条数截掉（别的版本写多了也不会撑破页面）', () => {
    const many = Array.from({ length: 6 }, (_, i) => `n${i}:${i}`).join(',')
    const p = parsePlan(`0|${many}|${many}`)
    expect(p.first.length + p.second.length).toBe(MAX_ITEMS)
  })

  it('横条：扣掉的各段 + 剩余 = 到手 + 加回的，比例加起来是 1；分超了剩余那段是 0', () => {
    const s = planShares(USER)
    const pool = 648700 + 195000
    expect(s.reduce((a, x) => a + x.cents, 0)).toBe(pool)
    expect(s.reduce((a, x) => a + x.ratio, 0)).toBeCloseTo(1, 10)
    expect(s.at(-1)).toMatchObject({ rest: true, cents: 133700 })
    expect(s.some((x) => x.cents < 0)).toBe(false)
    const over = planShares({ income: 1000, first: [{ name: 'a', cents: 3000 }], second: [] })
    expect(over.at(-1)!.cents).toBe(0)
    expect(over.reduce((a, x) => a + x.ratio, 0)).toBeLessThanOrEqual(1)
  })
})
