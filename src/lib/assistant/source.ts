// 点一个数字，看它由哪几笔组成。等式：列出来的 + 后来改过或删掉的 = 这个数（source.test.ts 守着）。纯函数。
import type { Fact } from './registry'
import type { Account, Transaction } from '../../types'

export interface SourceRow {
  key: string
  /** 流水；账户余额那种没有流水，写账户名 */
  t?: Transaction
  acc?: string
  /** 计在哪天（白条按还款日拆的、指定抵哪一笔的，和记的那天不一样） */
  day?: string
  cents: number
}

export function sourceRows(f: Fact, pool: readonly Transaction[], accounts: readonly Account[]): { rows: SourceRow[]; gone: number } {
  if (f.side === 'power' || f.main.unit !== '元') return { rows: [], gone: 0 }
  const txById = new Map(pool.map((t) => [t.id, t]))
  const accById = new Map(accounts.map((a) => [`账户${a.id}`, a.name]))
  const m = new Map<string, SourceRow>()
  let gone = 0
  for (const x of f.items) {
    const t = txById.get(x.id)
    const acc = accById.get(x.id)
    if (!t && !acc) {
      gone += x.cents
      continue
    }
    // 退款写它自己的日子（钱虽然算回被抵的那天）
    const day = t ? (t.is_offset !== true && /^\d{4}-/.test(x.day) ? x.day.slice(0, 10) : t.date) : undefined
    const key = `${x.id}|${day ?? ''}`
    const had = m.get(key)
    if (had) had.cents += x.cents
    else m.set(key, { key, t, acc, day, cents: x.cents })
  }
  return { rows: [...m.values()].filter((r) => r.cents !== 0 || r.acc).sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents)), gone }
}
