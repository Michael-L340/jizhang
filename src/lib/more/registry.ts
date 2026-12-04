// 进阶分析页的全部图（两批共二十张）：key → 标题 + 怎么算。页面和「自定义」弹层都从这里取，不自己列清单。
//
// 标题在这里写一份静态的，是给「自定义」弹层用的：弹层要列出全部二十张，
// 但没打开的图不该为了拿个标题把整本账算一遍。registry.test.ts 守着它和各图自己吐出来的 title 一致。
import type { ColorOf } from './acctcolor'
import { assetsChart } from './assets'
import { bigticket } from './bigticket'
import { calendar } from './calendar'
import { creditChart } from './credit'
import { creditPlanChart } from './creditplan'
import { delay } from './delay'
import { delta } from './delta'
import { engel } from './engel'
import { fixedChart } from './fixed'
import { habits } from './habits'
import { histogram } from './histogram'
import type { MoreKey } from './layout'
import { places } from './places'
import { positionChart } from './position'
import { race } from './race'
import { radarChart } from './radar'
import { sankeyChart } from './sankey'
import { saving } from './saving'
import { treemap } from './treemap'
import type { MoreChart, MoreInput } from './types'
import { waterfall } from './waterfall'
import { weekhour } from './weekhour'

export interface BuildCtx {
  /** 整张图的宽度（px）= 卡片内宽。纯函数量不到屏幕，页面传进来 */
  chartWidth: number
  /** 图里 x 轴能用的宽度（px）：卡片内宽减去 y 轴那列数字 */
  axisWidth: number
  /**
   * 账户名 → 品牌色（按账户分色的「资产结构变化」「白条未来负担」用）。
   * 品牌色在 components/AccountIcon 的 accountColor 里，lib 不许往上 import components，由页面传进来；
   * 不传（测试）就用 palette.CHART 起的同色系。
   */
  colorOf?: ColorOf
}

export interface MoreEntry {
  title: string
  /**
   * 「自定义」弹层里标题下那行 11px 小字：一句话说这张图画的是什么（「大类→二级，面积=金额」）。
   * 二十行只有标题分不清哪张是哪张（审阅 #9）。要短，手机上一行放得下（registry.test.ts 量着宽度）；
   * 这一页外页面下照常打开，也不许出现「隐」「外页面」「外面」（同一个测试守着）。
   */
  desc: string
  /**
   * 顶上两个控件里，这张图跟着哪个走：
   *   'range' = 时间段按钮（近一年、本月……）；'month' = 只看月份选择器（那个月，或到那个月为止的 12 个月）；
   *   'now'   = 两个都不管，永远从今天往后看（白条未来负担：还没到期的账，和翻到哪个月、选哪段时间都没关系）。
   * 页面据此决定要不要显示时间段按钮；registry.test.ts 守着它和各图标题旁的区间真的一致。
   */
  scope: 'range' | 'month' | 'now'
  build: (inp: MoreInput, ctx: BuildCtx) => MoreChart
}

/**
 * Record 而不是数组：漏登记一张，类型检查直接报错。
 * 标题不写「本月」「这个月」「五大类」：翻到 8 月、或者加了第六个一级分类时文不对题；月份写在标题旁的区间里。
 */
export const MORE_CHARTS: Record<MoreKey, MoreEntry> = {
  calendar: { title: '消费日历', desc: '每日支出，颜色越深金额越高', scope: 'month', build: (i, c) => calendar(i, c.chartWidth) },
  sankey: { title: '资金流向', desc: '支出从各账户流向各分类', scope: 'range', build: (i) => sankeyChart(i) },
  race: { title: '累计支出对比上月', desc: '按日累计，与上月同期对比', scope: 'month', build: (i) => race(i) },
  waterfall: { title: '收支结余', desc: '收入逐项扣除支出后的结余', scope: 'month', build: (i, c) => waterfall(i, c.axisWidth) },
  saving: { title: '月度储蓄率', desc: '每月结余占收入的比例', scope: 'month', build: (i) => saving(i) },
  radar: { title: '支出大类对比', desc: '所选月份与上月各大类对比', scope: 'month', build: (i) => radarChart(i) },
  credit: { title: '白条', desc: '每月末白条欠款', scope: 'range', build: (i, c) => creditChart(i, c.axisWidth) },
  weekhour: { title: '消费时段分布', desc: '按星期与时段统计支出', scope: 'range', build: (i) => weekhour(i) },
  histogram: { title: '单笔金额分布', desc: '按金额分档统计笔数', scope: 'range', build: (i) => histogram(i) },
  habits: { title: '记账习惯', desc: '连续记账天数、日均笔数', scope: 'range', build: (i) => habits(i) },
  // ---- 第二批（默认都不显示） ----
  treemap: { title: '支出版图', desc: '大类→二级，面积=金额', scope: 'range', build: (i) => treemap(i) },
  delta: { title: '环比涨跌榜', desc: '较上月增减最多的分类', scope: 'month', build: (i, c) => delta(i, c.chartWidth) },
  position: { title: '历史同期对比', desc: '所选月份与前12个月同期对比', scope: 'month', build: (i) => positionChart(i) },
  fixed: { title: '固定开销', desc: '每月固定出现、金额相近的开销', scope: 'month', build: (i) => fixedChart(i) },
  // 找不到名字像吃饭的分类时，卡片上的标题会换成「<花得最多的那一类>占多少」；这里是「自定义」里列的那个
  engel: { title: '餐饮占比', desc: '每月餐饮支出占比', scope: 'month', build: (i, c) => engel(i, c.axisWidth) },
  bigticket: { title: '大额消费', desc: '500元以上的单笔，圈越大金额越高', scope: 'range', build: (i, c) => bigticket(i, c.chartWidth) },
  places: { title: '备注高频词', desc: '统计支出备注中的词频', scope: 'range', build: (i) => places(i) },
  assets: { title: '资产结构变化', desc: '各资产账户月末余额堆叠', scope: 'range', build: (i, c) => assetsChart(i, { axisWidth: c.axisWidth, chartWidth: c.chartWidth, colorOf: c.colorOf }) },
  creditplan: { title: '白条未来负担', desc: '未来12个月每月白条应还', scope: 'now', build: (i, c) => creditPlanChart(i, { axisWidth: c.axisWidth, chartWidth: c.chartWidth, colorOf: c.colorOf }) },
  delay: { title: '补记延迟', desc: '消费到记账的间隔', scope: 'range', build: (i) => delay(i) },
}

/**
 * 顶上时间段按钮旁那句话：现在打开的图里，哪几张跟着它走。null = 一张都没有（按钮换了也没图会变）。
 * 原来写的是「不按月份的图，按这段时间算」，用户得自己猜哪张是「不按月份的图」。
 */
export function rangeHint(keys: readonly MoreKey[]): string | null {
  const titles = keys.filter((k) => MORE_CHARTS[k].scope === 'range').map((k) => `「${MORE_CHARTS[k].title}」`)
  if (!titles.length) return null
  return `${titles.length <= 2 ? titles.join('') : `${titles[0]}等${titles.length}张图`}按所选时段统计`
}

/**
 * 这张图怎么接「点一下看明细、再点一下看流水」（components/Chart.tsx 的两种两下点法）：
 *   'axis' = 有直角坐标（xAxis）的：点绘图区任意位置按最近的类目下标算，折线上比点中圆点好点得多。
 *            类目轴在哪边取哪边（lib/tap.ts 的 categoryAxisOf）：横着的条形图（环比涨跌榜）取的是 y 的下标；
 *   'item' = 没有直角坐标的（日历）：得点中某个格子。Chart 的 onAxisClick 靠
 *            containPixel({ gridIndex: 0 }) 判断，没有 grid 的图永远不会触发，所以要走另一条；
 *   null   = 没有 onPoint，或者没有图（只有数字 / 空状态）：不接点击。
 */
export function pointMode(c: MoreChart): 'axis' | 'item' | null {
  if (!c.onPoint || !c.option || c.empty) return null
  return 'xAxis' in c.option ? 'axis' : 'item'
}

/**
 * 算一张图。某一张图的算法出了错，只让那一张卡说「出错了」，别的卡照常——
 * 不然整页掉进页面级的 ErrorBoundary，别的好好的图跟着一起看不见。
 */
export function buildSafely(k: MoreKey, inp: MoreInput, ctx: BuildCtx): MoreChart {
  try {
    return MORE_CHARTS[k].build(inp, ctx)
  } catch (e) {
    console.error(`进阶分析「${k}」算不出来`, e)
    return { key: k, title: MORE_CHARTS[k].title, note: '', option: null, empty: '此图计算出错' }
  }
}
