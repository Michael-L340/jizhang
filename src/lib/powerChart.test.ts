import * as echarts from 'echarts/core'
import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, TooltipComponent } from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import { describe, expect, it } from 'vitest'
import { dayCol, usageOption, type UsageCol } from './powerChart'

echarts.use([BarChart, LineChart, GridComponent, TooltipComponent, SVGRenderer])

function render(option: object): string {
  const c = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 311, height: 180 })
  try {
    c.setOption({ animation: false, ...option })
    return c.renderToSVGString()
  } finally {
    c.dispose()
  }
}

type Opt = { tooltip: { formatter: (ps: { dataIndex: number }[]) => string }; series: { label?: { formatter: (p: { dataIndex: number }) => string } }[] }
const A = { name: 'A室', color: '#2f6fed' }
const B = { name: 'B<室>', color: '#c8893a' }
const cols: UsageCol[] = [
  { ...dayCol('2026-12-08'), parts: [{ used: 720, full: true, cost: 477, note: null }, { used: 377, full: true, cost: 250, note: '开了空调<b>' }] },
  { ...dayCol('2026-12-09'), parts: [{ used: 917, full: true, cost: 608, note: null }, { used: null, full: false, cost: null, note: null }] },
]

describe('每天用了多少度（按天记）', () => {
  it('两块表：提示框分开写、带钱和备注、再写合计；名字和备注过 esc', () => {
    // 变异：提示框不过 esc → 「<b>」原样进去，红；合计漏写，红
    const o = usageOption(cols, [A, B], 1200, '日均合计', '再点一下改这天') as unknown as Opt
    const tip = o.tooltip.formatter([{ dataIndex: 0 }])
    expect(tip).toMatch(/^12月8日 周二<br\/>/)
    expect(tip).toContain('A室 7.20 度 · ¥4.77')
    expect(tip).toContain('B&lt;室&gt; 3.77 度 · ¥2.50')
    expect(tip).toContain('备注：开了空调&lt;b&gt;')
    expect(tip).toContain('合计 10.97 度 · ¥7.27')
    expect(tip).toContain('再点一下改这天')
    expect(o.tooltip.formatter([{ dataIndex: 1 }])).toContain('没记')
    // 有备注的那一格最上面那段（B室）顶上一个点，A室那段不重复画
    expect(o.series[1].label!.formatter({ dataIndex: 0 })).toBe('●')
    expect(o.series[0].label!.formatter({ dataIndex: 0 })).toBe('')
    expect(render(o)).toContain('<svg')
  })
  it('一块表：不写名字、不写合计；没记的那天写「这天没记」', () => {
    const one = cols.map((c) => ({ ...c, parts: [c.parts[1]] }))
    const o = usageOption(one, [B], null, '') as unknown as Opt
    expect(o.tooltip.formatter([{ dataIndex: 0 }])).not.toContain('合计')
    expect(o.tooltip.formatter([{ dataIndex: 0 }])).toContain('<b>3.77 度</b> · ¥2.50')
    expect(o.tooltip.formatter([{ dataIndex: 1 }])).toContain('这天没记')
    expect(render(o)).toContain('<svg')
  })
})
