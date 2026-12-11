import { describe, expect, it } from 'vitest'
import { homeDaily, dayBuckets, dayCost, dayIdFor, dayMap, daysRange, dayWeekdays, DEFAULT_METERS, monthStat, nextEntryDay, nextMeterNo, parseKwh, parseMeters, serializeMeters, type MeterSpec } from './powerDays'
import { tierCost } from './powerTier'
import type { MeterDay } from '../types'

const rows = (meter: number, xs: [string, number][]): MeterDay[] => xs.map(([day, kwh]) => ({ id: dayIdFor(meter, day), meter, day, centi_kwh: Math.round(kwh * 100), note: null, created_at: '2026-12-11T00:00:00Z' }))
const SZ = { kind: 'sz' } as const

describe('电表清单（参数 power.meters）', () => {
  it('存进去再读出来一样；不超过 200 字', () => {
    const ms: MeterSpec[] = [
      { no: 1, name: 'A室', pricing: { kind: 'sz' } },
      { no: 2, name: 'B室', pricing: { kind: 'flat', price: 0.68 } },
      { no: 3, name: '六个字的名字', pricing: { kind: 'flat', price: null } },
      { no: 4, name: '六个字的名字', pricing: { kind: 'flat', price: 12.3456 } },
    ]
    expect(parseMeters(serializeMeters(ms))).toEqual(ms)
    expect([...serializeMeters(ms)].length).toBeLessThanOrEqual(200)
  })
  it('没设过、坏了、编号重复、名字空的都按默认那一块', () => {
    for (const v of [undefined, '', 'x', '[]', '[{"n":1,"name":"","p":"sz"}]', '[{"n":1,"name":"A","p":"sz"},{"n":1,"name":"B","p":"sz"}]', '[{"n":0,"name":"A","p":"sz"}]', '[{"n":1,"name":"A","p":-1}]']) {
      expect(parseMeters(v)).toEqual(DEFAULT_METERS)
    }
  })
  it('新表的编号比用过的都大（删掉的不复用）', () => {
    expect(nextMeterNo([{ no: 1, name: 'A', pricing: SZ }], [1, 3])).toBe(4)
  })
})

describe('按天记', () => {
  it('id 由表 + 日期推出，是合法的 uuid', () => {
    expect(dayIdFor(2, '2026-12-09')).toBe('6d646179-0002-4000-8000-000020261209')
    expect(dayIdFor(2, '2026-12-09')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(dayIdFor(1, '2026-12-09')).not.toBe(dayIdFor(2, '2026-12-09'))
  })
  it('只认这块表的记录', () => {
    const m = dayMap([...rows(1, [['2026-12-01', 3.74]]), ...rows(2, [['2026-12-01', 0.86]])], 2)
    expect([...m]).toEqual([['2026-12-01', 86]])
  })
  it('用户 12 月的真账：A室 60.94 度 ¥40.40、B室 23.73 度 ¥15.73', () => {
    const a = dayMap(rows(1, [['2026-12-01', 3.74], ['2026-12-02', 4.07], ['2026-12-03', 3.92], ['2026-12-04', 4.92], ['2026-12-05', 9.81], ['2026-12-06', 11.5], ['2026-12-07', 6.61], ['2026-12-08', 7.2], ['2026-12-09', 9.17]]), 1)
    const b = dayMap(rows(2, [['2026-12-01', 0.86], ['2026-12-02', 0.87], ['2026-12-03', 0.88], ['2026-12-04', 2.08], ['2026-12-05', 4.41], ['2026-12-06', 5.27], ['2026-12-07', 2.55], ['2026-12-08', 3.77], ['2026-12-09', 3.04]]), 2)
    expect(monthStat(a, SZ, '2026-12-11', 14)).toMatchObject({ used: 6094, cost: 4040 })
    expect(monthStat(b, SZ, '2026-12-11', 14)).toMatchObject({ used: 2373, cost: 1573 })
  })
  it('一个月每天的钱加起来 ≈ 整月按阶梯算（跨档那天按新档）', () => {
    const xs: [string, number][] = []
    for (let d = 1; d <= 31; d++) xs.push([`2026-12-${String(d).padStart(2, '0')}`, 5 + (d % 9) * 1.37])
    const m = dayMap(rows(1, xs), 1)
    const sum = xs.reduce((a, [day]) => a + (dayCost(m, SZ, day) ?? 0), 0)
    const st = monthStat(m, SZ, '2026-12-31', 14)
    expect(st.used).toBeGreaterThan(20000) // 跨进了二档
    expect(Math.abs(sum - tierCost(st.used, 12))).toBeLessThanOrEqual(31)
  })
  it('预计只补最后记的那天往后的日子，以前漏记的不补', () => {
    // 变异：把漏掉的 12/3 也按日均补 → 多 1000，红
    const m = dayMap(rows(1, [['2026-12-01', 10], ['2026-12-02', 10], ['2026-12-04', 10]]), 1)
    const r = monthStat(m, SZ, '2026-12-07', 14)
    expect(r.used).toBe(3000)
    expect(r.projected).toBe(3000 + 1000 * 27)
  })
  it('记一笔默认：上次记到的后一天；没记过或记到了昨天就是昨天', () => {
    const m = dayMap(rows(1, [['2026-12-09', 1]]), 1)
    expect(nextEntryDay(m, '2026-12-11')).toBe('2026-12-10')
    expect(nextEntryDay(new Map(), '2026-12-11')).toBe('2026-12-10')
    expect(nextEntryDay(dayMap(rows(1, [['2026-12-10', 1]]), 1), '2026-12-11')).toBe('2026-12-10')
  })
  it('画图：记了的天盖满，没记的空；周 / 月分段', () => {
    const m = dayMap(rows(1, [['2026-12-01', 10], ['2026-12-02', 10]]), 1)
    expect(daysRange(m, '2026-12-01', '2026-12-03').map((d) => d.coveredHours)).toEqual([24, 24, 0])
    const b = dayBuckets(m, 'month', '2026-12-05', 3)
    expect(b.map((x) => [x.from, x.to, x.used])).toEqual([['2026-12-01', '2026-12-31', 2000]])
    expect(b[0].coveredHours < b[0].spanHours).toBe(true)
    const w = dayBuckets(m, 'week', '2026-12-05', 2)
    expect(w.map((x) => [x.from, x.used])).toEqual([['2026-11-30', 2000]])
  })
  it('一周里哪天：按星期几平均，今天不算', () => {
    const m = dayMap(rows(1, [['2026-12-07', 6], ['2026-11-30', 4], ['2026-12-11', 99]]), 1) // 两个周一 + 今天
    const w = dayWeekdays(m, '2026-12-11', 4)
    expect(w[0]).toEqual({ dow: 1, perDay: 500, days: 2 })
    expect(w[4].perDay).toBeNull()
  })
  it('填的数：最多两位小数，不收负数', () => {
    expect(parseKwh('9.17')).toBe(917)
    expect(parseKwh(' 11.5 ')).toBe(1150)
    expect(parseKwh('9.175')).toBeNull()
    expect(parseKwh('-1')).toBeNull()
    expect(parseKwh('')).toBeNull()
  })
})

describe('首页那一行', () => {
  it('几块表的日均加起来；一天都没记的表不算；都没有 = null', () => {
    const ms: MeterSpec[] = [
      { no: 1, name: 'A室', pricing: SZ },
      { no: 2, name: 'B室', pricing: SZ },
      { no: 3, name: 'C', pricing: SZ },
    ]
    const rs = [...rows(1, [['2026-12-09', 10], ['2026-12-10', 6]]), ...rows(2, [['2026-12-10', 2]])]
    expect(homeDaily(rs, ms, '2026-12-11', 14)).toEqual({ avg: 1000, days: 2 })
    expect(homeDaily([], ms, '2026-12-11', 14)).toBeNull()
  })
})
