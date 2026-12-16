// 账本的指纹：任何一笔、任何一项改了都会变。助手拿它判断「以前查的数还作不作数」。纯函数。
import type { LookCtx } from './lookup'

export function stampOf(c: Pick<LookCtx, 'book' | 'pool' | 'cats' | 'accounts' | 'meterDays' | 'meterSpecs' | 'avgDays' | 'todayYmd' | 'byRepay'>): string {
  let a = 5381
  let b = 52711
  const eat = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const k = s.charCodeAt(i)
      a = (a * 33) ^ k
      b = (b * 31) ^ k
    }
    a |= 0
    b |= 0
  }
  for (const t of c.pool) eat(JSON.stringify(t))
  // 统计口径（白条按还款日、利息进哪类）变了，原始记录不变、这本账会变
  for (const t of c.book) eat(`${t.id}|${t.date}|${t.amount}|${t.category_id}`)
  eat(JSON.stringify([c.cats, c.accounts, c.meterDays, c.meterSpecs, c.avgDays, c.todayYmd, c.byRepay]))
  return `${c.pool.length}.${a}.${b}`
}
