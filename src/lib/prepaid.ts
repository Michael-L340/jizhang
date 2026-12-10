// 储值（0018，2026-12-10 用户看可点原型定的）。纯函数，不依赖 store / api。
//
// 记法：
// - 储值 = 一笔普通收入或支出，带 `prepaid_face`（到账金额，含赠送）。钱照常从账户扣（或进账户）。
// - 扣储值 = 同一边的一笔收支，**不挂账户**，`settles = [某笔储值的 id]`，金额 = 原价（店里扣的）。
// - 校准储值余额 = 一条**不挂账户**的 adjust，`settles = [某笔储值的 id]`，**`prepaid_face` = 平台显示的余额**（用户 2026-12-10 选「存显示余额」：
//   之后补记校准之前的扣费，校准后的余额不跟着变）；amount 只是记的时候差了多少（旧版本、修改记录看它），算法不用。
//   没有 prepaid_face 的（开发中的旧记录）按 amount 当差额。
//   **只改余额，不算收支、不设上限**（用户 2026-12-10「我是想着不算支出的」「我都校准了你还限制我吗」）：
//   校准之后比例换成「卡里剩下的钱 ÷ 校准后的余额」，以后的扣费按新比例折算——少了每顿略贵、多了略便宜，用完照样一分不差。
// - 合并（用户 2026-12-10：旧的剩 5 元、又充了一笔，平台显示合在一起的余额）：储值那笔自己的 `settles = [另一笔储值的 id]`
//   = 和它并在一起（储值和抵消互斥，储值那笔的 settles 本来空着）。连起来的几笔是一组，扣储值先扣充值日期早的。
//
// 统计口径（用户 2026-12-10：「扣费是 x 乘以比例的结果 a，就按 a 入账，充值那天 = 300 − Σa」）：
// - 每笔扣储值计 a = 原价 × 比例，算在它自己那天、自己的分类。比例 = 实付 / 到账；校准过就是「校准那一刻卡里剩下的钱 / 校准后的余额」
//   （并在一起的各按各的）。没校准过的储值，算出来的数和只有「实付 / 到账」时一模一样。
// - 零头按「这一段里累计到这一笔」四舍五入（一段 = 两次校准之间）：a_i = round(累计_i × 段初的钱 / 段初的余额) − round(累计_{i−1} × …)，
//   所以每一笔储值任何时候 Σa + 留在那天的 = 实付，余额扣到 0 时一分不差（prepaid.test.ts 拿乱账守着）。
//   校准本身计 0，那一下统计页的数一个都不变。校准到 0 时卡里剩下的钱留在储值那天。
// - 储值那天只留「实付 − Σa」。收入储值同理（收入那天变小）。
// - 余额不够不让记（记一笔页拦）；旧数据里超出余额的部分照原价计（over）。
//
// 余额：只有储值那笔动账户。prepaidBook 把储值那笔换成「留在那天的」之后，再在同一天补一条只动余额的
// adjust（id `<储值 id>@pp`），所以每个账户每天的余额都和不换时一模一样；扣储值、校准不挂账户，不动余额。
//
// 储值和「抵消」「外面隐藏」不能同时开（记一笔页互斥），白条账户付的不能开储值，所以这里不管那几种组合。
import type { Transaction } from '../types'
import { fmtYuan } from './money'

export const isPrepaid = (t: Pick<Transaction, 'type' | 'prepaid_face'>): boolean => (t.type === 'expense' || t.type === 'income') && t.prepaid_face != null

/** 这一笔是扣哪一笔储值的（扣储值或校准），对不上就是 null。指的是一组里的哪一笔都行，算的时候按整组 */
export function prepaidIdOf(t: Transaction, byId: ReadonlyMap<string, Transaction>): string | null {
  // 校准的 prepaid_face 是「校准成多少」，不是储值
  if ((t.prepaid_face != null && t.type !== 'adjust') || t.account_id !== null || !t.settles?.length) return null
  const r = byId.get(t.settles[0])
  if (!r || r.id === t.id || !isPrepaid(r)) return null
  if (t.type === 'adjust') return r.id
  if ((t.type !== 'expense' && t.type !== 'income') || t.is_offset === true) return null
  // 只扣同一边的：支出扣支出储值，收入扣收入储值
  return r.type === t.type ? r.id : null
}

/** 一组里的一笔储值 */
export interface PrepaidPart {
  r: Transaction
  paid: number
  face: number
  /** 真扣掉的（到账金额口径） */
  real: number
  /** 校准净减掉的（到账金额口径；校准多了是负的） */
  cal: number
  /** 余额 = 到账 − 真扣的 − 校准净减的 */
  left: number
  /** 留在储值那天的 = 实付 − Σa */
  remain: number
  closed: boolean
  /** 最早一次从它扣钱或校准它的日子（挪它的日期时用） */
  firstUse: string | null
}

export interface PrepaidUse {
  tx: Transaction
  /** 计入收支的（分）：各笔储值折算后的 a 之和，加上超出余额、照原价计的部分；校准永远是 0 */
  counted: number
  /** 超出余额、照原价计的部分 */
  over: number
  /** 是校准（不是扣储值） */
  cal: boolean
  /** 这组储值的余额变了多少（扣 = 正，退回 = 负；校准按当时实际差多少） */
  delta: number
  /** 落在哪几笔储值上：到账金额口径扣了多少（校准加回是负的）、计了多少 */
  parts: { r: Transaction; face: number; counted: number }[]
}

/** 一组储值（没合并的就是一笔）。prepaidCards 的 Map 里组里每一笔的 id 都指着同一个对象 */
export interface PrepaidCard {
  /** 组里充值日期最早的那笔（列表上显示它的名字） */
  r: Transaction
  parts: PrepaidPart[]
  paid: number
  face: number
  /** 余额 */
  left: number
  /** 已经用掉的（到账 − 余额；校准多了可以是负的） */
  used: number
  uses: PrepaidUse[]
  /** 整组都「不再抵扣」 */
  closed: boolean
}

/** 同一天的按录入先后（和白条那边一样的三态比较器） */
const byTime = (a: Transaction, b: Transaction): number =>
  (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** 一笔储值在这一段里的状态：段初卡里的钱 R、段初余额 L、这一段已经扣了 n（到账口径）、累计计了多少 */
interface Seg {
  R: number
  L: number
  n: number
  sumA: number
}
/** 这一段里累计扣 n 一共计多少（n = L 时正好是 R） */
const segScaled = (s: Seg, n: number) => (s.L > 0 ? Math.round((Math.min(Math.max(n, 0), s.L) * s.R) / s.L) : 0)

/** 合并指向的那一笔（同一边的另一笔储值），没有就是 null */
function mergeTargetOf(t: Transaction, prepaid: ReadonlyMap<string, Transaction>): string | null {
  const to = t.settles?.[0]
  const r = to ? prepaid.get(to) : undefined
  return r && r.id !== t.id && r.type === t.type ? r.id : null
}

/** 每一组储值：扣过哪几笔、各计多少、还剩多少。book 要整本（扣它的那几笔要在里面） */
export function prepaidCards(book: readonly Transaction[]): Map<string, PrepaidCard> {
  const prepaid = new Map<string, Transaction>()
  for (const t of book) if (isPrepaid(t)) prepaid.set(t.id, t)
  const out = new Map<string, PrepaidCard>()
  if (!prepaid.size) return out

  // 并查集：合并连起来的是一组
  const up = new Map<string, string>()
  const find = (id: string): string => {
    let x = id
    while (up.get(x) !== x) x = up.get(x)!
    up.set(id, x)
    return x
  }
  for (const id of prepaid.keys()) up.set(id, id)
  for (const t of prepaid.values()) {
    const to = mergeTargetOf(t, prepaid)
    if (to) up.set(find(t.id), find(to))
  }
  const groups = new Map<string, Transaction[]>()
  for (const t of prepaid.values()) {
    const k = find(t.id)
    groups.set(k, [...(groups.get(k) ?? []), t])
  }
  for (const members of groups.values()) {
    members.sort(byTime)
    const parts: PrepaidPart[] = members.map((t) => {
      const face = Math.max(t.prepaid_face!, t.amount)
      return { r: t, paid: t.amount, face, real: 0, cal: 0, left: face, remain: t.amount, closed: t.prepaid_closed === true, firstUse: null }
    })
    const card: PrepaidCard = { r: members[0], parts, paid: 0, face: 0, left: 0, used: 0, uses: [], closed: false }
    for (const t of members) out.set(t.id, card)
  }

  const seg = new Map<PrepaidPart, Seg>()
  for (const c of new Set(out.values())) for (const p of c.parts) seg.set(p, { R: p.paid, L: p.face, n: 0, sumA: 0 })
  const leftOf = (p: PrepaidPart) => {
    const g = seg.get(p)!
    return Math.max(0, g.L - g.n)
  }
  /** 校准：这一段结束，按「剩下的钱 / 新余额」开下一段 */
  const recut = (p: PrepaidPart, d: number) => {
    const g = seg.get(p)!
    const R = g.R - segScaled(g, g.n)
    const L = Math.max(0, g.L - g.n + d)
    seg.set(p, { R, L, n: 0, sumA: g.sumA })
    p.cal -= d
  }

  const byId = new Map(book.map((t) => [t.id, t]))
  for (const t of [...book].sort(byTime)) {
    const rid = prepaidIdOf(t, byId)
    if (!rid) continue
    const c = out.get(rid)!
    // 只从当时已经充了的那几笔里扣（先扣充值日期早的）
    const live = c.parts.filter((p) => p.r.date <= t.date)
    const hits: PrepaidUse['parts'] = []
    if (t.type === 'adjust') {
      // 校准：只改余额、不设上限。少了从早的往后减（减到 0 为止），多了全加在最晚充的那笔上
      // 差多少 = 校准成的数 − 那一刻的余额（只算已经充了的那几笔）
      const diff = t.prepaid_face != null ? t.prepaid_face - live.reduce((x, p) => x + leftOf(p), 0) : t.amount
      for (const p of live) p.firstUse ??= t.date
      if (diff < 0) {
        let d = -diff
        for (const p of live) {
          const k = Math.min(d, leftOf(p))
          if (k <= 0) continue
          recut(p, -k)
          d -= k
          hits.push({ r: p.r, face: k, counted: 0 })
        }
      } else if (diff > 0 && live.length) {
        const p = live[live.length - 1]
        recut(p, diff)
        hits.push({ r: p.r, face: -diff, counted: 0 })
      }
      c.uses.push({ tx: t, counted: 0, over: 0, cal: true, delta: 0 - diff, parts: hits })
      continue
    }
    let rest = t.amount
    let counted = 0
    for (const p of live) {
      const k = Math.min(rest, leftOf(p))
      if (k <= 0) continue
      const g = seg.get(p)!
      const a = segScaled(g, g.n + k) - segScaled(g, g.n)
      g.n += k
      g.sumA += a
      p.real += k
      p.firstUse ??= t.date
      rest -= k
      counted += a
      hits.push({ r: p.r, face: k, counted: a })
    }
    // 余额不够的部分（旧数据、恢复回来的）照原价计
    c.uses.push({ tx: t, counted: counted + rest, over: rest, cal: false, delta: t.amount, parts: hits })
  }

  for (const c of new Set(out.values())) {
    for (const p of c.parts) {
      p.left = p.face - p.real - p.cal
      p.remain = p.paid - seg.get(p)!.sumA
    }
    c.paid = c.parts.reduce((s, p) => s + p.paid, 0)
    c.face = c.parts.reduce((s, p) => s + p.face, 0)
    c.left = c.parts.reduce((s, p) => s + p.left, 0)
    c.used = c.face - c.left
    c.closed = c.parts.every((p) => p.closed)
  }
  return out
}

/** Map 里每组只取一次 */
export const uniqueCards = (cards: ReadonlyMap<string, PrepaidCard>): PrepaidCard[] => [...new Set(cards.values())]

/** 流水页每一行、每日小计用：这一笔在统计里算哪一边、多少（储值 → 留在那天的，扣储值 → a；校准不算收支） */
export function prepaidAmounts(cards: ReadonlyMap<string, PrepaidCard>): Map<string, { type: 'expense' | 'income'; amount: number }> {
  const m = new Map<string, { type: 'expense' | 'income'; amount: number }>()
  for (const c of uniqueCards(cards)) {
    const type = c.r.type as 'expense' | 'income'
    for (const p of c.parts) m.set(p.r.id, { type, amount: p.remain })
    for (const u of c.uses) if (!u.cal) m.set(u.tx.id, { type, amount: u.counted })
  }
  return m
}

/**
 * 统计用的账本：储值那笔换成留在那天的（再补一条只动余额的 adjust），扣储值换成 a；校准原样（不挂账户的 adjust，不算收支也不动余额）。
 * 日期一律不动。没有储值就原样返回同一个数组。
 */
export function prepaidBook(book: Transaction[]): Transaction[] {
  const cards = prepaidCards(book)
  if (!cards.size) return book
  const rep = new Map<string, Transaction[]>()
  for (const c of uniqueCards(cards)) {
    for (const p of c.parts) {
      const moved = p.paid - p.remain
      const keep: Transaction[] = [{ ...p.r, amount: p.remain }]
      if (moved && p.r.account_id) {
        keep.push({ ...p.r, id: `${p.r.id}@pp`, type: 'adjust', amount: p.r.type === 'expense' ? -moved : moved, category_id: null, settles: null, prepaid_face: null, prepaid_closed: null })
      }
      rep.set(p.r.id, keep)
    }
    for (const u of c.uses) if (!u.cal) rep.set(u.tx.id, [{ ...u.tx, amount: u.counted }])
  }
  return book.flatMap((t) => rep.get(t.id) ?? [t])
}

/** 扣储值时列哪几组：同一边、没有整组「不再抵扣」的（正在扣的那组不管关没关都列）；selfId 所在的那组不列 */
export function prepaidChoices(cards: ReadonlyMap<string, PrepaidCard>, type: 'expense' | 'income', opts: { selfId?: string; keep?: string | null } = {}): { open: PrepaidCard[]; closed: PrepaidCard[] } {
  const self = opts.selfId ? cards.get(opts.selfId) : undefined
  const kept = opts.keep ? cards.get(opts.keep) : undefined
  const latest = (c: PrepaidCard) => c.parts[c.parts.length - 1].r
  const mine = uniqueCards(cards)
    .filter((c) => c.r.type === type && c !== self)
    .sort((a, b) => byTime(latest(b), latest(a)))
  return { open: mine.filter((c) => !c.closed || c === kept), closed: mine.filter((c) => c.closed && c !== kept) }
}

/** 删一笔之前：扣过的储值不能删（扣它的那几笔会没了来源） */
export function prepaidBlocksDelete(book: readonly Transaction[], id: string): string | null {
  const t = book.find((x) => x.id === id)
  if (!t || !isPrepaid(t)) return null
  // 和总闸同一个判断（合并过的整组一起看），确认框弹出来之前就说清楚
  const why = prepaidGuard(book, book.filter((x) => x.id !== id))
  return why && /不能删除|取消合并/.test(why) ? `${why}。不用了请在扣储值的列表里长按它，选「不再抵扣」` : why
}

const mdOf = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`

/** 储值相关的记录（储值本身、扣储值、储值校准）：不能「外面隐藏」、不能抵消 */
export function isPrepaidRelated(t: Transaction, byId: ReadonlyMap<string, Transaction>): boolean {
  return t.prepaid_face != null || prepaidIdOf(t, byId) !== null
}

/** 把 t 挪到 date 行不行：扣储值不能早于那组最早的储值，扣过的储值不能挪到第一次从它扣钱的日子之后 */
export function prepaidDateProblem(book: readonly Transaction[], t: Transaction, date: string): string | null {
  const byId = new Map(book.map((x) => [x.id, x]))
  const rid = prepaidIdOf(t, byId)
  if (rid) {
    const c = prepaidCards(book).get(rid)!
    return date < c.r.date ? `扣储值的日子不能早于储值那天（${mdOf(c.r.date)}）` : null
  }
  if (t.prepaid_face == null) return null
  const p = prepaidCards(book)
    .get(t.id)
    ?.parts.find((x) => x.r.id === t.id)
  return p?.firstUse && date > p.firstUse ? `这笔储值${mdOf(p.firstUse)}已经扣过，日子不能挪到那之后` : null
}

/**
 * 合并：把 others 这几组并到 target 那组。返回要改的记录（各组的「头」指向 target 那组的头；并进来的一律恢复抵扣）。
 * 「头」= 组里自己没指向组内别的那笔。
 * 以前单独给某一组做过的校准，存的是「那一组校准成多少」；并起来之后它会被当成整组的余额、吞掉别的组的钱
 * （2026-12-10 复查抓到的），所以一起换算成「那一刻这几组加起来是多少」，合并前后每一刻的余额不变。
 */
export function mergeEdits(book: readonly Transaction[], targetCard: PrepaidCard, otherCards: readonly PrepaidCard[]): Transaction[] {
  // 传进来的可能是别处算的同一组（对象不同），按 id 换成这本账里的
  const cards = prepaidCards(book)
  const target = cards.get(targetCard.r.id)
  if (!target) return []
  const others = otherCards.map((c) => cards.get(c.r.id)).filter((c): c is PrepaidCard => c !== undefined)
  const headOf = (c: PrepaidCard) => {
    const ids = new Set(c.parts.map((p) => p.r.id))
    return c.parts.find((p) => !(p.r.settles?.[0] && ids.has(p.r.settles[0]) && p.r.settles[0] !== p.r.id))?.r ?? c.r
  }
  const to = headOf(target)
  const edits = new Map<string, Transaction>()
  const joined = [target]
  for (const c of others) {
    if (joined.includes(c)) continue
    joined.push(c)
    const h = headOf(c)
    edits.set(h.id, { ...h, settles: [to.id], prepaid_closed: null })
    for (const p of c.parts) if (p.closed && p.r.id !== h.id) edits.set(p.r.id, { ...p.r, prepaid_closed: null })
  }
  if (!edits.size) return []
  for (const p of target.parts) if (p.closed) edits.set(p.r.id, { ...(edits.get(p.r.id) ?? p.r), prepaid_closed: null })
  for (const c of joined)
    for (const u of c.uses) {
      if (!u.cal || u.tx.prepaid_face == null) continue
      // 到这一条为止（含）的账，各组当时的余额加起来
      const upto = prepaidCards(book.filter((t) => byTime(t, u.tx) <= 0))
      const sum = joined.reduce((x, j) => x + (upto.get(j.parts[0].r.id)?.left ?? 0), 0)
      if (sum !== u.tx.prepaid_face) edits.set(u.tx.id, { ...u.tx, prepaid_face: sum })
    }
  return [...edits.values()]
}

/** 取消合并：组里每一笔都不再指向别的 */
export function unmergeEdits(card: PrepaidCard): Transaction[] {
  return card.parts.filter((p) => p.r.settles?.length).map((p) => ({ ...p.r, settles: null }))
}

/** 「不再抵扣 / 恢复抵扣」：整组一起改 */
export function closeEdits(card: PrepaidCard, closed: boolean): Transaction[] {
  return card.parts.filter((p) => p.closed !== closed).map((p) => ({ ...p.r, prepaid_closed: closed ? true : null }))
}

/**
 * 总闸（2026-12-10 两轮审查：改日期、改金额、删校准、撤销、恢复修改记录、取消合并都能绕过「余额不够」）：
 * 一次改动之后，储值的账还说得通吗？不通就返回一句话（store 的 addTx / editTx / removeTx / txBatch 先过它，不通就不写）。
 * - 扣储值超出余额的合计不能变多（超出的按原价计，等于没花的钱进了支出）。按整组比合计，不按单笔：
 *   旧数据本来就有超额时，挪一笔的日子只是换了哪一笔超，不该拦（复查抓到的误拦）；
 * - 扣过或校准过的那一笔储值（按这一笔自己算，不按整组）不能删、不能取消储值、不能改类型；
 * - 拆开一组（取消合并、删掉被指着的那笔）时，原来每一笔扣费、校准落在哪笔储值上、计多少都不能变——
 *   变了就是「一笔扣费一半旧卡一半新卡、拆了分不回去」（用户 2026-12-10：扣过钱的合并不能取消）；
 * - 日子：扣储值、校准不能早于那一组的第一笔充值（早了算不进去、悄悄失效）；合并过、校准过的组，
 *   充值的日子不能挪过校准那天（校准存的是「整组校准成多少」，挪过去整组的数就变了，复查抓到的）。
 * 只比改动前后，旧数据里本来就有的问题不拦（不然那一组什么都改不了）。
 */
export function prepaidGuard(before: readonly Transaction[], after: readonly Transaction[]): string | null {
  // 快路径：改动的那几行前后都和储值无关，就不用算（几千笔的账本每次写入都跑整本太慢，复查量过）
  const bById = new Map(before.map((t) => [t.id, t]))
  const aById = new Map(after.map((t) => [t.id, t]))
  const changed: Transaction[] = []
  for (const t of after) if (bById.get(t.id) !== t) changed.push(t)
  for (const t of before) if (aById.get(t.id) !== t) changed.push(t)
  if (!changed.some((t) => isPrepaid(t) || (t.account_id === null && t.settles?.length))) return null

  const cb = prepaidCards(before)
  const ca = prepaidCards(after)
  const nameOf = (r: Transaction) => r.note || '这笔储值'
  for (const c of uniqueCards(cb)) {
    // 这一组里每笔扣费 / 校准：落在哪几笔上、计多少
    const hit = new Set<string>()
    for (const u of c.uses) for (const h of u.parts) hit.add(h.r.id)
    for (const p of c.parts) {
      if (!(p.real > 0 || p.cal !== 0 || hit.has(p.r.id))) continue
      const now = aById.get(p.r.id)
      if (!now) return c.parts.length > 1 ? `「${nameOf(p.r)}」合并后已经扣过，不能删除` : `「${nameOf(p.r)}」已经扣过，不能删除`
      if (!isPrepaid(now) || now.type !== p.r.type) return `「${nameOf(p.r)}」已经扣过，不能取消储值或改类型`
    }
    if (c.parts.length > 1 && c.uses.length) {
      const live = c.parts.filter((p) => aById.has(p.r.id))
      const g = live.length ? ca.get(live[0].r.id) : undefined
      if (live.some((p) => ca.get(p.r.id) !== g)) {
        // 拆开了：没改过的那几笔扣费落点、计数都得一样
        const sig = (u: PrepaidUse) => `${u.counted}|${u.over}|${u.parts.map((h) => `${h.r.id}:${h.face}:${h.counted}`).join(',')}`
        const nowUse = new Map<string, PrepaidUse>()
        for (const x of uniqueCards(ca)) for (const u of x.uses) nowUse.set(u.tx.id, u)
        for (const u of c.uses) {
          if (aById.get(u.tx.id) !== u.tx) continue
          const v = nowUse.get(u.tx.id)
          if (!v || sig(v) !== sig(u)) return '合并后已经扣过钱，不能取消合并'
        }
      }
    }
  }
  // 日子
  for (const t of changed) {
    const now = aById.get(t.id)
    if (!now || now !== t) continue
    const rid = prepaidIdOf(now, aById)
    if (rid) {
      const g = ca.get(rid)
      if (g && now.date < g.r.date) return now.type === 'adjust' ? `校准的日子不能早于储值那天（${mdOf(g.r.date)}）` : `扣储值的日子不能早于储值那天（${mdOf(g.r.date)}）`
    }
    const was = bById.get(t.id)
    if (isPrepaid(now) && was && isPrepaid(was) && was.date !== now.date) {
      const g = cb.get(t.id)
      // 校准那一刻「已经充了的几笔」变了（挪过了校准那天）
      const cal = g?.uses.find((u) => u.cal && was.date <= u.tx.date !== now.date <= u.tx.date)
      if (cal) return `这笔储值${mdOf(cal.tx.date)}校准过，日子不能挪过那天`
      const p = g?.parts.find((x) => x.r.id === t.id)
      if (p?.firstUse && now.date > p.firstUse) return `这笔储值${mdOf(p.firstUse)}已经扣过，日子不能挪到那之后`
    }
  }
  // 超额：按组比合计（组按 after 里的分；before 里同一批扣费的合计）
  const overB = new Map<string, number>()
  for (const c of uniqueCards(cb)) for (const u of c.uses) overB.set(u.tx.id, u.over)
  for (const c of uniqueCards(ca)) {
    let a = 0
    let b = 0
    for (const u of c.uses) {
      a += u.over
      b += overB.get(u.tx.id) ?? 0
    }
    if (a > b) return `「${c.r.note || '储值'}」余额不够，这样改会超出¥${fmtYuan(a - b)}`
  }
  return null
}
