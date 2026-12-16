// 把 AI 写的句子填成给用户看的话（2026-12-16）。AI 只写字、放代号：「{a3}最多，{a3.占}，{a1.比上期}」，
// 数字、名字、时间、多还是少都由 App 从登记表（registry.ts）里填。一句一句查，不对的退回去。
//
// 两条规矩，缺一不可（第一版只有第 2 条，穷举和 Codex 各找出十几种漏网的，用户要「没有任何死角」）：
//   1. **省略要有证据**。每个数本来都写全：时间 + 名字 + 哪一项 + 数。只有紧挨着的这一小句逐字说了同样的名字 / 时间 / 哪一项，
//      而且没有别的认不出的字，才省掉那一样。认不准就写全——最坏是啰嗦，不会是错的。
//   2. 明显对不上的整句退回：名字、账户、收支、时间、哪一项、多还是少、最大、加起来、拿用户说的数当账本里的数、自己写数字。
// 查不出的只剩 AI 对原因的解释（提示词要求落到具体哪几笔，或者写「我猜的」）。纯函数。
// 守门：fill.exhaust.test.ts 把 时间 × 主语 × 说法 × 每个数 全部排列，放行的必须是真话。
import { md, rangeText, type Fact, type Registry, type Val } from './registry'
import { inside, plainDigits, sameSpan, timesIn, type Said } from './when'

export type Part = string | { text: string; key: string; facet?: string }
export interface Filled {
  parts: Part[]
  /** 不对的句子：写了什么、错在哪（发回去让它改） */
  problems: string[]
}

export interface FillCtx {
  facts: Registry
  todayYmd: string
  /** 全部分类名（含归档的） */
  catNames: readonly string[]
  accNames: readonly string[]
  /**
   * 允许自己写的数，只有两种回答用得上，查账的回答没有：
   * card = 记账卡片那句里用户刚说的数；explain = 解释功能时「功能说明」里的例子
   */
  free?: { mode: 'card'; numbers: readonly string[] } | { mode: 'explain'; help: string }
}

const REF = /\{\s*([au]\d+)(?:\.([^{}\s]+))?\s*\}/g
const SEP = /[，,。；;：:、！？!?\n]/
const CN = '一二两三四五六七八九十百千万亿零〇半几数'
const OWN_NUMBER = new RegExp(`[${CN}]+(?:成|倍|亿|万|千|百|块|元|毛|分钱|个百分点)|百分之|[${CN}]分之[${CN}]|一半|过半|对半|大半|翻(?:了)?[${CN}]?[倍番]`)
/** 「由三块组成」「分两块：」说的是几部分，不是钱 */
const NOT_MONEY = /(?:的|这|那|哪|大)一块|[一两二三四五六几]块(?=组成|构成|内容|[：:])/g

// ---- 这一小句在说什么 ----
const EXPENSE = /花(?:了|掉|费|销|在)?|支出|开支|开销|消费|用掉/
const INCOME = /收入|收了|收到|进账|赚了?|到手/
const UP = /多|增加|增长|涨|上升|升|高|贵/
const DOWN = /少|减|下降|降|跌|低|省|便宜/
const MOST = /最(大|多|高|贵)|大头|第一/
const LEAST = /最(小|少|低|便宜)/
const NEXT = /其次|第二/
const PLUS = /加起来|加在一起|合起来|相加|总和|等于|[+＋=＝]/
const SUMMED = /一共|总共|合计|共计|总计/
/** 哪一项：facet → 句子里怎么说算是说了它。没登记的按 Val.pre 逐字认 */
const SAID: Record<string, RegExp> = {
  日均: /日均|平均每天|每天平均|平均一天|每天(?:大约|大概|约)?$/,
  原价: /原价|标价/,
  退款: /退(了|回|款|掉)?|替别人付掉?/,
  上期: /上期|同期/,
  总欠款: /总欠款|总共还?欠|一共还?欠|合计欠/,
  本期该还: /该还/,
  本期已还: /已还|已经还了?/,
  逾期: /逾期/,
  往后合计: /往后(?:还有|一共|合计)?|以后还有/,
  实付: /实付|实际付了?/,
  到账: /到账/,
  已用: /已用|已经用了?|用掉了?/,
  电费: /电费/,
  本月预计: /预计/,
  本月预计电费: /预计.*电费|电费.*预计/,
  剩下天数: /剩下?|还有/,
  还款日: /还款日/,
  到期日: /到期日?/,
  下单日: /下单日?/,
  充值日: /充值日?/,
  笔数: /笔数|共|有|一共|总共/,
  占: /占/,
}
/** 说了这几样，后面就只能放这一样（「原价{实付的数}」不行） */
const STRICT = ['日均', '原价', '退款', '上期', '总欠款', '本期该还', '本期已还', '逾期', '往后合计', '实付', '到账', '已用', '电费', '本月预计', '还款日', '到期日', '下单日', '充值日'] as const
/** 没有信息的字：删掉之后还剩下的，就是认不出的 */
const FILLER = /[二两三四五六七八九十几]+(?:笔|顿|单|类|项|样|个)|里面|这里|包括|包含|比如|例如|这段时间里?|这一?段|这一?期里?|这边|那边|方面|这块|本身|这类|来说|的话|其中|另外|还有|然后|再就是|以及|此外|同时|加上|目前|现在|到现在|到今天|截至今天|至今|为止|大概|大约|差不多|左右|主要|分别|具体|实际|账本里|账上|一共|总共|合计|共计|总计|加起来|加在一起|合起来|相加|等于|正好|算下来|算出来|相比|对比|同期|上期|上一段|前一段|最大|最多|最高|第一|大头|其次|第二|最少|最小|最低|[这那一](?:笔|顿|单|次|天|样)|这些|那些|这几笔|钱|主要是|所以|因为|但是|不过|比较|也就是|也就|就是|还是|[和跟与及或也就都是为有了的在里中这那它他们其把被从用对得按算计共约比较同再又却则还且而但即，,。\s“”"「」『』（）()*\-•·—~]/g

/** 说到数字、又会把意思翻过来的词：前后出现了就必须有对应的核对认领，没人认领整句退回 */
const NEGATE = /没|不|非|未|并无|以外|之外|除了|除去|去掉|刨去|扣掉/
const NEGATE_OK = /不到|没超过|不超过|差不多|不足为奇|不过|不管|不只|不光/g
const PLAN = /预算|目标|上限|限额|计划|打算|希望/
const PER = /月均|周均|年均|人均|每(?:个?月|周|年|顿|次|笔|人|餐|单|小时)/
const UNIT_AFTER = /^\s*(元|块钱|块|毛|%|％|笔|天|度|倍|期|个百分点|成|万|千|百)/
const FLIP_AFTER = /不是|并非|没花|没有花|没收|没有收|没用掉|不属于|不算(?:收入|支出|在)/
const NTH = /第([一二三四五六七八九]|\d+)(?!期|次|顿|天|笔|个月|周|单|年|类)/
const nth = (s: string): number => '零一二三四五六七八九'.indexOf(s) > 0 ? '零一二三四五六七八九'.indexOf(s) : Number(s)

const last = (s: string, re: RegExp): number => {
  let at = -1
  for (const m of s.matchAll(new RegExp(re.source, 'g'))) at = m.index
  return at
}
const tail = (s: string): string => s.replace(/(?:大概|大约|差不多|约|了|是|为|有|的|在|到|还|也|只|都|又|就|共|得|花|用|付|收|出|掉|[\s：:（(])+$/, '')

interface Name {
  n: string
  kind: 'cat' | 'acc' | 'fact'
}
interface Clause {
  /** 提到的名字，按先后（「比午餐」「除了午餐」「抵午餐」不算） */
  subjects: Name[]
  /** 去掉名字、时间、没信息的字，还剩什么 */
  rest: string
  /** 去掉名字之后的字，用来找「花了」「多了」（不然「花呗」算成花了） */
  bare: string
}

const SIDE_WORDS = new RegExp(`${EXPENSE.source}|${INCOME.source}|${UP.source}|${DOWN.source}|占`, 'g')
const restOf = (bare: string): string => bare.replace(REF, ' ').replace(FILLER, '').replace(SIDE_WORDS, '').replace(FILLER, '')

function readClause(text: string, names: readonly Name[], times: readonly Said[], offset: number): Clause {
  let s = text
  for (const t of times) if (t.at >= offset && t.end <= offset + text.length) s = s.slice(0, t.at - offset) + '\u0001'.repeat(t.end - t.at) + s.slice(t.end - offset)
  const found: (Name & { at: number })[] = []
  for (const x of names) {
    for (let at = s.indexOf(x.n); at >= 0; at = s.indexOf(x.n, at + x.n.length)) {
      if (!/(除了|除去|去掉|不算|不含|扣掉|刨去|比|超过|高于|低于|多于|少于|抵了?|抵的是|抵掉|不是)$/.test(s.slice(0, at))) found.push({ ...x, at })
      s = s.slice(0, at) + '\u0002'.repeat(x.n.length) + s.slice(at + x.n.length)
    }
  }
  // eslint-disable-next-line no-control-regex
  const bare = s.replace(/[\u0001\u0002]+/g, ' ')
  return { subjects: found.sort((a, b) => a.at - b.at), bare, rest: restOf(bare) }
}

interface Env extends FillCtx {
  names: Name[]
  digitNames: string[]
}

function envOf(c: FillCtx): Env {
  const seen = new Set<string>(['', '其他', '支出', '收入', '支出合计', '收入合计', '转账', '未分类', '算出来'])
  const names: Name[] = []
  const add = (n: string, kind: Name['kind']) => {
    if (n.length < 2 || seen.has(n)) return
    seen.add(n)
    names.push({ n, kind })
  }
  for (const n of c.accNames) add(n, 'acc')
  for (const n of c.catNames) add(n, 'cat')
  for (const f of c.facts.live()) if (f.kind === 'item' || f.side === 'power') add(f.name, 'fact')
  // 长的先认：「非经常生活消费」里的「经常生活…」不算提到另一类
  names.sort((a, b) => b.n.length - a.n.length)
  return { ...c, names, digitNames: names.map((x) => x.n).filter((n) => /\d/.test(n)) }
}

/** 「午餐呢，」「午餐：」这种只报了个名字的小句：后面的数就是说它的 */
function topicOf(text: string, names: readonly Name[]): string | null {
  const k = readClause(text, names, [], 0)
  return k.subjects.length && k.rest.replace(/呢|嘛|吧|啊|先说|再说|说说|至于|关于|部分|情况|[-•*\d.]/g, '') === '' ? k.subjects[k.subjects.length - 1].n : null
}

interface Carry {
  /** 「午餐：」换行之后的列表，都是说它的 */
  topic: string | null
  /** 上一次说清楚的是哪段时间 */
  range: string
  noted: Set<string>
}
interface Line {
  parts: Part[]
  bad: string[]
  carry: Carry
}

const sign = (n: number) => (n > 0 ? 1 : n < 0 ? -1 : 0)
const MONEY = (v: Val) => v.unit === '元' || v.unit === '度'

/** 填一句。bare = 只看代号放得对不对，不管它自己写的数字（adopt 试放代号时用） */
function line(s: string, c: Env, carry0: Carry, bare = false): Line {
  const bad: string[] = []
  const parts: Part[] = []
  const noted = new Set(carry0.noted)
  let range = carry0.range
  s = s.replace(/(\{([au]\d+)\})（[^（）{}]*\{\2\.([^{}]+)\}[^（）{}]*）/g, (all, one: string, key: string, facet: string) => {
    const f = c.facts.live(key)
    const t = f?.facets[facet]?.text
    return t && !noted.has(key) && f.note?.includes(t) ? one : all
  })
  const times = timesIn(s.replace(/（[^（）]*）/g, (x) => (/到期|下单|抵|还款|充值|退|前还/.test(x) ? ' '.repeat(x.length) : x)), c.todayYmd)
  let prev: { f: Fact; v: Val; facet: string } | null = null
  /** 这句里已经放过的钱：「A、B，加起来 C」要对得上 */
  const priors: { f: Fact; v: Val }[] = []
  const topic = carry0.topic && /^\s*([-•*]|\d+[.、)）])/.test(s) ? carry0.topic : null
  let done = 0
  let unit = ''
  const refs = [...s.matchAll(REF)]
  refs.forEach((m, i) => {
    const at = m.index
    let lead = s.slice(done, at)
    const start = done + (lead.length - (lead.split(SEP).pop() ?? '').length)
    if (unit) lead = lead.trimStart().slice(unit.length)
    unit = ''
    parts.push(lead)
    done = at + m[0].length
    const nextAt = refs[i + 1]?.index ?? s.length
    const gap = s.slice(done, nextAt)
    const after = gap.split(SEP)[0]
    /** 后面这几个字是不是这个数自己的（「午餐{a}晚餐{b}」里的「晚餐」是下一个的） */
    const mineAfter = nextAt === s.length || SEP.test(gap) ? after : ''
    const f = c.facts.live(m[1])
    const facet = !m[2] || ['元', '度', '数', '百分比'].includes(m[2]) ? '' : m[2]
    const no = (why: string) => void bad.push(`${why}（${m[0]}）`)
    if (!f || (facet && facet !== '说明' && facet !== '名' && !f.facets[facet])) return no('没有这个代号，重新查')
    const k = readClause(s.slice(start, at), c.names, times, start)
    const clause = s.slice(start, at)
    const end = tail(k.bare)
    const subj = k.subjects
    const lastS = subj[subj.length - 1]

    // ---- 名字、账户 ----
    const mine = (n: string) => f.names.includes(n) || f.name === n
    if (f.side !== 'user') {
      if (lastS && !mine(lastS.n)) no(`「${lastS.n}」后面放的是「${f.name}」的数`)
      else {
        const other = subj.find((x) => !mine(x.n) && (x.kind === 'acc' || SUMMED.test(k.bare) || PLUS.test(k.bare)))
        if (other) no(`「${other.n}」不在「${f.name}」里`)
      }
      // 「午餐呢，{晚餐}」「午餐：{耳机}」「午餐：」换行「- {晚餐}」
      const wide = (n: string) => mine(n) || (f.path ?? []).includes(n)
      if (!subj.length) for (const x of s.slice(i ? refs[i - 1].index + refs[i - 1][0].length : 0, Math.max(0, start - 1)).split(SEP).reverse()) {
        const t = topicOf(x, c.names)
        if (t && !wide(t)) no(`「${t}」后面放的是「${f.name}」的数`)
        if (t || readClause(x, c.names, [], 0).subjects.length) break
      }
      if (topic && !wide(topic)) no(`「${topic}：」底下放的是「${f.name}」的数`)
      const said2 = readClause(mineAfter, c.names, [], 0).subjects
      // 「数码电器{a}（耳机和鼠标）」：点名的是它里面的几笔，也对
      const ids = new Set(f.items.map((x) => x.id))
      const within = (n: string) => c.facts.live().some((x) => x !== f && x.name === n && x.items.length > 0 && x.items.every((y) => ids.has(y.id)))
      for (const x of said2) if (!wide(x.n) && !within(x.n)) no(`「${f.name}」不是「${x.n}」`)
    }
    if (facet === '名' || facet === '说明') {
      // AI 照着行里的「说明」「名」引用：写那句话；已经写过就不重复
      const t = facet === '名' ? f.name : !f.note || noted.has(f.key) ? '' : f.note
      if (t) parts.push({ text: facet === '说明' && !subj.length && prev?.f !== f ? `${f.name}${t}` : t, key: f.key })
      else parts[parts.length - 1] = lead.replace(/[，,、]\s*$/, '')
      noted.add(f.key)
      return
    }
    const v = facet ? f.facets[facet] : f.main
    const calc = f.name === '算出来'
    if (calc && f.side === 'user' && !f.names.length && !/你(刚才|刚刚)?(说|问|写|提到|算|讲)/.test(clause) && (EXPENSE.test(k.bare) || INCOME.test(k.bare) || /余额|欠/.test(k.bare) || times.some((t) => t.at >= start && t.end <= at))) no('这是用户说的数算的，不是账本里的')
    if (calc && lastS && !mine(lastS.n) && !/你(刚才|刚刚)?(说|问|写|提到|算|讲)/.test(clause)) no(`「${lastS.n}」后面放的是「${f.note ?? ''}」算出来的数`)
    const quote = f.side === 'user' && !calc

    // ---- 用户自己说的数：只能当「你说的」来复述，不能当账本里的数 ----
    if (quote) {
      const chain = !!prev && prev.f.side === 'user'
      const ok = /(你.{0,8}|不是|并非|不等于|没有|为什么|为何|怎么|想省|要省|省下|省出|存|存下|目标|预算|再花|凑够|凑到|如果|假如)(的|是|了|过的)?$/.test(k.bare.trim()) || /^(所以|因此|那|而|但|但是|不过)?$/.test(k.bare.trim()) || (chain && /^[\s加减和跟与+\-、]*$/.test(k.bare))
      if (!ok || PLUS.test(k.bare) || PLUS.test(s.slice(0, start)) && chain && /[+＋=＝]|等于/.test(clause)) no('这是用户说的数，不能当成账本里的数')
      if (/(不到|超过|高于|低于|多于|少于)$/.test(end)) no('和用户说的数比大小要用 calc 算')
      if (lastS && c.facts.live().some((x) => x.side !== 'user' && x.names.includes(lastS.n) && Math.abs(x.main.n) === Math.round(v.n * 100) && x.main.unit === '元')) no(`「${lastS.n}」就是这个数，说反了`)
      const told = /你(刚才|刚刚)?(说|问|写|提到|算|讲)(的|过的|了)?\s*$/.test(clause)
      parts.push({ text: told ? v.text : `你说的${v.text}`, key: f.key })
      const u = UNIT_AFTER.exec(after)?.[1]
      const has = /(元|%)$/.exec(v.text)?.[1]
      if (u && (has ? !(has === u || (has === '元' && /^块/.test(u))) : !/^(元|块|笔|天|度)/.test(u))) no(`用户说的是${v.text}，不是${v.text}${u}`)
      if (has && u) unit = u
      priors.push({ f, v: { ...v, n: v.n * 100, unit: '元' } })
      if (FLIP_AFTER.test(mineAfter)) no('前后意思反了')
      prev = { f, v, facet }
      return
    }

    // ---- 把意思翻过来的词：没有对应的核对认领就退回 ----
    // 「退款一共扣掉{退款}」：扣掉的就是它
    const off = /退|垫付|摊到|储值/.test(f.name + f.names.join('')) ? k.bare.trim().replace(/(?:扣|减|去)掉了?$/, '') : k.bare
    const plainBefore = off.replace(NEGATE_OK, ' ').replace(/缺/.test(f.name) ? /不够|不足/g : /\0/g, ' ')
    if (NEGATE.test(plainBefore) && !(calc && /不算|不含|除了|除去|去掉|刨去|扣掉/.test(plainBefore))) no('「没 / 不 / 除了」后面的数没法核对，换个说法，或者用 calc 算')
    if (PLAN.test(k.bare + mineAfter) && !calc) no('账本里没有预算、目标')
    if (/预计|估计|月底|还会花/.test(k.bare) && !calc && f.kind !== 'calc' && !/预计/.test(facet)) no(`「${f.name}」是已经发生的，不是预计`)
    if ((PER.test(k.bare + mineAfter) || (/平均/.test(k.bare) && facet !== '日均')) && !calc) no('没有这种平均数，用 calc 算')
    if (FLIP_AFTER.test(mineAfter)) no('前后意思反了')
    const uAfter = UNIT_AFTER.exec(after)?.[1]
    if (uAfter && !(v.text.endsWith(uAfter) || (v.unit === '元' && /^块/.test(uAfter)))) no(`这个数是${v.text}，不是${uAfter}`)
    const sideAfter = last(mineAfter, EXPENSE) >= 0 ? 'expense' : last(mineAfter, INCOME) >= 0 ? 'income' : null
    const isSide = /(是|算|属于)[^，]{0,4}(收入|进账|支出|开支|开销)/.test(gap.split(/[。！？；\n]/)[0])
    if (sideAfter && !calc && (v.unit !== '%' || isSide) && (f.side === 'expense' || f.side === 'income' ? f.side !== sideAfter : isSide)) no(`「${f.name}」不是${sideAfter === 'expense' ? '支出' : '收入'}`)
    if (isSide && !sideAfter && !calc) {
      const says = /(是|算|属于)[^，]{0,4}(收入|进账)/.test(gap) ? 'income' : 'expense'
      if (f.side !== says) no(`「${f.name}」不是${says === 'expense' ? '支出' : '收入'}`)
    }

    // ---- 收入还是支出 ----
    // 「日常占收入的…」里的「收入」是分母，下面另外查
    const sideText = v.unit === '%' ? k.bare.split('占')[0] : k.bare
    const e = last(sideText, EXPENSE)
    const inc = last(sideText, INCOME)
    const sideSaid = e < 0 && inc < 0 ? null : e > inc ? 'expense' : 'income'
    if (sideSaid && (!calc || f.side === 'expense' || f.side === 'income')) {
      if ((f.side === 'expense' || f.side === 'income' || f.side === 'transfer') && f.side !== sideSaid) no(`「${f.name}」是${f.side === 'income' ? '收入' : f.side === 'expense' ? '支出' : '转账'}`)
      if (f.side === 'balance' || f.side === 'debt' || f.side === 'prepaid') no(`「${f.name}」不是${sideSaid === 'expense' ? '花的' : '收的'}钱`)
    }
    if (/余额/.test(k.bare) && (facet !== '' || (f.side !== 'balance' && f.side !== 'prepaid')) && !calc) no(`「${f.name}」不是余额`)
    if (/欠|还差|要还|该还/.test(k.bare) && f.side !== 'debt' && !calc) no(`「${f.name}」不是欠款`)
    // 「本期还差」只能放本期还差那一条：总欠款、某一期、该还的都不是
    if (/(本期|这一?期)(一共|总共)?(还|要|欠|差)/.test(k.bare) && !calc && !['本期该还', '本期已还', '还款日'].some((x) => x === facet && SAID[x].test(end)) && (facet !== '' || !/本期/.test(f.name))) no(`「${f.name}${facet ? `·${facet}` : ''}」不是本期还差的数`)
    if (/(还|只)剩下?(的|了)?$/.test(end) && facet && facet !== '剩下天数') no(`「${facet}」不是剩下的钱`)
    if (/(还|只)剩下?(的|了)?$/.test(end) && !/剩|缺/.test(f.name) && !(f.side === 'debt' && /^(没还|要还|未还|待还)/.test(after)) && f.side !== 'balance' && !calc && facet !== '剩下天数') no(`「${f.name}」不是剩下的钱`)

    // ---- 哪一项 ----
    const full = k.bare.trim()
    const labels = STRICT.filter((x) => (SAID[x].test(end) && last(end, SAID[x]) >= end.length - 8) || (SAID[x].test(full) && last(full, SAID[x]) >= full.length - 8)).filter((x) => !(x === '上期' && v.diff))
    const label = labels.sort((a, b) => last(full, SAID[b]) - last(full, SAID[a]))[0]
    const r0 = f.range ?? (f.date ? { from: f.date, to: f.date } : null)
    const own = (x: string) => x === facet || (facet === '' && ((x === '实付' && f.kind === 'item') || (x === '退款' && /退/.test(`${f.name}${f.names.join('')}`)) || SAID[x].test(f.name) || (x === '本期该还' && f.side === 'debt') || (x === '日均' && calc) || (x === '上期' && !!r0 && c.facts.live().some((y) => y.vs && inside(r0, y.vs))) || (x === '往后合计' && f.side === 'debt' && f.kind === 'item')))
    if (label && !own(label) && !(facet && labels.some(own))) no(`「${label}」后面放的是「${f.name}${facet ? `·${facet}` : ''}」`)
    if (/占(了|比|到)?$/.test(end) && v.unit !== '%') no('「占」后面要放占比')
    const denom = /占([^占]*?)的?$/.exec(k.bare.trim())?.[1]?.trim()
    const whole = denom?.replace(/全部|整个|所有|同期|当月|本月|这个月|这段|总|的/g, '').trim().replace(/^(开支|开销|花销|消费)$/, '支出')
    if (v.unit === '%' && whole && !calc && whole !== v.of) no(`占比是占「${v.of ?? ''}」的，不是占「${denom}」的`)
    if (v.unit === '%' && !calc && subj.length && /占/.test(clause) && subj.some((x) => clause.lastIndexOf(x.n) > clause.lastIndexOf('占') && x.n !== v.of)) no(`占比是占「${v.of ?? ''}」的`)

    // ---- 时间 ----
    const r = v.range ?? f.range ?? (f.date ? { from: f.date, to: f.date } : null)
    const said = [...times].reverse().find((t) => t.end <= at && !t.cmp)
    const vs = [...times].reverse().find((t) => t.end <= at && t.at >= start && t.cmp)
    const later = times.find((t) => t.at >= done && t.end <= done + after.length && !t.cmp && !t.loose)
    let when = ''
    let date = ''
    const noteDays = (f.note ?? '').match(/\d{1,2}\/\d{1,2}/g) ?? []
    const factDays = [...noteDays, ...Object.values(f.facets).filter((x) => x.unit === '日期').map((x) => x.text)]
    if (r && v.unit !== '日期') {
      // 「12月13日那顿晚餐退的{12/14 的退款}」：说的是抵的、下单的那一笔，不是这个数的日子
      const aside = said?.day && factDays.includes(md(said.from)) && said.from === said.to && (said.at < start || /抵|那(笔|顿|单|天|次)|下单|买|充/.test(clause))
      if (said && !said.loose && !aside && !inside(r, said)) no(`「${said.word}」后面放的是 ${rangeText(r)} 的`)
      else if (said?.year && f.kind !== 'item' && !sameSpan(r, said, c.todayYmd)) no(`这个数只是 ${rangeText(r)} 的，不是「${said.word}」的`)
      if (later && !inside(r, later) && !(v.diff && f.vs)) no(`这个数是 ${rangeText(r)} 的，不是「${later.word}」的`)
      if (said && !said.loose && said.at >= start && f.kind === 'group' && !said.day && !sameSpan(r, said, c.todayYmd) && inside(r, said) && !/同期|前半|后半|截至|为止/.test(clause) && facet !== '上期' && !said.year) no(`这个数是 ${rangeText(r)} 的，不是整个「${said.word}」的`)
      const key = `${r.from}${r.to}`
      if (f.date && !v.range) {
        if (!(said?.day && sameSpan(r, said, c.todayYmd)) && prev?.f !== f) date = md(f.date)
      } else {
        if (said && !said.loose && sameSpan(r, said, c.todayYmd)) range = key
        else if ((said && said.at >= start) || range !== key) when = rangeText(r)
        range = key
      }
    }
    // 余额、欠款、预计是现在的数，没有「上个月的」
    if (!r && !calc && said && said.at >= start && !said.loose && !inside({ from: c.todayYmd, to: c.todayYmd }, said)) no(`这是现在的数，不是「${said.word}」的`)
    if (v.diff && f.vs && vs && !vs.loose && !inside(f.vs, vs)) no(`是和 ${rangeText(f.vs)} 比的，不是和「${vs.word}」比`)

    // ---- 多还是少 ----
    let dir = ''
    const up = last(k.bare, UP)
    const down = last(k.bare, DOWN)
    const dirSaid = up < 0 && down < 0 ? 0 : up > down ? 1 : -1
    if (v.diff) {
      if (dirSaid && dirSaid !== sign(v.n)) no(v.n === 0 ? '是持平' : `是${v.n > 0 ? '多' : '少'}了，写反了`)
      if (v.n !== 0 && !(dirSaid && /(多|少|增加|减少|增长|下降|上涨|涨|降|高|低|省)$/.test(end))) dir = v.n > 0 ? '多' : '少'
      // 和谁比也要说清楚
      if (f.vs && !vs && !/(上期|上一段)/.test(clause) && (prev?.f !== f || /同期/.test(clause))) dir = `比${rangeText(f.vs)}${dir}`
    } else if (dirSaid && !calc && /(多|少|增加|减少|增长|下降|上涨|涨|降|省)$/.test(end) && !/(最|差不|不)(多|少)$/.test(end)) no('「多了 / 少了」后面要放「比上期」或者用 calc 算')
    // 后面接「多了」「比上个月少」「比晚餐多」
    const grew = /^(比上(?:个月|期|周)|比之前)?(?:也|又|还|都)?(多了|少了|涨了|降了|增加|减少|多|少)(?!少)/.exec(mineAfter)
    if (grew && !calc && !(prev && /比/.test(clause)) && !v.diff && (grew[1] || /了|加|减/.test(grew[2])) && sign(f.facets.比上期?.n ?? 0) !== (/多|涨|增/.test(grew[2]) ? 1 : -1)) no('「多了 / 少了」对不上')
    // 隔着逗号又说了一遍方向：「午餐少10元，比上个月多了」
    for (const t of SEP.test(gap) ? gap.split(/[。！？!?\n]/)[0].split(SEP).slice(1) : []) {
      if (readClause(t, c.names, [], 0).subjects.length) break
      const d = /(多了|少了|涨了|降了|增加|减少|下降|上涨|变多|变少)/.exec(t)
      const n = v.diff ? v.n : f.facets.比上期?.n
      if (d && n !== undefined && !calc && sign(n) !== (/多|涨|增/.test(d[1]) ? 1 : -1)) no('「多了 / 少了」和数对不上')
    }
    const thanM = /比(.{1,10}?)(多|少|高|低|贵|便宜)/.exec(mineAfter)
    if (thanM && !v.diff && !/^上|^较|之前|同期/.test(thanM[1])) {
      const o = c.facts.live().find((x) => x.name === thanM[1].replace(/还|都|也|要/g, '') && x.kind === f.kind && JSON.stringify(x.range) === JSON.stringify(f.range))
      if (!o || facet || sign(v.n - o.main.n) !== (/多|高|贵/.test(thanM[2]) ? 1 : -1)) no(`「比${thanM[1]}${thanM[2]}」对不上，用 calc 算`)
    }
    const on = /^(已经|还|要|都)?(多|高|大|贵|少|低|小)/.exec(after)
    if (on && prev && /比/.test(clause) && MONEY(v) && prev.v.unit === v.unit && !v.diff && !prev.v.diff && sign(prev.v.n - v.n) !== (/[多高大贵]/.test(on[2]) ? 1 : -1)) no('两个数比大小说反了')
    const over = /(没超过|不超过|超过|高于|多于|大于|不到|低于|少于|小于)$/.exec(end)?.[1]
    if (over && !(prev && prev.v.unit === v.unit && sign(prev.v.n - v.n) === (/^(超过|高于|多于|大于)$/.test(over) ? 1 : -1))) no(`「${over}」对不上`)

    // ---- 最大、其次 ----
    const front = k.bare.slice(-14)
    const GAP = /(差|多|少|涨|降|变化|增|减|省).{0,5}(最(大|多)|大头)/
    const gapMost = GAP.exec(front + after)
    const most = !gapMost && (MOST.test(front) || MOST.test(mineAfter) || MOST.test(after.slice(0, 8)))
    const least = !gapMost && (LEAST.test(front) || LEAST.test(mineAfter) || LEAST.test(after.slice(0, 8)))
    const second = NEXT.test(front) || /^.{0,4}(其次|第二)/.test(after)
    const place = NTH.exec(front) ?? NTH.exec(mineAfter)
    let rankNote = ''
    if (gapMost) {
      const need = /多|涨|增/.test(gapMost[1]) ? f.upRank : /少|降|减|省/.test(gapMost[1]) ? f.downRank : f.gapRank
      if (need !== 1) no('不是差得最多的')
    } else if (most || least || second || place) {
      const want = second ? 2 : most ? 1 : place ? nth(place[1]) : 0
      // 「数码{a}、理发{b}最多」：并列说的几个正好是前几名就对
      const chain = [f]
      for (let j = i - 1; j >= 0 && most && /^[^，,。；;：:！？!?\n]{0,12}$/.test(s.slice(refs[j].index + refs[j][0].length, refs[j + 1].index)); j--) {
        const x = c.facts.live(refs[j][1])
        if (x) chain.push(x)
      }
      const top = most && chain.length > 1 && chain.every((x) => x.rank && x.rank <= chain.length && x.rankIn === f.rankIn)
      if (!f.rank || (facet !== '' && facet !== '占' && facet !== '比上期' && facet !== '上期')) no('没有排过名次，不能说「最」')
      else if (f.sub && s.slice(0, at).includes(f.sub.in) && (least ? f.sub.rank === f.sub.of : f.sub.rank === want)) rankNote = ''
      else if (least && f.of === undefined) no('没列全，不知道谁最少')
      else if (!top && f.rank !== (want || f.of)) no(`「${f.name}」按大小排第${f.rank}`)
      else if (f.rankIn && !s.includes(f.rankIn)) rankNote = `在「${f.rankIn}」里排`
    }

    // ---- 加起来 ----
    const plus = PLUS.test(k.bare)
    const same = priors.filter((x) => x.v.unit === v.unit)
    // 加数要逐个对上，不是凑巧相等：算式里正好是这几个代号，或者两边由同样的几笔组成
    const made = (list: typeof same): boolean => {
      const keys = list.map((x) => x.f.key)
      if (Math.abs(list.reduce((t, x) => t + x.v.n, 0) - v.n) >= 1) return false
      if (f.terms) return f.terms.length === keys.length && f.terms.every((x) => keys.includes(x))
      const ids = (xs: Fact[]) => [...new Set(xs.flatMap((x) => x.items.map((y) => `${y.id}|${y.day}`)))].sort().join()
      return f.items.length > 0 && ids(list.map((x) => x.f)) === ids([f])
    }
    const once = new Set(same.map((x) => x.f.key)).size === same.length
    const sumOk = once && same.some((_, j) => j < same.length - 1 && made(same.slice(j)))
    if (v.unit === '元' && !v.diff && (plus || (SUMMED.test(k.bare) && same.length > 1))) {
      const ids = new Set(f.items.map((x) => x.id))
      const holds = same.length > 1 && same.every((x) => x.f.items.length > 0 && x.f.items.every((y) => ids.has(y.id)))
      const named2 = f.name.split('和')
      if (same.length > 1 ? !sumOk && !(holds && !plus) : !calc && f.kind !== 'calc' && !(named2.length > 1 && named2.every((n) => clause.includes(n)))) no('「加起来」和前面的数对不上，用 calc 算')
    }

    // ---- 写出来：能省的才省 ----
    const clean = k.rest === ''
    const again = prev?.f === f && !subj.length
    const parts2 = f.name.split('和')
    const total = /^(支出|收入)合计$/.test(f.name)
    const nowDue = f.side === 'debt' && /本期还差$/.test(f.name) && !facet && clean && /还差|还欠|要还$/.test(full) && !/本期|这期/.test(full) && (f.who ?? []).some((x) => clause.includes(x))
    const bareClause = clause.replace(REF, ' ').trim()
    const saidIt = !!f.said && [bareClause, tail(bareClause)].some((x) => new RegExp(`(?:${f.said})$`).test(x))
    const named =
      again || nowDue ? true
      : f.name.length > 1 && !subj.length && full.endsWith(f.name) && restOf(full.slice(0, -f.name.length)) === '' ? true
      : total ? clean && !subj.length && sideSaid === f.side
      : f.kind === 'state' || (f.kind === 'calc' && !calc) ? saidIt && (!subj.length || subj.every((x) => mine(x.n))) && (!f.who || f.who.some((x) => clause.includes(x)))
      : f.kind === 'item' ? clean && lastS?.n === f.name
      : clean && subj.length > 0 && parts2.every((n) => subj.some((x) => x.n === n)) && subj.every((x) => parts2.includes(x.n) || (f.path ?? []).includes(x.n))
    const pre = v.unit === '%' ? (calc ? '' : denom ? '' : /占(了|比|到)?$/.test(end) ? `${v.of}的` : `占${v.of}的`) : facet && !v.diff && v.pre && label !== facet && !(facet === '剩下天数' && SAID[facet].test(end)) ? v.pre : ''
    // 这一项的名字前面得知道是谁的：状态类的名字是半句话（「花呗本期还差」），换成只写是谁
    // 「花呗{…}」已经说了是谁的：只补后半句「本期还差」
    const whose = f.kind === 'state' && clean && lastS && f.who?.includes(lastS.n) && bareClause.replace(/(这边|那边)$/, '').endsWith(lastS.n) ? f.who.find((x) => f.name.startsWith(x)) : undefined
    const name = calc || named || (facet && f.kind === 'state' && lastS && f.who?.includes(lastS.n)) ? '' : whose ? f.name.slice(whose.length) : facet && f.kind === 'state' ? (f.who?.[0] ?? f.name) : f.name
    const body = `${name ? when : ''}${name && date ? `${date} ` : ''}${name}${pre}${dir}${v.text}`
    // 算出来的：只要不是「前面几个加起来」，每次都带算式
    const note = calc || f.kind === 'calc' ? (facet || (sumOk && plus) || (noted.has(f.key) && named && !calc) ? '' : f.note) : f.note && !facet && !noted.has(f.key) && !/^没指定/.test(f.note) && !f.note.replace(/\d{1,2}\/\d{1,2}/g, '').split(/[，；]/).some((x) => x.length > 4 && s.includes(x)) ? f.note : ''
    const extra = [name ? '' : when, name || (note ?? '').includes(date || '　') ? '' : date, nowDue ? '本期' : '', note, rankNote].filter(Boolean).join('，')
    const open = (s.slice(0, at).match(/[（(]/g) ?? []).length > (s.slice(0, at).match(/[）)]/g) ?? []).length
    parts.push({ text: extra ? (open ? `${body}，${extra}` : `${body}（${extra}）`) : body, key: f.key, ...(facet ? { facet } : {}) })
    if (!facet) noted.add(f.key)
    unit = uAfter ?? ''
    if (v.unit === '元' && !v.diff) priors.push({ f, v })
    prev = { f, v, facet }
  })
  let rest = s.slice(done)
  if (unit) rest = rest.trimStart().slice(unit.length)
  parts.push(rest)
  if (!bare) {
    ownNumbers(s, c, bad)
    claims(s, c, times, bad)
  }
  if (/[{}]/.test(s.replace(REF, ''))) bad.push('有写坏的代号')
  const head = !refs.length && /[：:]\s*$/.test(s) ? topicOf(s.replace(/[：:]\s*$/, '').split(SEP).pop() ?? '', c.names) : null
  return { parts, bad, carry: { range, noted, topic: head ?? topic } }
}

/** AI 自己写的字里不许有数 */
function ownNumbers(s: string, c: Env, bad: string[]): void {
  let own = s.replace(REF, ' ').replace(/^\s*[-•*]?\s*\d{1,2}[.、)）]\s*/, '')
  for (const n of c.digitNames) own = own.split(n).join(' ')
  own = own.replace(/(?:\d{4}年)?\d{1,2}月(?:份)?(?!\d)/g, ' ')
  const cn = OWN_NUMBER.exec(own.replace(NOT_MONEY, ' '))
  if (!/\d/.test(own) && !cn) return
  if (c.free?.mode === 'card') {
    // 复述用户刚说的那笔（「午餐25元，已经填好」）。说到合计、比较的不行
    const ok = new Set(c.free.numbers.map((x) => x.replace(/元$/, '')))
    if (!cn && !/一共|总共|合计|余额|平均|占|比|剩|欠|这个月|本月|上个月|今年/.test(own) && (own.match(/\d[\d,.]*\s*(?:%|笔|天|度|倍)?/g) ?? []).every((x) => ok.has(x.trim().replace(/,/g, '').replace(/\.$/, '')))) return
  }
  if (c.free?.mode === 'explain') {
    // 功能说明里的例子：数要在说明里有，而且这句不是在说用户的账
    const help = c.free.help
    if (!timesIn(s, c.todayYmd).length && !/你(一共|总共|花|有|欠|还|的账)|余额是|收入\d|支出\d|花了\d/.test(own) && (!cn || help.includes(cn[0])) && (own.match(/\D?\s*\d+(?:\.\d+)?\s*[元块毛%笔天度倍]?/g) ?? []).every((x) => help.replace(/\s/g, '').includes(x.replace(/\s/g, '')) && !/^\d/.test(x.trim()))) return
  }
  if (/\d/.test(own)) {
    const days = new Set(c.facts.live().flatMap((f) => [f.date, f.range?.from, f.range?.to, f.vs?.from, f.vs?.to].flatMap((d) => (d ? [md(d)] : [])).concat(f.note?.match(/\d{1,2}\/\d{1,2}/g) ?? [], Object.values(f.facets).flatMap((v) => (v.unit === '日期' ? [v.text] : [])))))
    own = own.replace(/(\d{1,2})(?:月|\/)(\d{1,2})[日号]?/g, (x, a, b) => (days.has(`${Number(a)}/${Number(b)}`) ? ' ' : x))
    const left = own.match(/\d[\d,.]*\s*(?:元|块|%|笔|天|度|倍)?/g)
    if (left) bad.push(`自己写了数字「${left.map((x) => x.trim()).join('」「')}」，要换成代号`)
  }
  if (cn) bad.push(`自己写了数「${cn[0]}」，要换成代号`)
}

/** 没放数字的结论：「日常最多」「话费多了」「钱够」「大部分花在午餐」——登记表里有答案的就对一下 */
function claims(s: string, c: Env, times: readonly Said[], bad: string[]): void {
  const all = c.facts.live()
  let at = 0
  for (const text of s.split(SEP)) {
    const start = at
    at += text.length + 1
    const k = readClause(text, c.names, times, start)
    const bare = k.bare.replace(REF, ' ')
    const said = [...times].reverse().find((t) => t.end <= start + text.length && !t.cmp && !t.loose)
    const refs = [...text.matchAll(REF)].length
    const n = k.subjects.length === 1 ? k.subjects[0].n : !k.subjects.length && /总支出|整体|总的|总共花|(^|\s)(这个月|本月)?支出/.test(text) ? '支出合计' : null
    if (n && refs === 0) {
      const fs = all.filter((f) => f.name === n && f.kind === 'group' && (!said || !f.range || inside(f.range, said)))
      const ranks = fs.filter((f) => f.rank && !f.rankIn)
      if (/(最多|最大|最高|大头)/.test(bare) && !/(多|少|涨|降|差|省).{0,5}(最|大头)/.test(bare) && ranks.length && !ranks.some((f) => f.rank === 1)) bad.push(`「${n}」不是最多的`)
      const p = NTH.exec(bare)
      if (p && ranks.length && !ranks.some((f) => f.rank === nth(p[1]))) bad.push(`「${n}」不是排第${p[1]}`)
      if (/(最少|最小|最低)/.test(bare) && ranks.length && !ranks.some((f) => f.of && f.rank === f.of)) bad.push(`「${n}」不是最少的`)
      if (/(没花|没有花|没有?支出|没有?消费)/.test(bare) && fs.some((f) => f.main.n > 0)) bad.push(`「${n}」花了钱`)
      const diffs = fs.flatMap((f) => (f.facets.比上期 ? [sign(f.facets.比上期.n)] : []))
      const up = /(多了|增加了?|涨了|上涨|上升|变多|更多|高了)/.test(bare)
      const down = /(少了|减少了?|降了|下降|变少|更少|低了|省了)/.test(bare)
      if (up !== down && diffs.length && !diffs.includes(up ? 1 : -1)) bad.push(`「${n}」${up ? '没有变多' : '没有变少'}`)
      const pct = fs.flatMap((f) => (f.facets.占 ? [f.facets.占.n] : []))
      if (/(大部分|多半|绝大多数|大多)/.test(bare) && pct.length && !pct.some((x) => x > 50)) bad.push(`「${n}」没有过半`)
    }
    // 「晚餐超过午餐」「晚餐比午餐多」
    for (const x of c.names) {
      const m = new RegExp(`(比|超过|高于|多于|低于|少于|不如|不及)${x.n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(.{0,3}?(多|少|高|低))?`).exec(text)
      const a = m && k.subjects.filter((y) => text.indexOf(y.n) < m.index).pop()
      if (!m || !a || (m[1] === '比' && !m[3])) continue
      const up = /超过|高于|多于/.test(m[1]) || (m[1] === '比' && /多|高/.test(m[3]))
      for (const p of all.filter((f) => f.name === a.n && f.kind === 'group' && (!said || !f.range || inside(f.range, said)))) {
        const q = all.find((f) => f.name === x.n && f.kind === 'group' && JSON.stringify(f.range) === JSON.stringify(p.range))
        if (q && sign(p.main.n - q.main.n) !== (up ? 1 : -1)) bad.push(`「${a.n}」和「${x.n}」谁多谁少说反了`)
      }
    }
    const credit = all.filter((f) => f.said === ENOUGH || f.said === SHORT).pop()
    const pay = k.subjects.filter((x) => x.kind === 'acc')
    const one = pay.length === 1 ? all.filter((f) => f.pays === pay[0].n).pop() : undefined
    if (one && !/够不够|如果|要是|万一/.test(text)) {
      const ok = one.name.endsWith('还剩')
      if (/(不够|不足)/.test(text) ? ok : /够(还|用|的|了)|足够/.test(text) && !ok) bad.push(ok ? `${pay[0].n}是够还的` : `${pay[0].n}不够还`)
    }
    if (credit && !pay.length && !/够不够|如果|要是|万一/.test(text)) {
      if (/(不够|不足|缺钱)/.test(text) && credit.said === ENOUGH) bad.push('钱是够还的')
      if (/(钱|余额|完全|足|都)够|够(还|用|的|了)/.test(text) && !/不够/.test(text) && credit.said === SHORT) bad.push('钱不够还')
    }
  }
}
/** 白条「够不够」两种结论的认法（lookup.ts 的 credit 用） */
export const ENOUGH = '还完(?:这期|本期|白条)?(?:后|之后)?(?:账户里)?还剩下?'
export const SHORT = '(?:还缺|不够，?还?缺|还差缺)'

/**
 * AI 常把「{a2}」直接写成查到的那个数（「日常开支437.5元」）：逐个试着换成代号，
 * 换完名字、时间、方向、哪一项全都对得上、而且只有一条对得上的，才替它换——不用为这个多跑一趟。
 */
function adopt(raw: string, c: Env, carry: Carry): string {
  let s = raw
  const NUM = /\{[^{}]*\}|¥?\s*(\d[\d,]*(?:\.\d+)?)\s*(元|块钱|块|%|度|笔|天)?/g
  let m: RegExpExecArray | null
  while ((m = NUM.exec(s))) {
    if (!m[1]) continue
    const at = m.index
    const end = at + m[0].length
    const before = s.slice(0, at)
    if (/[\d.\-/+×*=月]$/.test(before.trimEnd()) || /^\s*[+×*=/月日号年\d]/.test(s.slice(end)) || /^\s*[-•*]?\s*$/.test(before) && /^[.、)）]/.test(s.slice(end))) continue
    const n = Number(m[1].replace(/,/g, ''))
    const u = m[2] === '块' || m[2] === '块钱' ? '元' : (m[2] ?? '')
    const hits = new Map<string, { to: string; group: boolean }>()
    const go = (f: Fact, facet: string) => {
      const to = `{${f.key}${facet ? `.${facet}` : ''}}`
      if (!line(`${before}${to}${s.slice(end)}`, c, carry, true).bad.length) hits.set(`${f.name}|${facet}|${f.date ?? ''}|${JSON.stringify(f.range ?? '')}|${f.items.map((x) => x.id).sort().join()}`, { to, group: f.kind !== 'item' })
    }
    for (const f of c.facts.live()) {
      if (f.side === 'user' && !f.note) {
        if (c.free?.mode !== 'card' && (!u || u === f.main.unit || (u === '元' && f.main.unit !== '%')) && f.main.n === n) go(f, '')
        continue
      }
      for (const [facet, v] of [['', f.main] as const, ...Object.entries(f.facets)]) if (u && v.unit === u && Math.abs((MONEY(v) ? Math.abs(v.n) / 100 : v.n) - n) < 1e-9) go(f, facet)
    }
    const list = [...hits.values()]
    const groups = list.filter((x) => x.group)
    const pick = list.length === 1 ? list[0] : groups.length === 1 ? groups[0] : null
    if (!pick) continue
    s = before + pick.to + s.slice(end)
    NUM.lastIndex = at + pick.to.length
  }
  return s
}

// 不用后行断言（?<=）：老一点的 Safari 一遇到就整个脚本报错
const sentences = (s: string) => s.match(/[^。！？!?；;\n]*[。！？!?；;\n]|[^。！？!?；;\n]+$/g) ?? []

/** 「三笔」「两类」：AI 数错了没法核对，换成「几笔」。「第三笔」不动 */
const soften = (s: string) => s.replace(/(第)?([二两三四五六七八九十]+)(?=(笔|类|项|次|顿|件|样|天)(?!费))/g, (all, th) => (th ? all : '几'))

/** 句子写错了、数是对的：App 自己把那几个数写全列出来，用户要的数不能跟着那句话一起没了 */
function plainly(raw: string, c: FillCtx, had: readonly Part[]): Part[] {
  const out: Part[] = []
  let prev: Fact | null = null
  for (const m of raw.matchAll(REF)) {
    const f = c.facts.live(m[1])
    const facet = m[2] && f?.facets[m[2]] ? m[2] : ''
    if (!f || f.side === 'user') continue
    const v = facet ? f.facets[facet] : f.main
    const key = { key: f.key, ...(facet ? { facet } : {}) }
    if ([...had, ...out].some((p) => typeof p !== 'string' && p.key === f.key && p.facet === (facet || undefined))) continue
    const when = v.range ? rangeText(v.range) : f.range ? rangeText(f.range) : f.date ? `${md(f.date)} ` : ''
    const what = v.unit === '%' ? `占${v.of}的` : v.diff ? `${f.vs ? `比${rangeText(f.vs)}` : ''}${v.n > 0 ? '多' : v.n < 0 ? '少' : ''}` : v.range && facet ? '' : (v.pre ?? '')
    const note = !facet && f.note ? `（${f.note}）` : ''
    out.push(out.length ? '，' : '', { text: `${f === prev && !(v.range && facet) ? '' : `${when}${f.name}`}${what}${v.text}${note}`, ...key })
    prev = f
  }
  return out.length ? [...out, /\n$/.test(raw) ? '。\n' : '。'] : []
}

/** 填一段话。错在哪写在 problems 里；drop = true 时不对的句子不要，只把里面的数照实列出来 */
export function fill(text: string, c: FillCtx, drop = false): Filled {
  const out: Filled = { parts: [], problems: [] }
  const env = envOf(c)
  let carry: Carry = { range: '', noted: new Set(), topic: null }
  /** 上一行是「午餐：」这种标题：底下那行不对就连标题一起去掉 */
  let heading = false
  for (const raw of sentences(plainDigits(text))) {
    const s = /\d/.test(raw) ? adopt(raw, env, carry) : raw
    const l = line(s, env, carry)
    if (l.bad.length) {
      out.problems.push(`「${raw.trim().slice(0, 60)}」：${[...new Set(l.bad)].join('；')}`)
      if (drop) {
        // 同一句话里的数只列一遍
        if (heading && /底下放的是/.test(l.bad.join())) out.parts.pop()
        heading = false
        out.parts.push(...plainly(raw, c, out.parts).filter((p) => p !== ''))
        carry = { ...carry, range: '', topic: null }
        continue
      }
    }
    carry = l.carry
    heading = l.parts.length === 1 && !!l.carry.topic
    for (const p of l.parts) if (p !== '') out.parts.push(typeof p === 'string' ? soften(p) : p)
  }
  return out
}

export const textOf = (parts: readonly Part[]): string => parts.map((p) => (typeof p === 'string' ? p : p.text)).join('').trim()

/** 用户这句话里的数（日期不算）：登记成「你说的」，AI 要算、要复述都用代号 */
export function userNumbers(msg: string): string[] {
  const s = plainDigits(msg).replace(/\d{4}-\d{1,2}-\d{1,2}|(?:\d{4}年)?\d{1,2}月(?:\d{1,2}[日号]?)?|\d{1,2}[日号]|\d{1,2}\/\d{1,2}/g, ' ')
  return [...s.matchAll(/(^|[^\d\s)）元块-])?\s*(-?)(\d[\d,]*(?:\.\d+)?)(%|元|块)?/g)].map((m) => `${m[2] && (m[1] || m.index === 0 || /\s/.test(s[m.index])) ? '-' : ''}${m[3].replace(/,/g, '')}${m[4] === '%' ? '%' : m[4] ? '元' : ''}`).slice(0, 8)
}
