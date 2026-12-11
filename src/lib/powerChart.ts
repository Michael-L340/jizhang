// 用电页「每天用了多少度」（2026-12-11 起按天记）：一块表一种颜色，几块表叠成一根柱子；只看一块表就是一种颜色的柱子。纯函数。
// 提示框里每块表分开写（带那天的钱和备注），几块表时再写合计。备注是用户自己写的字，进提示框一律 esc。
import { fmtDateZh } from './date'
import { fmtKwh } from './meter'
import { fmtYuan } from './money'
import { esc } from './more/html'
import { CHART } from './palette'

/** 电表的颜色，按清单里的顺序（第 1 块蓝、第 2 块焦糖、第 3 块绿、第 4 块紫） */
export const METER_COLORS = [CHART.balance, '#c8893a', CHART.income, '#8a6bb8'] as const
export const meterColor = (i: number) => METER_COLORS[i % METER_COLORS.length]

const AXIS = { axisLine: { lineStyle: { color: CHART.axis } }, axisTick: { show: false }, axisLabel: { color: CHART.label, fontSize: 10 } }
const SPLIT = { lineStyle: { color: CHART.axis } }
const md = (ymd: string) => `${Number(ymd.slice(5, 7))}.${Number(ymd.slice(8, 10))}`
const SOFT = (s: string) => `<span style="opacity:.7">${s}</span>`
const HINT = (s: string) => `<span style="opacity:.55;font-size:11px">${s}</span>`
/** 记的数写两位小数（和南网 App 一样） */
const kwh2 = (c: number) => (c / 100).toFixed(2)

export interface UsagePart {
  /** 这一格用了多少（0.01 度）；null = 一天都没记 */
  used: number | null
  /** 记全了没有（周 / 月：每天都记了才算全；日：记了就是全的） */
  full: boolean
  /** 这一格多少钱（分）；不知道 = null */
  cost: number | null
  note: string | null
}

export interface UsageCol {
  key: string
  /** 横轴上的字 */
  label: string
  /** 提示框第一行 */
  title: string
  /** 每块表一项，顺序和 series 一样 */
  parts: UsagePart[]
}

export const dayCol = (date: string) => ({ key: date, label: md(date), title: fmtDateZh(date) })
export const weekCol = (from: string, to: string) => ({ key: from, label: md(from), title: `${md(from)}–${md(to)}` })
export const monthCol = (from: string) => ({ key: from, label: `${Number(from.slice(5, 7))}月`, title: `${Number(from.slice(0, 4))}年${Number(from.slice(5, 7))}月` })

/**
 * avg：画一条虚线（日均 / 几块表日均之和），null = 不画；hint：提示框最底下那行灰字（「再点一下改这天」）
 */
export function usageOption(cols: UsageCol[], series: readonly { name: string; color: string }[], avg: number | null, avgName: string, hint = '') {
  const n = cols.length
  const every = Math.max(1, Math.ceil(n / 6))
  const many = series.length > 1
  const sum = (vs: (number | null)[]) => (vs.every((v) => v === null) ? null : vs.reduce((a: number, v) => a + (v ?? 0), 0))
  return {
    animationDuration: 500,
    grid: { left: 4, right: 8, top: 22, bottom: 0, containLabel: true },
    tooltip: {
      trigger: 'axis',
      confine: true,
      axisPointer: { type: 'shadow' },
      formatter: (ps: { dataIndex: number }[]) => {
        const c = cols[ps[0]?.dataIndex ?? 0]
        if (!c) return ''
        const lines = series.map((s, i) => {
          const p = c.parts[i]
          const who = many ? `<span style="color:${s.color}">●</span> ${esc(s.name)} ` : ''
          if (p.used === null) return `${who}${many ? '没记' : '这天没记'}`
          const v = `${many ? '' : '<b>'}${kwh2(p.used)} 度${many ? '' : '</b>'}${p.cost === null ? '' : ` · ¥${fmtYuan(p.cost)}`}${p.full ? '' : SOFT('（还没记全）')}`
          const note = p.note ? `<br/>${many ? '&nbsp;&nbsp;' : ''}备注：${esc(p.note)}` : ''
          return `${who}${v}${note}`
        })
        const total = many ? sum(c.parts.map((p) => p.used)) : null
        const totalCost = many ? sum(c.parts.map((p) => (p.used === null ? null : p.cost))) : null
        const tail = [
          total === null ? '' : `<b>合计 ${kwh2(total)} 度${totalCost === null ? '' : ` · ¥${fmtYuan(totalCost)}`}</b>`,
          avg === null ? '' : SOFT(`${avgName} ${fmtKwh(avg)} 度`),
          hint ? HINT(hint) : '',
        ].filter(Boolean)
        return [c.title, ...lines, ...tail].join('<br/>')
      },
    },
    xAxis: { type: 'category', data: cols.map((c) => c.label), ...AXIS, axisLabel: { ...AXIS.axisLabel, interval: (i: number) => (n - 1 - i) % every === 0 } },
    yAxis: { type: 'value', name: '度', nameTextStyle: { color: CHART.label, fontSize: 10, align: 'right' }, axisLabel: { color: CHART.label, fontSize: 10 }, splitLine: SPLIT },
    series: [
      ...series.map((s, i) => ({
        name: s.name,
        type: 'bar',
        stack: 'kwh',
        barMaxWidth: 14,
        data: cols.map((c) => {
          const p = c.parts[i]
          // 圆角只给最上面那一段
          const top = c.parts.findLastIndex((q) => q.used) === i
          return { value: p.used === null ? null : Math.round(p.used) / 100, itemStyle: { color: s.color, opacity: p.full ? 1 : 0.4, borderRadius: top ? [3, 3, 0, 0] : 0, borderColor: CHART.gap, borderWidth: many ? 0.5 : 0 } }
        }),
        // 写了备注的那一格，最上面那段的柱顶一个小点
        label: {
          show: true,
          position: 'top',
          distance: 2,
          fontSize: 8,
          color: CHART.brandInk,
          formatter: (p: { dataIndex: number }) => {
            const c = cols[p.dataIndex]
            return c && c.parts.findLastIndex((q) => q.used) === i && c.parts.some((q) => q.note) ? '●' : ''
          },
        },
      })),
      ...(avg === null ? [] : [{ name: avgName, type: 'line', data: cols.map(() => Math.round(avg) / 100), showSymbol: false, silent: true, lineStyle: { color: CHART.brandInk, type: 'dashed', width: 1.5 } }]),
    ],
  }
}
