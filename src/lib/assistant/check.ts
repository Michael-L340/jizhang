// 助手说出来的钱和百分比，逐个对一遍：必须出现在 App 查到的结果（或用户自己说的话）里。纯函数。
// 2026-12-16 的教训：AI 把「日常 + 非经常 = 82%」说成「日常 + 经常」。现在合计、占比都带着名字给它，要自己凑的用 calc，凑出来没算过的在这里拦下。
const CLAIM = /(¥\s*)?(\d[\d,]*(?:\.\d+)?)\s*(万元|万块|万|元|块|%|％|度)?/g

/** 一段文字里的数（日期、代号不算） */
export function numbersIn(text: string): number[] {
  const t = text.replace(/\d{4}-\d{2}-\d{2}/g, ' ').replace(/"r\d+"/g, ' ')
  return (t.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((x) => Number(x.replace(/,/g, ''))).filter(Number.isFinite)
}

/** 回答里对不上的那几个数（原样的写法，去重） */
export function unverified(reply: string, evidence: readonly string[]): string[] {
  const known = evidence.flatMap(numbersIn)
  const out = new Map<string, number | null>()
  // 回答里写了、而且对得上的钱：「房租1800和结婚600，合计2400」，两个数都在眼前，加减得出来的不算错
  const told: number[] = []
  for (const m of reply.matchAll(CLAIM)) {
    const unit = m[3] ?? ''
    if (!m[1] && !unit) continue // 日期、笔数、天数不查
    const scale = unit.startsWith('万') ? 10000 : 1
    const body = m[2].replace(/,/g, '')
    const v = Number(body)
    const p = 10 ** (body.split('.')[1]?.length ?? 0)
    // 说得比查到的粗一点可以（792.21 说成 792 元），说错不行
    const ok = known.some((k) => Math.abs(Math.round((k / scale) * p) / p - v) < 1e-9)
    const money = unit !== '%' && unit !== '％' && unit !== '度'
    if (!ok) out.set(m[0].trim(), money ? v * scale : null) // 百分比不给凑：82% 就是两个占比加错了人
    else if (money) told.push(v * scale)
  }
  const made = (v: number) => told.some((a, i) => told.some((b, j) => i !== j && (Math.abs(a + b - v) < 0.005 || Math.abs(a - b - v) < 0.005)))
  return [...out].filter(([, v]) => v === null || !made(v)).map(([k]) => k)
}
