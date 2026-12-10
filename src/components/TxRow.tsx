import type { Account, Category, Transaction } from '../types'
import { AccountIcon } from './AccountIcon'
import { CatIcon } from './CatIcon'
import { categoryColor, childShade } from '../lib/palette'
import { guessIcon } from '../lib/icons'
import { fmtYuan } from '../lib/money'
import { enteredLabel } from '../lib/date'

interface Props {
  tx: Transaction
  accounts: Map<string, Account>
  categories: Map<string, Category>
  onClick?: () => void
  showDate?: string
  /** 这笔抵消抵的是哪一笔（lib/offset.offsetLinks，按当前模式那本账算的） */
  origin?: Transaction | null
  /** 这一笔被别的抵消抵掉了多少（分）：退款写「已退」，垫付写「已扣」 */
  taken?: number
  /** 点「抵 11/26 兰州拉面」跳到那一笔 */
  onOrigin?: () => void
  /** 甲（白条支出按还款日算）的小标签：下单那笔「已按还款日计 ¥X」、还款那笔「计入 衣服 ¥X」 */
  repayTag?: string
  /** 点那个小标签（还款那笔：跳到下单那天） */
  onRepayTag?: () => void
  /** 不显示右下角的录入时间（修改记录页：卡片顶上已经写了修改时间，两个时间放一起容易看混） */
  noEntered?: boolean
  /** 代替第二行的账户名（扣储值那笔不挂账户，写「扣 海底捞储值」） */
  sub?: string
}

export function describeTx(tx: Transaction, accounts: Map<string, Account>, categories: Map<string, Category>) {
  const acc = tx.account_id ? accounts.get(tx.account_id)?.name ?? '未知账户' : '未指定账户'
  if (tx.type === 'transfer') {
    const to = tx.to_account_id ? accounts.get(tx.to_account_id)?.name ?? '未知账户' : '?'
    return { icon: '🔁', title: '转账', sub: `${acc} → ${to}`, tint: '#7c5cff' }
  }
  if (tx.type === 'adjust') {
    return { icon: '⚖️', title: tx.amount === 0 ? '余额核对' : '余额校准', sub: acc, tint: '#b8860b' }
  }
  const c = tx.category_id ? categories.get(tx.category_id) : undefined
  const parent = c?.parent_id ? categories.get(c.parent_id) : c
  const title = c ? (c.parent_id ? `${parent?.name ?? ''} · ${c.name}` : c.name) : '未分类'
  // 图标优先用二级自己的，其次按二级的名字猜，最后才退回一级的。
  // 只用一级的话，「日常开支 · 午餐 / 早餐 / 通勤交通」连着几行长得一模一样。
  const own = c?.parent_id ? c.icon ?? guessIcon(c.name) : null
  const rootColor = parent ? categoryColor(parent.name) : '#7a808c'
  return {
    icon: own ?? parent?.icon ?? guessIcon(parent?.name ?? '') ?? (tx.type === 'income' ? '💰' : '🧾'),
    title,
    sub: acc,
    // 底色仍来自一级分类，一眼还能看出属于哪个大类；二级之间用同色系的深浅区分
    tint: c?.parent_id ? childShade(rootColor, c.sort) : rootColor,
  }
}

export function amountClass(tx: Transaction): string {
  if (tx.type === 'expense') return 'text-expense'
  if (tx.type === 'income') return 'text-income'
  if (tx.type === 'transfer') return 'text-transfer'
  return 'text-adjust'
}

export function amountText(tx: Transaction): string {
  // 0 不带正负号：储值全部扣完时，充值那行留下的是 0（审查抓到「-0.00」）
  if (tx.type === 'expense') return tx.amount === 0 ? fmtYuan(0) : `-${fmtYuan(tx.amount)}`
  if (tx.type === 'income') return tx.amount === 0 ? fmtYuan(0) : `+${fmtYuan(tx.amount)}`
  if (tx.type === 'adjust') return fmtYuan(tx.amount, { sign: true })
  return fmtYuan(tx.amount)
}

export function TxRow({ tx, accounts, categories, onClick, showDate, origin, taken, onOrigin, repayTag, onRepayTag, noEntered, sub }: Props) {
  const d = describeTx(tx, accounts, categories)
  const muted = tx.type === 'adjust' && tx.amount === 0
  return (
    <button type="button" onClick={onClick} className={`w-full flex items-center gap-3 px-4 py-3 text-left active:bg-bg ${muted ? 'opacity-60' : ''}`}>
      {tx.type === 'transfer' || tx.type === 'adjust' ? (
        <AccountIcon name={accounts.get(tx.account_id ?? '')?.name ?? ''} />
      ) : (
        <span className="w-10 h-10 rounded-full flex items-center justify-center text-[23px] leading-none shrink-0" style={{ background: `${d.tint}1f` }}>
          {/* icon 既可能是 emoji 也可能是 img:xxx（用户自己做的图），两种排版差得远，统一走 CatIcon */}
          <CatIcon icon={d.icon} size={30} />
        </span>
      )}
      <span className="flex-1 min-w-0">
        <span className="block truncate text-[15px]">
          {d.title}
          {/* 「外面隐藏」的记号。外页面的账本里根本没有这种行（facade.outerTxs），所以它只会出现在里页面 */}
          {tx.hidden ? <span className="ml-1.5 align-[1px] text-[10px] text-muted border border-line rounded px-1">隐</span> : null}
          {tx.is_offset && (tx.type === 'income' || tx.type === 'expense') ? (
            <span className="ml-1.5 align-[1px] text-[10px] text-brand-ink border border-brand rounded px-1">{tx.type === 'income' ? '抵支出' : '抵收入'}</span>
          ) : null}
          {taken ? <span className="ml-1.5 align-[1px] text-[10px] text-brand-ink border border-brand rounded px-1">{tx.type === 'expense' ? '已退' : '已扣'} {fmtYuan(taken)}</span> : null}
          {repayTag ? (
            <span
              role={onRepayTag ? 'link' : undefined}
              className="ml-1.5 align-[1px] text-[10px] text-brand-ink border border-brand rounded px-1"
              onClick={
                onRepayTag
                  ? (e) => {
                      e.stopPropagation()
                      onRepayTag()
                    }
                  : undefined
              }
            >
              {repayTag}
              {onRepayTag ? ' ›' : ''}
            </span>
          ) : null}
        </span>
        <span className="block truncate text-xs text-muted">
          {origin ? (
            // 行本身是按钮，这里不能再套按钮：用 span 接点击、拦住冒泡（否则先打开了编辑页）
            <span
              role="link"
              className="text-brand-ink"
              onClick={(e) => {
                e.stopPropagation()
                onOrigin?.()
              }}
            >
              抵 {Number(origin.date.slice(5, 7))}/{Number(origin.date.slice(8, 10))} {origin.note || describeTx(origin, accounts, categories).title} ›{' '}
            </span>
          ) : null}
          {showDate ? `${showDate} · ` : ''}
          {sub ?? d.sub}
          {tx.note ? ` · ${tx.note}` : ''}
        </span>
      </span>
      <span className="text-right shrink-0">
        <span className={`block num text-[15px] font-medium ${amountClass(tx)}`}>{amountText(tx)}</span>
        {/* created_at 是录入时刻，改一笔不会刷新它（updateTx 显式排除了这一列）。
            同一天只显示时分，跨天补记的才带上月日。 */}
        {noEntered ? null : <span className="block num text-[10px] text-muted leading-tight">{enteredLabel(tx.created_at, tx.date)}</span>}
      </span>
    </button>
  )
}
