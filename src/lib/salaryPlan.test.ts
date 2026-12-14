import { describe, expect, it } from 'vitest'
import { CENTS_MAX, cleanName, EMPTY_PLAN, GROUP_NAME_MAX, MAX_GROUPS, MAX_ITEMS, NAME_MAX, itemCount, parsePlan, planShares, planYuan, runPlan, serializePlan, type SalaryPlan } from './salaryPlan'
import { validateImport } from './validate'
import { SALARY_PREF, prefRow } from './prefs'

// 用户 2026-12-14 拿来的 Excel：到手 6487 → 日常 2100 → 会展湾 -1950 → 存钱（工行）3000 → 剩 3337 → 再分配两笔各 1000 → 最终剩余 1337
const USER: SalaryPlan = {
  income: 648700,
  groups: [
    {
      name: '分配',
      items: [
        { name: '日常', cents: 210000 },
        { name: '会展湾', cents: -195000 },
        { name: '存钱（工行）', cents: 300000 },
      ],
    },
    {
      name: '再分配',
      items: [
        { name: '招商银行自留', cents: 100000 },
        { name: '再存钱（工行）', cents: 100000 },
      ],
    },
  ],
}

describe('收入分配方案', () => {
  it('和用户那张 Excel 每一行的「剩余」一样；下一个分配从上一个的剩余接着扣', () => {
    const r = runPlan(USER)
    expect(r.lefts).toEqual([
      [438700, 633700, 333700],
      [233700, 133700],
    ])
    expect(r.ends).toEqual([333700, 133700])
    expect(r.final).toBe(133700)
    expect(planYuan(r.final)).toBe('1,337')
    expect(planYuan(-195000)).toBe('-1,950')
    expect(planYuan(12345)).toBe('123.45')
  })

  it('一开始没有分配：最终剩余 = 到手；建了空的分配，剩余照样是上一个的数', () => {
    expect(runPlan({ income: 500, groups: [] })).toEqual({ lefts: [], ends: [], final: 500 })
    const r = runPlan({ income: 500, groups: [{ name: 'a', items: [{ name: 'x', cents: 100 }] }, { name: 'b', items: [] }] })
    expect(r.ends).toEqual([400, 400])
    expect(r.final).toBe(400)
  })

  it('存了再读回来一样（组名、负数、角分、空的组都在），没有 / 坏的 = 空单子', () => {
    const p: SalaryPlan = { ...USER, income: 648750, groups: [...USER.groups, { name: '备用', items: [] }] }
    expect(parsePlan(serializePlan(p))).toEqual(p)
    expect(parsePlan(undefined)).toEqual(EMPTY_PLAN)
    expect(parsePlan('')).toEqual(EMPTY_PLAN)
    expect(parsePlan('abc|x:1')).toEqual(EMPTY_PLAN)
    expect(parsePlan('v2|abc|a=x:1')).toEqual(EMPTY_PLAN)
    // 一项坏了只丢那一项
    expect(parsePlan('v2|100|g=a:1,b:xx,c:3').groups[0].items.map((x) => x.name)).toEqual(['a', 'c'])
  })

  it('v1.8.3 存的老格式读成「分配」「再分配」两组，空着的组不要', () => {
    expect(parsePlan('648700|日常:210000,会展湾:-195000,存钱（工行）:300000|招商银行自留:100000,再存钱（工行）:100000')).toEqual(USER)
    expect(parsePlan('648700|日常:210000|')).toEqual({ income: 648700, groups: [{ name: '分配', items: [{ name: '日常', cents: 210000 }] }] })
    expect(parsePlan('648700||')).toEqual({ income: 648700, groups: [] })
    expect(parsePlan('0||')).toEqual(EMPTY_PLAN)
  })

  it('名字里的分隔符去掉、截到上限，不会把别的项、别的组拆坏', () => {
    expect(cleanName(' a|b:c,d=e ')).toBe('abcde')
    expect([...cleanName('一二三四五六七八九十')].length).toBe(NAME_MAX)
    expect([...cleanName('一二三四五六七八九十', GROUP_NAME_MAX)].length).toBe(GROUP_NAME_MAX)
    const p: SalaryPlan = { income: 1, groups: [{ name: 'g|=1', items: [{ name: 'x|y:z,w=v', cents: 5 }] }, { name: 'h', items: [{ name: 'q', cents: 2 }] }] }
    expect(parsePlan(serializePlan(p))).toEqual({ income: 1, groups: [{ name: 'g1', items: [{ name: 'xyzwv', cents: 5 }] }, { name: 'h', items: [{ name: 'q', cents: 2 }] }] })
  })

  it('最满的单子也放得进参数表那一行（value ≤ 200 字，备份校验照样收）', () => {
    const big = { name: '一二三四五六七八', cents: -CENTS_MAX }
    const groups = Array.from({ length: MAX_GROUPS }, (_, i) => ({ name: '一二三四五六', items: Array(i === 0 ? MAX_ITEMS - (MAX_GROUPS - 1) : 1).fill(big) }))
    const p: SalaryPlan = { income: -CENTS_MAX, groups }
    expect(itemCount(p)).toBe(MAX_ITEMS)
    const v = serializePlan(p)
    expect([...v].length).toBeLessThanOrEqual(200)
    const snap = validateImport({ accounts: [], categories: [], transactions: [], prefs: [prefRow(SALARY_PREF.id, SALARY_PREF.key, v, '2026-12-14T00:00:00.000Z')] })
    expect(parsePlan(snap.prefs[0].value)).toEqual(p)
    // 超了的数压到上限，不会撑破
    expect(parsePlan(serializePlan({ income: 1e12, groups: [] })).income).toBe(CENTS_MAX)
  })

  it('读回来超过上限的组数、条数截掉（别的版本写多了也不会撑破页面）', () => {
    const many = Array.from({ length: 6 }, (_, i) => `n${i}:${i}`).join(',')
    const p = parsePlan(`v2|0|a=${many}|b=${many}|c=${many}|d=x:1`)
    expect(p.groups.length).toBe(MAX_GROUPS)
    expect(itemCount(p)).toBe(MAX_ITEMS)
  })

  it('横条：扣掉的各段 + 剩余 = 到手 + 加回的，比例加起来是 1；分超了剩余那段是 0', () => {
    const s = planShares(USER)
    expect(s.reduce((a, x) => a + x.cents, 0)).toBe(648700 + 195000)
    expect(s.reduce((a, x) => a + x.ratio, 0)).toBeCloseTo(1, 10)
    expect(s.at(-1)).toMatchObject({ rest: true, cents: 133700 })
    expect(s.some((x) => x.cents < 0)).toBe(false)
    const over = planShares({ income: 1000, groups: [{ name: 'g', items: [{ name: 'a', cents: 3000 }] }] })
    expect(over.at(-1)!.cents).toBe(0)
    expect(over.reduce((a, x) => a + x.ratio, 0)).toBeLessThanOrEqual(1)
  })
})
