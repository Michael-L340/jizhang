// 助手要算数时，算式交给 App 算（AI 自己心算会错）。只认数字和 + - * / ( )，不用 eval。纯函数。
export function calcExpr(src: string): number | null {
  const s = src.replace(/[,，\s]/g, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/（/g, '(').replace(/）/g, ')')
  if (!s || s.length > 200) return null
  let i = 0
  let bad = false
  const atom = (): number => {
    if (s[i] === '-') {
      i++
      return -atom()
    }
    if (s[i] === '(') {
      i++
      const v = add()
      if (s[i++] !== ')') bad = true
      return v
    }
    const m = /^\d+(\.\d+)?/.exec(s.slice(i))
    if (!m) {
      bad = true
      return 0
    }
    i += m[0].length
    return Number(m[0])
  }
  const mul = (): number => {
    let v = atom()
    while (!bad && (s[i] === '*' || s[i] === '/')) v = s[i++] === '*' ? v * atom() : v / atom()
    return v
  }
  const add = (): number => {
    let v = mul()
    while (!bad && (s[i] === '+' || s[i] === '-')) v = s[i++] === '+' ? v + mul() : v - mul()
    return v
  }
  const v = add()
  if (bad || i !== s.length || !Number.isFinite(v)) return null
  return Math.round((v + Number.EPSILON) * 100) / 100
}
