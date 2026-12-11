// 记账卡片：AI 说的名字 → 真实的分类 / 账户 id，再校验成 App 能存的一笔 Transaction。纯函数。
// 规矩和记一笔页（Entry.tsx 的 validate / save）一致：金额 > 0、转账两头都要且不同、
// 分期只给白条上的支出、期数 1–60 且不超过金额的分数、抵消的分类用另一边的。
// 储值（2026-12-11）：「午餐20摊销」「午餐20抵扣」= 扣储值（不挂账户、settles = [那笔储值]，扣哪一笔没点名就让用户在卡片上挑）；
// 「理发店充500送100」= 开一笔储值（prepaid_face = 到账）。规矩照记一笔页（lib/prepaid.ts），存的时候 store 的总闸再查一遍。
import { childrenOf, findAccount, findCat } from './book'
import type { DraftInput } from './protocol'
import { categoryKindOf } from '../compute'
import { fmtYuan, parseAiYuan } from '../money'
import { prepaidCards, prepaidChoices, type PrepaidCard } from '../prepaid'
import type { Account, Category, CatKind, Transaction } from '../../types'

export type DraftStatus = 'pending' | 'saving' | 'saved' | 'void'

export interface Draft {
  /** 对话里的代号（d1、d2…），AI 改卡片时用它指名 */
  key: string
  /** 存进去时用的流水 id：建卡时就定下，重试保存还是同一个，不会变两条 */
  txId: string
  kind: 'expense' | 'income' | 'transfer'
  offset: boolean
  parentId: string | null
  childId: string | null
  /** 这个一级下面有二级、还没选（AI 没给或给的对不上）：卡片上让用户挑，挑之前不能存 */
  needChild: boolean
  /** 用户明确选了「不细分」 */
  noChild: boolean
  amount: number | null
  accountId: string | null
  toAccountId: string | null
  installments: number
  date: string
  note: string
  status: DraftStatus
  /** 储值：'charge' = 这一笔是充值 / 预收；'use' = 从储值里扣（不挂账户）；没有 = 普通的。和抵消互斥 */
  pp?: 'charge' | 'use' | null
  /** 扣哪一笔储值（那组里任意一笔的 id）；没选 = null，卡片上让用户挑 */
  ppId?: string | null
  /** 充值的到账金额（分，送的算在里面）；null = 和实付一样 */
  face?: number | null
}

export interface DraftCtx {
  cats: readonly Category[]
  accounts: readonly Account[]
  /** 一级分类 id → 最近一次用的账户 id（book.lastAccountByParent） */
  lastAcc: ReadonlyMap<string, string>
  todayYmd: string
  /** 扣储值用：当前模式下看得见的原始流水（facade.outerList，和记一笔页的 vtxs 一样；不能用 outerBook，它已经把储值那行换成留下的数） */
  pool?: readonly Transaction[]
}

/** 储值叫什么（和记一笔页一样：备注，没备注用分类名） */
export function ppNameOf(r: Transaction, cats: readonly Category[]): string {
  return r.note || cats.find((c) => c.id === r.category_id)?.name || '未分类'
}

/** 这一边能扣的储值（没「不再摊销」的），最近充的在前 */
export function ppOpenCards(ctx: Pick<DraftCtx, 'pool'>, side: 'expense' | 'income'): PrepaidCard[] {
  return prepaidChoices(prepaidCards(ctx.pool ?? []), side).open
}

const normName = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '').replace(/(储值|会员卡|卡)$/, '')

/** 用户点名扣哪一笔（「扣食堂卡」）→ 那一组；名字一样的只有一组才算，否则看互相包含、只有一组才算；对不上 = null（让用户挑） */
export function matchCard(name: string, cards: readonly PrepaidCard[], cats: readonly Category[]): PrepaidCard | null {
  const n = normName(name)
  if (!n) return null
  const names = (c: PrepaidCard) => c.parts.map((p) => normName(ppNameOf(p.r, cats)))
  const exact = cards.filter((c) => names(c).includes(n))
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return null
  const loose = cards.filter((c) => names(c).some((k) => k && (k.includes(n) || n.includes(k))))
  return loose.length === 1 ? loose[0] : null
}

/** 这张扣储值卡片存下去之后：计多少、超出余额多少、那组还剩多少（拿真算法把整本账跑一遍，同记一笔页的 ppSim） */
export function ppSimOf(d: Draft, ctx: Pick<DraftCtx, 'pool'>): { card: PrepaidCard; counted: number; over: number; left: number } | null {
  if (d.pp !== 'use' || !d.ppId || d.kind === 'transfer') return null
  const pool = ctx.pool ?? []
  const card = prepaidCards(pool).get(d.ppId)
  if (!card || card.r.type !== d.kind) return null
  if (d.amount === null || d.amount <= 0) return { card, counted: 0, over: 0, left: card.left }
  const draft: Transaction = { id: d.txId, date: d.date, type: d.kind, amount: d.amount, account_id: null, to_account_id: null, category_id: d.childId ?? d.parentId, note: null, installments: null, settles: [d.ppId], hidden: null, is_offset: null, created_at: '9999-12-31T00:00:00Z' }
  const c = prepaidCards([...pool.filter((t) => t.id !== d.txId), draft]).get(d.ppId)
  const u = c?.uses.find((x) => x.tx.id === d.txId)
  return u && c ? { card: c, counted: u.counted, over: u.over, left: c.left } : null
}

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`

/** 这张卡的分类该从哪一边选：普通收支 = 自己那边，抵消 = 另一边，转账没有分类 */
export const catSideOf = (d: Pick<Draft, 'kind' | 'offset'>): CatKind | null => (d.kind === 'transfer' ? null : categoryKindOf({ type: d.kind, is_offset: d.offset }))

const isCredit = (accounts: readonly Account[], id: string | null) => Boolean(id && accounts.find((a) => a.id === id)?.kind === 'credit')

export function makeDraft(input: DraftInput, ctx: DraftCtx, key: string, txId: string): Draft {
  const base: Draft = {
    key,
    txId,
    kind: input.kind,
    offset: input.offset,
    parentId: null,
    childId: null,
    needChild: false,
    noChild: false,
    amount: parseAiYuan(input.amount),
    accountId: null,
    toAccountId: null,
    installments: 1,
    date: input.date && input.date <= ctx.todayYmd ? input.date : ctx.todayYmd,
    note: input.note,
    status: 'pending',
  }
  if (input.kind === 'transfer') {
    base.accountId = findAccount(ctx.accounts, input.account)?.id ?? null
    const to = findAccount(ctx.accounts, input.toAccount)?.id ?? null
    base.toAccountId = to && to !== base.accountId ? to : null
    return base
  }
  const side = catSideOf(base)!
  const c = findCat(ctx.cats, side, input.parent, input.child)
  if (c.ok) {
    base.parentId = c.parent.id
    base.childId = c.child?.id ?? null
    base.needChild = c.needChild
  }
  base.accountId = findAccount(ctx.accounts, input.account)?.id ?? (base.parentId ? ctx.lastAcc.get(base.parentId) ?? null : null)
  // 默认账户可能已经归档了
  if (base.accountId && !ctx.accounts.some((a) => a.id === base.accountId && !a.is_archived)) base.accountId = null
  if (base.kind === 'expense' && !base.offset && isCredit(ctx.accounts, base.accountId)) base.installments = input.installments
  if (input.prepaid === 'use') {
    // 扣储值：不挂账户（钱在充值那天已经出去了），和抵消、分期互斥；点名了扣哪一笔就认，没点名让用户挑
    Object.assign(base, { pp: 'use', offset: false, accountId: null, installments: 1, ppId: matchCard(input.card ?? '', ppOpenCards(ctx, input.kind), ctx.cats)?.r.id ?? null })
  } else if (input.prepaid === 'charge' && !base.offset) {
    const face = parseAiYuan(input.face)
    Object.assign(base, { pp: 'charge', installments: 1, face: face !== null && face > 0 ? face : null })
  }
  return base
}

/** 能不能存；不能就说为什么（显示在卡片上，「记上」灰着） */
export function draftProblem(d: Draft, ctx: Pick<DraftCtx, 'accounts' | 'cats' | 'todayYmd' | 'pool'>): string | null {
  if (d.amount === null || d.amount <= 0) return '金额有误，请修改'
  if (d.date > ctx.todayYmd) return '日期不能晚于今天'
  if (d.kind === 'transfer') {
    if (!d.accountId || !d.toAccountId) return '请选择转出、转入账户'
    if (d.accountId === d.toAccountId) return '转出和转入账户不能相同'
    return null
  }
  if (!d.parentId) return '请选择分类'
  const side = catSideOf(d)
  const parent = ctx.cats.find((c) => c.id === d.parentId)
  if (!parent || parent.kind !== side || parent.is_archived) return '请选择分类'
  if (d.childId) {
    const child = ctx.cats.find((c) => c.id === d.childId)
    if (!child || child.parent_id !== d.parentId || child.is_archived) return '请选择分类'
  } else if (d.needChild && !d.noChild && childrenOf(ctx.cats, d.parentId).length) return '请选择二级分类'
  if (d.installments > 1) {
    if (d.kind !== 'expense' || d.offset || d.pp || !isCredit(ctx.accounts, d.accountId)) return '仅白条支出可分期'
    if (d.installments > 60 || d.installments > d.amount) return '期数有误'
  }
  if (d.pp === 'charge') {
    if (isCredit(ctx.accounts, d.accountId)) return '白条不能做摊销'
    if (d.face != null && d.face < d.amount) return '到账金额不能少于实付'
  }
  if (d.pp === 'use') {
    const sim = ppSimOf(d, ctx)
    if (!sim) return '请选择扣哪一笔储值'
    // 组里充值日期最早的那笔是 r（prepaid.PrepaidCard）
    if (d.date < sim.card.r.date) return `扣储值的日子不能早于储值那天（${md(sim.card.r.date)}）`
    if (sim.over > 0) return `余额不够，还差¥${fmtYuan(sim.over)}`
  }
  return null
}

/** 卡片 → 一笔流水（和记一笔页拼出来的字段一模一样；hidden 永远不打，「外面隐藏」只在记一笔页里设） */
export function draftToTx(d: Draft, accounts: readonly Account[], createdAt: string): Transaction {
  const transfer = d.kind === 'transfer'
  const use = !transfer && d.pp === 'use' && Boolean(d.ppId)
  const charge = !transfer && d.pp === 'charge'
  return {
    id: d.txId,
    date: d.date,
    type: d.kind,
    amount: d.amount ?? 0,
    // 扣储值不挂账户（记一笔页同样）
    account_id: use ? null : d.accountId,
    to_account_id: transfer ? d.toAccountId : null,
    category_id: transfer ? null : d.childId ?? d.parentId,
    note: d.note.trim() || null,
    installments: !transfer && !use && isCredit(accounts, d.accountId) ? d.installments : null,
    // 扣储值存扣的是哪一笔（prepaid.prepaidIdOf 只认这一列）
    settles: use ? [d.ppId as string] : null,
    hidden: null,
    is_offset: !transfer && d.offset && !d.pp ? true : null,
    prepaid_face: charge ? (d.face ?? d.amount ?? 0) : null,
    prepaid_closed: null,
    created_at: createdAt,
  }
}
