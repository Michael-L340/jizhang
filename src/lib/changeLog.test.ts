import { describe, expect, it } from 'vitest'
import type { Account, ChangeEntry, Transaction } from '../types'
import { currentOf, isMoot, overflow, restorePlan, sameRow, SHOW, txChanges, visibleEntries } from './changeLog'

const tx = (id: string, over: Partial<Transaction> = {}): Transaction => ({
  id, date: '2026-12-09', type: 'expense', amount: 2500, account_id: 'wx', to_account_id: null, category_id: 'c1', note: null,
  installments: null, settles: null, hidden: null, is_offset: null, created_at: '2026-12-09T04:00:00.000Z', ...over,
})
const acc = (id: string, kind: Account['kind'] = 'wallet'): Account => ({ id, name: id, kind, sort: 1, is_archived: false, repay_day: null, facade_offset: null, defer_after_repay: null })
const ACCS = [acc('wx'), acc('jd', 'credit')]
const del = (id: string, before: Transaction, at = '2026-12-10T01:00:00.000Z'): ChangeEntry => ({ id, at, kind: 'delete', items: [{ table: 'transactions', id: before.id, before }] })
const names = { account: (id: string | null) => id ?? '无', category: (id: string | null) => id ?? '未分类', yuan: (c: number) => (c / 100).toFixed(2), date: (d: string) => d.slice(5) }

describe('修改和删除记录（纯函数）', () => {
  it('sameRow：可选字段 undefined 和 null 当一样，数组按内容比', () => {
    expect(sameRow(tx('a'), { ...tx('a'), due_shift: undefined, settle_parts: null })).toBe(true)
    expect(sameRow(tx('a', { settles: ['x'] }), tx('a', { settles: ['x'] }))).toBe(true)
    expect(sameRow(tx('a', { settles: ['x'] }), tx('a', { settles: ['y'] }))).toBe(false)
  })

  it('已经回到原样的不列；新的在前；最多 SHOW 行', () => {
    const a = tx('a')
    const log = Array.from({ length: SHOW + 3 }, (_, i) => del(`e${String(i).padStart(2, '0')}`, tx(`t${i}`), `2026-12-10T01:${String(i).padStart(2, '0')}:00.000Z`))
    const cur = currentOf([a], [])
    expect(isMoot(del('x', a), cur)).toBe(true)
    const rows = visibleEntries([...log, del('x', a, '2026-12-11T00:00:00.000Z')], cur, ACCS, 'inner')
    expect(rows).toHaveLength(SHOW)
    expect(rows[0].id).toBe(`e${SHOW + 2}`)
  })

  it('外页面：藏起来的、非白条账户的真实校准，整行不列；改了「外面隐藏」的那行也不列', () => {
    // 变异：外页面不过滤 → 藏起来的那笔露出来，红（CLAUDE.md 死规则）
    const hid = tx('h', { hidden: true })
    const adj = tx('j', { type: 'adjust', category_id: null })
    const jdAdj = tx('k', { type: 'adjust', category_id: null, account_id: 'jd' })
    const plain = tx('p')
    const nowHidden = tx('q')
    const log = [del('1', hid), del('2', adj), del('3', jdAdj), del('4', plain), { id: '5', at: '2026-12-10T02:00:00.000Z', kind: 'edit', items: [{ table: 'transactions', id: 'q', before: nowHidden }] } as ChangeEntry]
    const cur = currentOf([{ ...nowHidden, hidden: true }], [])
    expect(visibleEntries(log, cur, ACCS, 'outer').map((e) => e.id).sort()).toEqual(['3', '4'])
    expect(visibleEntries(log, cur, ACCS, 'inner')).toHaveLength(5)
  })

  it('txChanges：只列改了的；外页面不列「外面隐藏」', () => {
    const a = tx('a')
    const b = { ...a, amount: 3000, category_id: 'c2', hidden: true }
    expect(txChanges(a, b, names, 'inner')).toEqual([
      { label: '金额', from: '25.00', to: '30.00' },
      { label: '分类', from: 'c1', to: 'c2' },
      { label: '外面隐藏', from: '关', to: '开' },
    ])
    expect(txChanges(a, b, names, 'outer').map((c) => c.label)).toEqual(['金额', '分类'])
  })

  it('restorePlan：删掉的加回去、改过的改回去、新加的删掉、已是原样的跳过；undo 存现在的样子', () => {
    const r = tx('r', { amount: 3000 })
    const e: ChangeEntry = {
      id: 'e', at: '2026-12-10T01:00:00.000Z', kind: 'edit',
      items: [
        { table: 'transactions', id: 'r', before: r },
        { table: 'transactions', id: 'd', before: null },
        { table: 'transactions', id: 'g', before: tx('g') },
        { table: 'transactions', id: 'same', before: tx('same') },
      ],
    }
    const cur = currentOf([{ ...r, amount: 2900 }, tx('d'), tx('same')], [])
    const { ops, undo } = restorePlan(e, cur)
    expect(ops.map((o) => [o.op, o.op === 'del' ? o.id : o.row.id])).toEqual([['put', 'r'], ['del', 'd'], ['add', 'g']])
    expect(undo.map((u) => [u.id, u.before?.id ?? null])).toEqual([['r', 'r'], ['d', 'd'], ['g', null]])
  })

  it('overflow：超过 40 行删最老的', () => {
    const log = Array.from({ length: 42 }, (_, i) => del(`e${i}`, tx(`t${i}`), `2026-12-10T01:${String(i).padStart(2, '0')}:00.000Z`))
    expect(overflow(log).sort()).toEqual(['e0', 'e1'])
  })
})
