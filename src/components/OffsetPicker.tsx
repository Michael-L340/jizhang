import { useEffect, useMemo, useState } from 'react'
import { CatIcon } from './CatIcon'
import { Sheet } from './Sheet'
import { describeTx } from './TxRow'
import { fmtDateZh } from '../lib/date'
import { fmtYuan } from '../lib/money'
import { offsetCandidates, offsetLinks } from '../lib/offsetLink'
import type { SearchNames } from '../lib/search'
import type { Account, Category, Transaction } from '../types'

/** 一次先画这么多行，翻到底再点「再多看一些」：全部支出可能上千笔 */
const PAGE = 60

/**
 * 「抵哪一笔」（用户 2026-12-01 看原型定的）：记一笔页开了「抵消」后点那一行弹出来。
 * 搜索 + 「同一类 / 全部」，最近的在上面；行上带「已退 / 已扣 X」。
 * list 必须是当前模式那本账的列表（外页面 = outerList），藏起来的不能出现。
 */
export function OffsetPicker({
  open,
  onClose,
  list,
  side,
  sameIds,
  sameLabel,
  chosenId,
  selfId,
  accounts,
  categories,
  onPick,
}: {
  open: boolean
  onClose: () => void
  list: Transaction[]
  /** 挑哪一边的：退款挑支出，垫付挑收入 */
  side: 'expense' | 'income'
  /** 「同一类」是哪些分类 id（选了二级就是它，只选了一级就是一级和它下面的二级）；null = 没有这一档 */
  sameIds: ReadonlySet<string> | null
  sameLabel: string
  chosenId: string | null
  selfId?: string
  accounts: Map<string, Account>
  categories: Map<string, Category>
  onPick: (t: Transaction) => void
}) {
  const [scope, setScope] = useState<'same' | 'all'>(sameIds ? 'same' : 'all')
  const [q, setQ] = useState('')
  const [limit, setLimit] = useState(PAGE)
  // 每次打开都从「同一类」、空搜索开始
  useEffect(() => {
    if (!open) return
    setScope(sameIds ? 'same' : 'all')
    setQ('')
    setLimit(PAGE)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  const names: SearchNames = useMemo(
    () => ({
      category: (id) => {
        const c = id ? categories.get(id) : undefined
        if (!c) return ''
        const parent = c.parent_id ? categories.get(c.parent_id) : undefined
        return parent ? `${parent.name} ${c.name}` : c.name
      },
      account: (id) => (id ? accounts.get(id)?.name ?? '' : ''),
    }),
    [accounts, categories],
  )
  const rows = useMemo(
    () => (open ? offsetCandidates(list, side, { catIds: scope === 'same' ? sameIds : null, query: q, names, selfId }) : []),
    [open, list, side, scope, sameIds, q, names, selfId],
  )
  const { takenOf } = useMemo(() => (open ? offsetLinks(list) : { takenOf: new Map<string, number>() }), [open, list])
  const sideName = side === 'expense' ? '支出' : '收入'

  return (
    <Sheet open={open} onClose={onClose} title={`抵哪一笔${sideName}`}>
      <div className="flex items-center gap-2 rounded-xl bg-bg border border-line px-3 py-2 mt-2 mb-2">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-muted shrink-0">
          <circle cx="11" cy="11" r="7" />
          <path d="M20 20l-3.5-3.5" strokeLinecap="round" />
        </svg>
        <input className="flex-1 min-w-0 bg-transparent outline-none text-sm" placeholder="搜备注、分类、账户、金额" value={q} onChange={(e) => setQ(e.target.value)} />
        {q ? (
          <button type="button" className="text-muted text-sm px-1" onClick={() => setQ('')}>
            清空
          </button>
        ) : null}
      </div>
      {q ? null : (
        <div className="flex items-center justify-between mb-2">
          <span className="inline-flex rounded-full bg-bg p-0.5 min-w-0">
            {sameIds ? (
              <button type="button" className={`px-3 py-1.5 rounded-full text-[13px] truncate ${scope === 'same' ? 'bg-ink text-white' : 'text-muted'}`} onClick={() => setScope('same')}>
                同一类 · {sameLabel}
              </button>
            ) : null}
            <button type="button" className={`px-3 py-1.5 rounded-full text-[13px] shrink-0 ${scope === 'all' ? 'bg-ink text-white' : 'text-muted'}`} onClick={() => setScope('all')}>
              全部{sideName}
            </button>
          </span>
          <span className="text-xs text-muted shrink-0 ml-2">最近的在上面</span>
        </div>
      )}
      <div className="rounded-xl border border-line overflow-hidden">
        {rows.length === 0 ? <div className="text-sm text-muted text-center py-8">{q ? '没有找到' : `这一类还没有${sideName}`}</div> : null}
        {rows.slice(0, limit).map((t, i) => {
          const d = describeTx(t, accounts, categories)
          const taken = takenOf.get(t.id) ?? 0
          return (
            <button
              key={t.id}
              type="button"
              className={`w-full flex items-center gap-3 px-3 py-2.5 text-left ${i ? 'border-t border-line' : ''} ${t.id === chosenId ? 'bg-brand-soft' : 'bg-card active:bg-bg'}`}
              onClick={() => onPick(t)}
            >
              <span className="w-9 h-9 rounded-full flex items-center justify-center text-[20px] leading-none shrink-0" style={{ background: `${d.tint}1f` }}>
                <CatIcon icon={d.icon} size={26} />
              </span>
              <span className="flex-1 min-w-0">
                <span className="block text-[14px] truncate">
                  {t.note || d.title}
                  {taken ? <span className="ml-1.5 align-[1px] text-[10px] text-brand-ink border border-brand rounded px-1">{side === 'expense' ? '已退' : '已扣'} {fmtYuan(taken)}</span> : null}
                </span>
                <span className="block text-xs text-muted num truncate">
                  {fmtDateZh(t.date, true)} · {t.note ? `${d.title} · ` : ''}
                  {d.sub}
                </span>
              </span>
              <span className={`num text-[15px] shrink-0 ${side === 'expense' ? 'text-expense' : 'text-income'}`}>
                {side === 'expense' ? '-' : '+'}
                {fmtYuan(t.amount)}
              </span>
            </button>
          )
        })}
      </div>
      {rows.length > limit ? (
        <button type="button" className="w-full text-center text-xs text-brand-ink py-3" onClick={() => setLimit(limit + PAGE)}>
          再多看一些（还有 {rows.length - limit} 笔）
        </button>
      ) : null}
    </Sheet>
  )
}
