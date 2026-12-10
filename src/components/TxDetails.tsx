// 编辑页底部的「详情」（用户 2026-12-10：流水行上的小标签写不下，「详情默认收起来」「可以联动，我可以点击跳转」）。
// 每一行点了跳到那一笔，那一笔的详情里又能点回来：储值 ↔ 扣它的几笔，白条单 ↔ 还它的还款，抵消 ↔ 被抵的那一笔。
// 只写一句话一行，不堆别的。没有可看的就整块不出现。
import { useState } from 'react'
import { describeTx } from './TxRow'
import { creditPeriods, isCredit, offsetOriginOf } from '../lib/compute'
import { repaySplits, type RepayOpts } from '../lib/byRepay'
import { prepaidCards, prepaidIdOf } from '../lib/prepaid'
import { fmtYuan } from '../lib/money'
import type { Account, Category, Transaction } from '../types'

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`

interface Props {
  tx: Transaction
  /** 当前模式那本账的原始流水（整本） */
  txs: readonly Transaction[]
  accounts: readonly Account[]
  accMap: Map<string, Account>
  catMap: Map<string, Category>
  /** 甲（白条支出按还款日算）开着时给 */
  byRepay: RepayOpts | null
  onOpen: (t: Transaction) => void
}

interface Line {
  to: Transaction
  left: string
  right: string
}

export function TxDetails({ tx, txs, accounts, accMap, catMap, byRepay, onOpen }: Props) {
  const [open, setOpen] = useState(false)
  const head: string[] = []
  const lines: Line[] = []
  const name = (t: Transaction) => t.note || describeTx(t, accMap, catMap).title
  const book = txs as Transaction[]
  const byId = new Map(book.map((t) => [t.id, t]))

  // ---- 储值 ----
  const rid = prepaidIdOf(tx, byId)
  if (tx.prepaid_face != null || rid) {
    const cards = prepaidCards(book)
    const own = tx.prepaid_face != null ? cards.get(tx.id) : undefined
    const part = own?.parts.find((p) => p.r.id === tx.id)
    if (own && part) {
      head.push(`${tx.type === 'income' ? '收到' : '实付'}¥${fmtYuan(part.paid)}${part.face !== part.paid ? ` · 到账¥${fmtYuan(part.face)}` : ''} · 余¥${fmtYuan(part.left)}`)
      if (own.parts.length > 1) {
        head.push(`和${own.parts.length - 1}笔合并 · 共余¥${fmtYuan(own.left)} · 先扣充值早的`)
        for (const p of own.parts) if (p !== part) lines.push({ to: p.r, left: `合并 ${name(p.r)} · ${md(p.r.date)}`, right: `余¥${fmtYuan(p.left)}` })
      }
      for (const u of own.uses) {
        const hit = u.parts.find((x) => x.r.id === tx.id)
        if (!hit) continue
        lines.push(u.cal ? { to: u.tx, left: `${md(u.tx.date)} 校准`, right: `${hit.face > 0 ? '减' : '加'}¥${fmtYuan(Math.abs(hit.face))}` } : { to: u.tx, left: `${md(u.tx.date)} ${name(u.tx)}`, right: `扣¥${fmtYuan(hit.face)}` })
      }
    }
    const c = rid ? cards.get(rid) : undefined
    const u = c?.uses.find((x) => x.tx.id === tx.id)
    if (c && u) {
      if (u.cal) head.push(`${tx.prepaid_face != null ? `校准为¥${fmtYuan(tx.prepaid_face)} · ` : ''}${u.delta > 0 ? `少了¥${fmtYuan(u.delta)}` : u.delta < 0 ? `多了¥${fmtYuan(-u.delta)}` : '无差额'} · 只改余额，不算收支`)
      else head.push(`原价¥${fmtYuan(tx.amount)} · 计¥${fmtYuan(u.counted)}${u.over > 0 ? ` · 超出余额¥${fmtYuan(u.over)}按原价` : ''}`)
      for (const h of u.parts) {
        const p = c.parts.find((x) => x.r.id === h.r.id)!
        const ratio = !u.cal && p.face !== p.paid ? `（按${fmtYuan(p.paid)}/${fmtYuan(p.face)}）` : ''
        lines.push({ to: h.r, left: `${u.cal ? '校准' : '扣自'} ${name(h.r)} · ${md(h.r.date)}`, right: u.cal ? `${h.face > 0 ? '减' : '加'}¥${fmtYuan(Math.abs(h.face))}` : `¥${fmtYuan(h.face)}${ratio ? ` 计¥${fmtYuan(h.counted)}` : ''}` })
      }
      if (!u.parts.length) lines.push({ to: c.r, left: `${u.cal ? '校准' : '扣自'} ${name(c.r)} · ${md(c.r.date)}`, right: `余¥${fmtYuan(c.left)}` })
    }
  }

  // ---- 白条：订单是谁还的、还款还了哪几单 ----
  const credit = accounts.find((a) => isCredit(a) && a.id === (tx.type === 'transfer' ? tx.to_account_id : tx.account_id))
  if (credit && (tx.type === 'expense' || tx.type === 'transfer')) {
    const periods = creditPeriods(book, credit)
    const payer = (src: string) => {
      const p = byId.get(src)
      return p?.type === 'transfer' ? '还款' : p?.type === 'income' ? '退款' : '已付'
    }
    if (tx.type === 'expense' && tx.is_offset !== true) {
      const mine = periods.filter((p) => p.tx.id === tx.id)
      if (mine.length) {
        const paid = mine.reduce((s, p) => s + p.paid, 0)
        head.push(`${mine.length > 1 ? `分${mine.length}期 · ` : ''}已还¥${fmtYuan(paid)}${paid < tx.amount ? ` · 还差¥${fmtYuan(tx.amount - paid)}` : ''}`)
        if (byRepay) {
          const moved = (repaySplits(book, [...accounts], byRepay).get(tx.id) ?? []).filter((x) => x.date !== tx.date)
          if (moved.length) head.push(`按还款日计：${moved.map((x) => `${md(x.date)} ¥${fmtYuan(x.amount)}`).join('、')}`)
        }
        for (const p of mine)
          for (const s of p.paidBy) {
            const to = byId.get(s.src)
            if (to) lines.push({ to, left: `${md(s.date)} ${payer(s.src)}${mine.length > 1 ? ` · 第${p.due.seq}期` : ''}`, right: `¥${fmtYuan(s.cents)}` })
          }
      }
    } else if (tx.type === 'transfer') {
      const by = new Map<string, { t: Transaction; cents: number; seqs: number[] }>()
      for (const p of periods)
        for (const s of p.paidBy) {
          if (s.src !== tx.id) continue
          const e = by.get(p.tx.id) ?? { t: p.tx, cents: 0, seqs: [] }
          e.cents += s.cents
          if (p.due.of > 1) e.seqs.push(p.due.seq)
          by.set(p.tx.id, e)
        }
      if (by.size) head.push(`还了${by.size}单`)
      for (const e of by.values()) lines.push({ to: e.t, left: `${md(e.t.date)} ${name(e.t)}${e.seqs.length ? ` · 第${e.seqs.join('、')}期` : ''}`, right: `¥${fmtYuan(e.cents)}` })
    }
  }

  // ---- 抵消：抵的是哪一笔 / 被哪几笔抵了 ----
  const origin = offsetOriginOf(tx, byId)
  if (origin) lines.push({ to: origin, left: `抵 ${md(origin.date)} ${name(origin)}`, right: `¥${fmtYuan(origin.amount)}` })
  if (tx.is_offset !== true && (tx.type === 'expense' || tx.type === 'income')) {
    for (const t of book)
      if (t.is_offset === true && offsetOriginOf(t, byId)?.id === tx.id) lines.push({ to: t, left: `${md(t.date)} ${name(t)}`, right: `${tx.type === 'expense' ? '退' : '扣'}¥${fmtYuan(t.amount)}` })
  }

  if (!head.length && !lines.length) return null
  return (
    <div className="mt-3">
      <button type="button" className="text-sm text-brand-ink px-1 py-1" onClick={() => setOpen(!open)}>
        详情 {open ? '▴' : '▾'}
      </button>
      {open ? (
        <div className="card mt-1 divide-y divide-line overflow-hidden">
          {head.map((h) => (
            <div key={h} className="px-4 py-2 text-[13px] text-muted num">
              {h}
            </div>
          ))}
          {lines.map((l, i) => (
            <button key={`${l.to.id}${i}`} type="button" className="w-full flex items-center gap-2 px-4 py-2.5 text-sm text-left active:bg-bg" onClick={() => onOpen(l.to)}>
              <span className="flex-1 min-w-0 truncate">{l.left}</span>
              <span className="num shrink-0">{l.right}</span>
              <span className="text-muted">›</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
