// 一句话里说的时间 → 日期区间（给 fill.ts 核对「这个数是不是这段时间的」）。纯函数。
//   · 「昨天和今天」「10月到12月」并成一段；「和上个月比」「比上个月」说的是比较对象，另外记着；
//   · 「最近几天」「周末」「月初」这类说不准是哪几天的标 loose：有它就把实际日期写出来，不猜。
import type { Range } from './registry'
import { addDays, monthOf, monthRange, shiftMonth } from '../date'

export interface Said extends Range {
  word: string
  at: number
  end: number
  loose?: boolean
  /** 比较对象（「比上个月」），不是这个数的时间 */
  cmp?: boolean
  /** 说的就是某一天（「12月13日」） */
  day?: boolean
  year?: boolean
}

const DIGIT: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 }
const cnDay = (s: string): number => {
  const [a, b] = s.split('十')
  return s.includes('十') ? (a ? DIGIT[a] : 1) * 10 + (b ? DIGIT[b] : 0) : DIGIT[s]
}

/** 全角数字、全角括号、「十二月三日」换成半角和阿拉伯数字，后面只认一种写法 */
export function plainDigits(s: string): string {
  return s
    .replace(/[０-９．％｛｝－]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/(十[一二]?|[一二三四五六七八九])月(?:([一二三]?十[一二三四五六七八九]?|[一二三四五六七八九])([日号]))?/g, (_a, m: string, d?: string, u?: string) => `${DIGIT[m]}月${d ? `${cnDay(d)}${u}` : ''}`)
}

const FIXED = '上上个月|上个月|这个月|本月|上月|当月|今天|昨天|前天|这周|本周|这个星期|上周|上个星期|今年|去年|前年'
const LOOSE = '(?:最近|近|过去|前|上|这|头)(?:两|三|四|五|六|几|半|\\d+)个?(?:月|周|天|年|星期)|最近|这阵子|这段时间|周末|工作日|(?:上周|本周|这周|周|星期)[一二三四五六日天末]|月初|月中|月末|[上中下]旬|年初|年底|[上下]半[年月]'
const TOKEN = new RegExp(`(${LOOSE})|(?:(去年|今年|前年|\\d{4}年)的?)?(\\d{1,2})月(?:份)?(?:(\\d{1,2})[日号]?)?|(\\d{1,2})/(\\d{1,2})|(${FIXED})`, 'g')

export function timesIn(s: string, today: string): Said[] {
  const ym = monthOf(today)
  const y = Number(today.slice(0, 4))
  const mon = (k: string): Range => {
    const r = monthRange(k)
    return { from: r.start, to: r.end }
  }
  const one = (d: string): Range => ({ from: d, to: d })
  const year = (n: number): Range => ({ from: `${n}-01-01`, to: `${n}-12-31` })
  const wk = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7))
  const fixed = (w: string): Range =>
    w === '今天' ? one(today) : w === '昨天' ? one(addDays(today, -1)) : w === '前天' ? one(addDays(today, -2))
    : w === '今年' ? year(y) : w === '去年' ? year(y - 1) : w === '前年' ? year(y - 2)
    : /^(这周|本周|这个星期)$/.test(w) ? { from: wk, to: addDays(wk, 6) } : /^上(周|个星期)$/.test(w) ? { from: addDays(wk, -7), to: addDays(wk, -1) }
    : mon(shiftMonth(ym, w === '上上个月' ? -2 : /^上/.test(w) ? -1 : 0))
  const p2 = (n: number) => String(n).padStart(2, '0')
  const raw: Said[] = []
  for (const m of s.matchAll(TOKEN)) {
    const base = { word: m[0], at: m.index, end: m.index + m[0].length }
    if (m[1]) {
      raw.push({ ...year(y), ...base, loose: true })
      continue
    }
    if (m[7]) {
      raw.push({ ...fixed(m[7]), ...base, day: /天$/.test(m[7]), year: /年$/.test(m[7]) })
      continue
    }
    const mm = Number(m[3] ?? m[5])
    const dd = Number(m[4] ?? m[6] ?? 0)
    if (mm < 1 || mm > 12 || dd > 31) continue
    // 没写年份：取不晚于今天的最近那个月
    const yy = !m[2] ? (mm <= Number(ym.slice(5)) ? y : y - 1) : m[2] === '今年' ? y : m[2] === '去年' ? y - 1 : m[2] === '前年' ? y - 2 : Number(m[2].slice(0, 4))
    const k = `${yy}-${p2(mm)}`
    raw.push(dd ? { ...one(`${k}-${p2(dd)}`), ...base, day: true } : { ...mon(k), ...base })
  }
  const out: Said[] = []
  for (const t of raw) {
    const prev = out[out.length - 1]
    const gap = prev ? s.slice(prev.end, t.at) : ''
    const after = s.slice(t.end)
    const versus = /^\s*(?:同期)?\s*(?:比|相比|对比)/.test(after)
    if (prev && !prev.cmp && !prev.loose && !t.loose && !versus && /^\s*(和|跟|与|、|到|至|-|–|—|~)\s*$/.test(gap)) {
      const to = /(到|至|-|–|—|~)/.test(gap) ? t.to : t.to > prev.to ? t.to : prev.to
      Object.assign(prev, { from: prev.from < t.from ? prev.from : t.from, to, end: t.end, word: s.slice(prev.at, t.end), day: false, year: false })
      continue
    }
    const before = s.slice(0, t.at)
    // 「到今天」「截至今天」：说的是到什么时候为止，不是「今天的」
    if (/天$/.test(t.word) && /(到|至|截至|截止)\s*$/.test(before)) continue
    // 「这个月还没出现的房租」：说的是没有，不是这个数的时间
    if (/^\s*(?:都|也)?(?:还|还是)?(?:没|未)/.test(after)) continue
    out.push({ ...t, cmp: versus ? /(和|跟|与|同)\s*$/.test(before) : /(比|较|相比|对比|和|跟|与|同)\s*$/.test(before) })
  }
  return out
}

export const inside = (a: Range, b: Range): boolean => a.from >= b.from && a.to <= b.to
/** 说的这段（截到今天为止）就是它 */
export const sameSpan = (a: Range, said: Range, today: string): boolean => a.from === said.from && (a.to === said.to || (said.to > today && a.to >= today))
