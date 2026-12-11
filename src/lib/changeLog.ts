// 设置 → 修改和删除记录（0017，用户 2026-12-10：「修改也计入，修改+删除，二十个」）。纯函数，不依赖 store / api。
//
// 一行（ChangeEntry）= 一次修改或删除，items 存每条记录「改之前的样子」。恢复 = 把它们放回去。
// 已经回到原样的（点了提示条上的撤销、手动改回去了）不列出来（isMoot），不用另外记「撤销过」。
import type { Account, ChangeEntry, ChangeItem, MeterReading, Transaction } from '../types'
import { isCredit } from './compute'

/** 列出来几行（用户定的「二十个」） */
export const SHOW = 20
/** 云端最多留几行：比 SHOW 多留一些，外页面下看不见的那几行不占二十行的名额 */
export const KEEP = 40

type Row = Transaction | MeterReading

/** 两份记录是不是一样（可选字段 undefined 和 null 当一样：缓存、编辑页、云端拉回来的写法不一） */
export function sameRow(a: Row | null | undefined, b: Row | null | undefined): boolean {
  if (!a || !b) return !a && !b
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const k of keys) {
    const x = (a as unknown as Record<string, unknown>)[k] ?? null
    const y = (b as unknown as Record<string, unknown>)[k] ?? null
    if (x === y) continue
    if (JSON.stringify(x) !== JSON.stringify(y)) return false
  }
  return true
}

export interface Current {
  tx: Map<string, Transaction>
  mr: Map<string, MeterReading>
}

export function currentOf(txs: readonly Transaction[], readings: readonly MeterReading[]): Current {
  return { tx: new Map(txs.map((t) => [t.id, t])), mr: new Map(readings.map((r) => [r.id, r])) }
}

export function nowOf(it: ChangeItem, cur: Current): Row | null {
  return (it.table === 'transactions' ? cur.tx.get(it.id) : cur.mr.get(it.id)) ?? null
}

/** 每一条都已经是改之前的样子了（撤销过、改回去了、删了又恢复了）：这一行不用再列 */
export function isMoot(e: ChangeEntry, cur: Current): boolean {
  return e.items.every((it) => sameRow(nowOf(it, cur), it.before))
}

/** 外页面看得见这一笔吗（和 facade.outerList 同一条：藏掉的、非白条账户的真实校准都不给看） */
function outerOk(t: Transaction | null, credit: Set<string>): boolean {
  if (!t) return true
  return !t.hidden && !(t.type === 'adjust' && t.account_id !== null && !credit.has(t.account_id))
}

/**
 * 页面上列哪几行：新的在前、去掉已经回到原样的、最多 SHOW 行。
 * 外页面下，改之前或现在有一边外页面看不见的整行不列（「外面隐藏」只在里页面出现，CLAUDE.md 死规则）。
 */
export function visibleEntries(log: readonly ChangeEntry[], cur: Current, accounts: readonly Account[], mode: 'inner' | 'outer'): ChangeEntry[] {
  const credit = new Set(accounts.filter(isCredit).map((a) => a.id))
  const ok = (e: ChangeEntry) =>
    mode === 'inner' ||
    e.items.every((it) => it.table !== 'transactions' || (outerOk(it.before, credit) && outerOk(cur.tx.get(it.id) ?? null, credit)))
  return [...log]
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1))
    .filter((e) => !isMoot(e, cur) && ok(e))
    .slice(0, SHOW)
}

/** 超出 KEEP 的老记录（要删掉的 id），新的留着 */
export function overflow(log: readonly ChangeEntry[]): string[] {
  return [...log].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1)).slice(KEEP).map((e) => e.id)
}

/**
 * 记一次改动之前先看：这一下是不是把上一次改动原样改了回去（点了提示条上的「撤销」、或者自己又改回来）。
 * 是的话返回那一行的 id：删掉它、这一下也不记——不然撤销一次就多出一行「改回去」。
 * 只看最近一次动到这个 id 的那一行，而且要它整行都回到原样了。
 */
export function revertedBy(log: readonly ChangeEntry[], table: ChangeItem['table'], id: string, next: Row | null, cur: Current): string | null {
  const last = [...log].filter((e) => e.items.some((it) => it.table === table && it.id === id)).sort((a, b) => (a.at < b.at ? 1 : -1))[0]
  if (!last) return null
  const after: Current = { tx: new Map(cur.tx), mr: new Map(cur.mr) }
  const m = (table === 'transactions' ? after.tx : after.mr) as Map<string, Row>
  if (next) m.set(id, next)
  else m.delete(id)
  return isMoot(last, after) ? last.id : null
}

export type RestoreOp =
  | { table: ChangeItem['table']; op: 'add' | 'put'; row: Row }
  | { table: ChangeItem['table']; op: 'del'; id: string }

/**
 * 恢复这一行要做的事（按 items 的顺序）：改之前没有的删掉、删掉了的加回去、改过的改回去；已经是原样的跳过。
 * undo = 恢复之后想撤销，要把现在的样子放回去（同一个形状的一行）。
 */
export function restorePlan(e: ChangeEntry, cur: Current): { ops: RestoreOp[]; undo: ChangeItem[] } {
  const ops: RestoreOp[] = []
  const undo: ChangeItem[] = []
  for (const it of e.items) {
    const now = nowOf(it, cur)
    if (sameRow(now, it.before)) continue
    undo.push({ table: it.table, id: it.id, before: now } as ChangeItem)
    if (!it.before) ops.push({ table: it.table, op: 'del', id: it.id })
    else ops.push({ table: it.table, op: now ? 'put' : 'add', row: it.before })
  }
  return { ops, undo }
}

/** 编辑页那几个字段，按这个顺序列「改了什么」 */
const FIELDS: [keyof Transaction, string][] = [
  ['date', '日期'],
  ['amount', '金额'],
  ['type', '类型'],
  ['category_id', '分类'],
  ['account_id', '账户'],
  ['to_account_id', '转入'],
  ['note', '备注'],
  ['installments', '分期'],
  ['is_offset', '抵消'],
  ['settles', '勾选'],
  ['settle_parts', '勾选'],
  ['due_shift', '账期'],
  ['hidden', '外面隐藏'],
  ['prepaid_face', '摊销'],
  ['prepaid_closed', '不再摊销'],
]

export interface FieldChange {
  label: string
  from: string
  to: string
}

const TYPE_NAME: Record<string, string> = { expense: '支出', income: '收入', transfer: '转账', adjust: '校准' }

/**
 * 一条流水从 a 改成 b，改了哪几样（给人看的字）。外页面不列「外面隐藏」那一项。
 * 金额写成「25.00」，分类写全名（「餐饮 · 午饭」），空着的写「无」。
 */
export function txChanges(
  a: Transaction,
  b: Transaction,
  names: { account: (id: string | null) => string; category: (id: string | null) => string; yuan: (cents: number) => string; date: (ymd: string) => string },
  mode: 'inner' | 'outer',
): FieldChange[] {
  const out: FieldChange[] = []
  const seen = new Set<string>()
  for (const [k, label] of FIELDS) {
    if (k === 'hidden' && mode === 'outer') continue
    const x = (a[k] ?? null) as unknown
    const y = (b[k] ?? null) as unknown
    if (JSON.stringify(x) === JSON.stringify(y)) continue
    if (seen.has(label)) continue
    seen.add(label)
    const show = (v: unknown): string => {
      if (v === null || v === '' || v === false) return k === 'hidden' || k === 'is_offset' || k === 'prepaid_closed' ? '关' : k === 'due_shift' ? '本期' : '无'
      if (v === true) return '开'
      switch (k) {
        case 'amount':
        case 'prepaid_face':
          return names.yuan(v as number)
        case 'date':
          return names.date(v as string)
        case 'type':
          return TYPE_NAME[v as string] ?? String(v)
        case 'category_id':
          return names.category(v as string)
        case 'account_id':
        case 'to_account_id':
          return names.account(v as string)
        case 'installments':
          return `${v}期`
        case 'settles':
        case 'settle_parts':
          return `${(v as unknown[]).length}项`
        case 'due_shift':
          return v === 1 ? '下一期' : '本期'
        default:
          return String(v)
      }
    }
    out.push({ label, from: show(x), to: show(y) })
  }
  return out
}
