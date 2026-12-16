// 加减由 App 算（2026-12-16）：AI 只说「哪几项相加」（a2+a5、a3.日均*15、u1+u2），App 查单位、查能不能加，再算。
// 拒绝的：收入和支出相加、包含关系的相加（日常开支 + 午餐，午餐算了两遍）、元加百分比。纯函数，不用 eval。
import { yuanNumber } from '../money'
import { diffV, pctV, rangeText, yuanText, yuanV, type Fact, type Item, type Registry, type Side, type Val } from './registry'

interface Term {
  n: number
  unit: Val['unit']
  side: Side | null
  items: Item[]
  names: string[]
  /** 算式里怎么写这一项 */
  text: string
  /** 用来查重的：哪几笔（同一笔的原价和实付也算同一笔） */
  ids: Set<string>
  /** 同单位的两个数相除得来的（写成百分比、几倍） */
  ratio?: boolean
  /** 光是一个数字，不是代号 */
  lit?: boolean
  /** 单独一项（不是算出来的）：两项相减时写「谁比谁」 */
  f: Fact | null
}

class Bad extends Error {}
const TOKEN = /\s*(?:([au]\d+)(?:\.([一-龥]+))?|(\d+(?:\.\d+)?)|([+\-*/()]))/y

export function calcFact(src: string, reg: Registry): Fact | string {
  const s = src.replace(/[{}元,，]/g, '').replace(/[×]/g, '*').replace(/[÷]/g, '/').replace(/（/g, '(').replace(/）/g, ')').replace(/[−－]/g, '-').replace(/＋/g, '+').trim()
  const toks: { k: 'ref' | 'num' | 'op'; v: string; facet?: string }[] = []
  TOKEN.lastIndex = 0
  while (TOKEN.lastIndex < s.length) {
    const at = TOKEN.lastIndex
    const m = TOKEN.exec(s)
    if (!m) return `算式看不懂：「${s.slice(at, at + 12)}」。只能用代号（a3、a3.日均、u1）、数字和 + - * / ( )`
    toks.push(m[1] ? { k: 'ref', v: m[1], facet: m[2] } : m[3] ? { k: 'num', v: m[3] } : { k: 'op', v: m[4] })
  }
  let i = 0
  const op = (...v: string[]) => toks[i]?.k === 'op' && v.includes(toks[i].v)
  const atom = (): Term => {
    const t = toks[i++]
    if (!t) throw new Bad('算式没写完')
    if (t.k === 'num') return { n: Number(t.v), unit: '', side: null, items: [], names: [], ids: new Set(), lit: true, text: t.v, f: null }
    if (t.k === 'ref') {
      const f = reg.live(t.v)
      const v = f && (t.facet ? f.facets[t.facet] : f.main)
      if (!f || !v) throw new Bad(`没有 ${t.v}${t.facet ? `.${t.facet}` : ''} 这个代号`)
      if (v.unit === '日期') throw new Bad('日期不能拿来算')
      // 用户说的「231元」：n 存的是元
      const money = f.side === 'user' && f.name !== '算出来' && /元$/.test(v.text)
      // 同一类、两段时间（「这个月日常 − 上个月日常」）：把时间写上才分得清
      const twin = f.range && toks.some((x) => x.k === 'ref' && x.v !== t.v && reg.live(x.v)?.name === f.name)
      const name = f.side === 'user' ? '' : `${twin ? `${rangeText(f.range!)} ` : ''}${f.name}`
      return {
        n: money ? v.n * 100 : v.n, unit: money ? '元' : v.unit, side: f.side === 'user' ? null : f.side, items: t.facet ? [] : f.items, names: f.names, ids: new Set(t.facet === '日均' || t.facet === '笔数' || t.facet === '天数' ? [] : f.uses ? f.uses : f.items.length ? f.items.map((x) => `${x.id}|${t.facet === '上期' ? '上期' : x.day}`) : f.side === 'user' ? [] : [f.key]),
        text: `${name}${t.facet ? (v.pre && v.pre !== name ? v.pre : '') : ''}${v.diff ? (v.n < 0 ? '少' : v.n > 0 ? '多' : '') : ''}${v.text}`, f: t.facet ? null : f,
      }
    }
    if (t.v === '(') {
      const v = add()
      if (!op(')')) throw new Bad('括号没配对')
      i++
      return { ...v, text: `(${v.text})`, f: null }
    }
    throw new Bad('算式看不懂')
  }
  const mul = (): Term => {
    let a = atom()
    while (op('*', '/')) {
      const o = toks[i++].v
      const b = atom()
      if (o === '*') {
        // 日均 × 15天 = 元：天、笔只当次数
        const count = (x: Term) => x.unit === '天' || x.unit === '笔'
        if (a.unit && b.unit && !count(a) && !count(b)) throw new Bad('两个带单位的数不能相乘')
        a = { ...a, n: a.n * b.n, unit: !a.unit || (count(a) && b.unit) ? b.unit : a.unit, side: a.side ?? b.side, items: [], ids: new Set([...a.ids, ...b.ids]), ratio: false, lit: a.lit && b.lit, names: [...a.names, ...b.names], text: `${a.text}×${b.text}`, f: null }
      } else {
        if (b.n === 0) throw new Bad('不能除以 0')
        const per = b.unit !== a.unit && (b.unit === '天' || b.unit === '笔')
        if (b.unit && b.unit !== a.unit && !per) throw new Bad('单位不一样，不能相除')
        const same = b.unit !== '' && !per
        a = { ...a, n: a.n / b.n, unit: same ? '' : a.unit, side: same ? null : a.side, items: [], ids: new Set(same ? [] : [...a.ids, ...b.ids]), ratio: same, lit: a.lit && b.lit, names: [...a.names, ...b.names], text: `${a.text}÷${b.text}`, f: null }
      }
    }
    return a
  }
  const add = (): Term => {
    let a = mul()
    while (op('+', '-')) {
      const o = toks[i++].v
      let b = mul()
      if (a.lit || b.lit) throw new Bad(`加减只能用代号：「${a.lit ? a.text : b.text}」是哪来的？用户说的数用 u 开头的代号`)
      // 「再花500会怎样」：用户说的、没写单位的数当元
      if (a.unit === '元' && !b.unit && !b.side) b = { ...b, n: b.n * 100, unit: '元' }
      else if (b.unit === '元' && !a.unit && !a.side) a = { ...a, n: a.n * 100, unit: '元' }
      if (a.unit !== b.unit) throw new Bad(`「${a.text}」和「${b.text}」单位不一样，不能加减`)
      if (a.unit === '%' && o === '+') throw new Bad('百分比不要相加：把这几类放进一个 cats 查一次 sum，它的「占」就是')
      if (o === '+') {
        if (a.side && b.side && a.side !== b.side) throw new Bad(`「${a.text}」和「${b.text}」不是一回事（一个是${SIDE[a.side]}、一个是${SIDE[b.side]}），不能相加`)
        const twice = [...b.ids].filter((x) => a.ids.has(x)).length
        if (twice) throw new Bad(`「${a.text}」和「${b.text}」里有${twice}笔是同一笔，加起来会算两遍`)
      }
      const pair = o === '-' && a.f && b.f ? `${a.text} − ${b.text}` : `${a.text} ${o === '+' ? '+' : '−'} ${b.text}`
      a = { n: o === '+' ? a.n + b.n : a.n - b.n, unit: a.unit, side: a.side && b.side && a.side !== b.side ? null : (a.side ?? b.side), items: o === '+' ? [...a.items, ...b.items] : [], ids: new Set([...a.ids, ...b.ids]), names: [...a.names, ...b.names], text: pair, f: null }
    }
    return a
  }
  try {
    const v = add()
    if (i !== toks.length) return '算式看不懂'
    if (!toks.some((t) => t.k === 'op')) return '只有一项，不用算，直接引用它'
    const n = v.unit === '元' || v.unit === '度' ? Math.round(v.n) : Math.round((v.n + Number.EPSILON) * 100) / 100
    if (!Number.isFinite(n)) return '算不出来'
    const abs = Math.abs(n)
    const main: Val = v.unit === '元' ? { ...yuanV(n), text: yuanText(n) } : v.unit === '度' ? { n, unit: '度', text: `${yuanNumber(n)}度`, json: yuanNumber(n) } : { n, unit: v.unit, text: `${n < 0 ? '-' : ''}${abs.toLocaleString('en-US')}${v.unit}`, json: n }
    // 比例（两个同单位的数相除）写成百分比，一倍半以上写成「几倍」
    const ratio = v.ratio === true
    const pct = ratio ? pctV(v.n, 1, '') : null
    const asRatio: Val | null = pct && v.n < 1.5 ? { ...pct, pre: undefined } : ratio ? { ...main, text: `${main.text}倍` } : null
    // 加数有自己的明细，加起来却不等于（混了没有明细的数）就不带来源
    const items = v.items.reduce((s, x) => s + x.cents, 0) === n ? v.items : []
    return reg.add({ kind: 'calc', name: '算出来', uses: [...v.ids], terms: toks.every((t) => t.k === 'ref' ? !t.facet : t.v === '+') ? toks.flatMap((t) => (t.k === 'ref' ? [t.v] : [])) : undefined, names: [...new Set(v.names)], side: v.side ?? 'user', main: asRatio ?? main, items, note: v.text, facets: n < 0 && v.unit === '元' ? { 差: diffV(n) } : {} })
  } catch (e) {
    if (e instanceof Bad) return e.message
    throw e
  }
}

const SIDE: Record<Side, string> = { expense: '支出', income: '收入', transfer: '转账', balance: '账户余额', debt: '白条欠款', prepaid: '摊销余额', power: '用电', user: '你说的数' }
