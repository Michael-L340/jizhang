import type { Account, Transaction } from '../types'
import { repayDiffOf } from './compute'

/**
 * 白条还款只在白条面板里改（用户 2026-12-09 选的「甲」）。
 *
 * 勾了单（settles / settle_parts）或挂着差额校准的还款，金额、勾选、差额三样连在一起：在记一笔页改了金额，
 * 差额校准不会跟着变，勾的单照样整单算还清——面板「还差」和账户欠款就差出一截。所以这几种还款（和它的差额校准）
 * 点进去改，一律跳到白条面板的「编辑还款」，规矩只写一份。普通还款（没勾、没差额）照旧进记一笔页。
 */
export function panelRepayOf(t: Transaction, txs: readonly Transaction[], accounts: readonly Account[]): Transaction | null {
  const credit = (id: string | null) => (id ? accounts.find((a) => a.id === id && a.kind === 'credit') ?? null : null)
  if (t.type === 'transfer') {
    const acc = credit(t.to_account_id)
    if (!acc) return null
    if (t.settles?.length || t.settle_parts?.length) return t
    const ids = new Set([t.id])
    return txs.some((d) => repayDiffOf(d, acc, ids) === t.id) ? t : null
  }
  // 差额校准本身：跳去改它挂着的那笔还款（还款被删了、只剩它的，当普通校准）
  if (t.type === 'adjust') {
    const acc = credit(t.account_id)
    const id = t.settles?.[0]
    if (!acc || !id) return null
    const repay = txs.find((x) => x.id === id && x.type === 'transfer' && x.to_account_id === acc.id)
    return repay && repayDiffOf(t, acc, new Set([repay.id])) === repay.id ? repay : null
  }
  return null
}

/** 点一条流水去哪儿改：白条面板（上面那几种还款）或记一笔页 */
export function editPathOf(t: Transaction, txs: readonly Transaction[], accounts: readonly Account[]): string {
  const repay = panelRepayOf(t, txs, accounts)
  return repay ? `/accounts?repay=${repay.id}` : `/add?id=${t.id}`
}

/** 挂在这笔还款上的差额校准：删还款时一起删，不然剩一条没头没尾的校准去抵别的单 */
export function repayDiffsOf(repay: Transaction, txs: readonly Transaction[], accounts: readonly Account[]): Transaction[] {
  if (repay.type !== 'transfer') return []
  const acc = accounts.find((a) => a.id === repay.to_account_id && a.kind === 'credit')
  if (!acc) return []
  const ids = new Set([repay.id])
  return txs.filter((d) => repayDiffOf(d, acc, ids) === repay.id)
}
