// 勾了单 / 挂着差额的白条还款只在白条面板里改（用户 2026-12-09 选的「甲」）：在记一笔页改金额，差额校准不会跟着变
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Account, Transaction } from '../types'
import { editPathOf, panelRepayOf, repayDiffsOf } from './repayLink'

const bank: Account = { id: 'bank', name: '中国银行', kind: 'bank', sort: 1, is_archived: false, repay_day: null, facade_offset: null, defer_after_repay: null }
const jd: Account = { id: 'jd', name: '京东白条', kind: 'credit', sort: 5, is_archived: false, repay_day: 17, facade_offset: null, defer_after_repay: null }
const accounts = [bank, jd]
const base = { to_account_id: null, category_id: null, note: null, installments: null, settles: null, settle_parts: null, hidden: null, is_offset: null, created_at: '2026-12-09T01:00:00.000Z' }
const tx = (o: Partial<Transaction> & Pick<Transaction, 'id' | 'type' | 'amount'>): Transaction => ({ ...base, date: '2026-12-09', account_id: 'jd', ...o }) as Transaction
const A = tx({ id: 'a', type: 'expense', amount: 1000, category_id: 'c' })
const ticked = tx({ id: 'p1', type: 'transfer', amount: 2900, account_id: 'bank', to_account_id: 'jd', settles: ['a'] })
const diff = tx({ id: 'd1', type: 'adjust', amount: 100, settles: ['p1'] })
const parts = tx({ id: 'p2', type: 'transfer', amount: 100, account_id: 'bank', to_account_id: 'jd', settle_parts: ['a#2'] })
const plain = tx({ id: 'p3', type: 'transfer', amount: 500, account_id: 'bank', to_account_id: 'jd' })
const toBank = tx({ id: 'p4', type: 'transfer', amount: 500, account_id: 'jd', to_account_id: 'bank', settles: ['a'] })
const orphan = tx({ id: 'd2', type: 'adjust', amount: 100, settles: ['gone'] })
const txs = [A, ticked, diff, parts, plain, toBank, orphan]

describe('哪些流水点进去改要跳白条面板', () => {
  it('勾了单的、勾了分期的、挂着差额的还款，和差额校准本身 → 白条面板；别的照旧进记一笔页', () => {
    expect(editPathOf(ticked, txs, accounts)).toBe('/accounts?repay=p1')
    expect(editPathOf(parts, txs, accounts)).toBe('/accounts?repay=p2')
    expect(editPathOf(diff, txs, accounts)).toBe('/accounts?repay=p1') // 点差额 = 改它挂着的那笔还款
    const diffOnly = tx({ id: 'p5', type: 'transfer', amount: 900, account_id: 'bank', to_account_id: 'jd' })
    const d5 = tx({ id: 'd5', type: 'adjust', amount: -100, settles: ['p5'] })
    expect(panelRepayOf(diffOnly, [...txs, diffOnly, d5], accounts)).toBe(diffOnly) // 没勾、只挂着差额的也算
    expect(editPathOf(plain, txs, accounts)).toBe('/add?id=p3')
    expect(editPathOf(toBank, txs, accounts)).toBe('/add?id=p4') // 不是还进白条的转账
    expect(editPathOf(orphan, txs, accounts)).toBe('/add?id=d2') // 还款删了、只剩差额：当普通校准
    expect(editPathOf(A, txs, accounts)).toBe('/add?id=a')
  })
  it('删还款时一起删的差额：只认挂在这笔上的', () => {
    expect(repayDiffsOf(ticked, txs, accounts).map((t) => t.id)).toEqual(['d1'])
    expect(repayDiffsOf(plain, txs, accounts)).toEqual([])
    expect(repayDiffsOf(diff, txs, accounts)).toEqual([])
  })
  it('三个入口都走它：流水页点一行、左右滑「编辑」、直接打开记一笔页', () => {
    const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8')
    expect(read('../pages/Ledger.tsx')).toContain('onClick={() => nav(editPathOf(t, txs, allAccounts))}')
    expect(read('../components/TxSwipe.tsx')).toContain("if (action === 'edit') nav(editPathOf(tx, st.transactions, st.accounts))")
    expect(read('../components/TxSwipe.tsx')).toContain('repayDiffsOf(tx, st.transactions, st.accounts)')
    // 从流水页跳进来的面板：用户在面板里换了事做（取消、核对待还、再点「账户」）就不再「关了回流水页」（2026-12-09 审查抓到的）
    const acc = read('../pages/Accounts.tsx')
    expect(acc.match(/dropBack\(\)/g)?.length).toBeGreaterThanOrEqual(3)
    expect(acc).toContain("const acc0 = t?.to_account_id ? accMap.get(t.to_account_id) : undefined") // 归档的白条也能打开
    expect(read('../pages/Entry.tsx')).toContain('if (editing && panelRepayOf(editing, txs, allAccounts)) nav(editPathOf(editing, txs, allAccounts), { replace: true })')
  })
})
