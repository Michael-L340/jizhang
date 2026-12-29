/// <reference types="node" />
// 每一页停在哪（用户 2026-12-29：「只有要么很久没动静，要么我再点击底栏，才滚回上面」，选的 10 分钟）。
// 用户视角：走一遍「在哪页滑到哪 → 去哪 → 回来看到哪」。Shell 怎么接这几个函数没有 DOM 测不了，守源码。
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import { forgetAllScroll, noteDays, noteScroll, type Place, recallScroll, SCROLL_TTL_MS, scrollOnNav, staleAfterAway } from './scrollMemory'

const MIN = 60_000

/** 模拟 Shell：记着上一次在哪，每次路由变了问一下滚到哪，滚完当成一次滚动记下来 */
function shell(mode = 'outer') {
  let prev: Place | null = null
  let top = 0
  let n = 0
  const go = (pathname: string, at: number, o: { search?: string; type?: string; sameKey?: boolean; mode?: string; reset?: boolean } = {}) => {
    const m = o.mode ?? mode
    const key = o.sameKey && prev ? prev.key : `k${++n}`
    const t = scrollOnNav(prev, { pathname, key, mode: m, navigationType: o.type ?? 'PUSH', search: o.search ?? '', reset: o.reset ?? false }, at)
    prev = { pathname, key, mode: m }
    if (t !== null) top = t
    noteScroll(pathname, top, at, m)
    return t
  }
  const scroll = (to: number, at: number) => {
    top = to
    noteScroll(prev!.pathname, to, at, prev!.mode)
  }
  return { go, scroll, top: () => top }
}

beforeEach(() => forgetAllScroll())

describe('切页回到上次停的位置', () => {
  it('流水页滑到中间 → 点底栏去统计 → 点底栏回流水：还在中间', () => {
    // 变异：scrollOnNav 最后一行返回 0（改前「一换页就回顶上」）→ 红
    const s = shell()
    s.go('/ledger', 0)
    s.scroll(1800, 1 * MIN)
    s.go('/stats', 2 * MIN)
    expect(s.top()).toBe(0)
    s.scroll(600, 3 * MIN)
    s.go('/ledger', 4 * MIN)
    expect(s.top()).toBe(1800)
    s.go('/stats', 5 * MIN)
    expect(s.top()).toBe(600)
  })

  it('离开不到 10 分钟回来还在；超过 10 分钟从头开始。按离开那一刻算，不按最后一次滑动', () => {
    // 变异：recallScroll 不看时间 → 第二段红；Shell 离开时不 leavePage（按最后一次滑动算）→ 第一段红
    const s = shell()
    s.go('/ledger', 0)
    s.scroll(1800, 0)
    s.go('/stats', 30 * MIN) // 在流水页停了半小时没滑，然后才走
    s.go('/ledger', 30 * MIN + SCROLL_TTL_MS)
    expect(s.top()).toBe(1800)
    s.go('/stats', 50 * MIN)
    s.go('/ledger', 50 * MIN + SCROLL_TTL_MS + 1)
    expect(s.top()).toBe(0)
  })

  it('App 切走超过 10 分钟再回来：当前这一页回到顶上，别的页也忘掉；没超过就不动', () => {
    // 变异：staleAfterAway 永远 false → 红
    const s = shell()
    s.go('/stats', 0)
    s.scroll(500, 0)
    s.go('/ledger', MIN)
    s.scroll(900, MIN)
    expect(staleAfterAway(MIN, MIN + SCROLL_TTL_MS)).toBe(false)
    expect(staleAfterAway(null, 99 * MIN)).toBe(false)
    expect(staleAfterAway(MIN, MIN + SCROLL_TTL_MS + 1)).toBe(true)
    s.go('/stats', 12 * MIN)
    expect(s.top()).toBe(0)
  })

  it('去记一笔页（Shell 整个卸掉）再回来：接着停在原来的位置', () => {
    // 变异：Shell 刚挂上（prev = null）时不 recall、直接回顶上 → 红
    const s = shell()
    s.go('/ledger', 0)
    s.scroll(1200, MIN)
    const back = shell()
    back.go('/ledger', 2 * MIN)
    expect(back.top()).toBe(1200)
  })
})

describe('不插手、从头开始的几种', () => {
  it('流水页收下跳转参数后清地址栏（同一页 replace）：不动，不跟「滚到那一天」抢', () => {
    // 变异：同一页 replace 也去 recall → 返回的是数字不是 null，红（这就是用户 2026-12-29 截图那个 bug）
    const s = shell()
    s.go('/stats', 0)
    expect(s.go('/ledger', MIN, { search: '?ym=2026-12&date=2026-12-09&cat=all' })).toBe(0)
    expect(s.go('/ledger', MIN, { type: 'REPLACE' })).toBeNull()
  })

  it('带参数跳进来（图上点进某一天、饼图点进某个分类）从顶上开始，不用上次的位置', () => {
    // 变异：不看 search → 红
    const s = shell()
    s.go('/ledger', 0)
    s.scroll(2000, 0)
    s.go('/stats', MIN)
    s.go('/ledger', 2 * MIN, { search: '?ym=2026-12&cat=lunch' })
    expect(s.top()).toBe(0)
  })

  it('再点一下底栏（同一页 replace，带 resetAt）：回顶上', () => {
    // 变异：去掉 reset 那条 → 同一页 replace 不插手，红
    const s = shell()
    s.go('/', 0)
    s.scroll(700, 0)
    expect(s.go('/', MIN, { type: 'REPLACE', reset: true })).toBe(0)
  })

  it('在进阶分析点「统计」（统计标签再点一下）：统计页回顶上，不回上次的位置；进阶分析的位置照样记着', () => {
    // 变异：reset 排在「recall」后面或去掉 → 红
    const s = shell()
    s.go('/stats', 0)
    s.scroll(900, 0)
    s.go('/stats/more', MIN)
    s.scroll(2500, MIN)
    s.go('/stats', 2 * MIN, { reset: true })
    expect(s.top()).toBe(0)
    s.go('/stats/more', 3 * MIN)
    expect(s.top()).toBe(2500)
  })

  it('切换里外：当前这一页回到顶上；里页面记的位置外页面不认', () => {
    // 变异：scrollOnNav 不比 mode → 第一条红；recallScroll 不比 mode → 第二条红
    const s = shell('inner')
    s.go('/ledger', 0)
    s.scroll(3000, 0)
    expect(s.go('/ledger', MIN, { sameKey: true, mode: 'outer' })).toBe(0)
    expect(recallScroll('/ledger', MIN, 'outer')?.top ?? null).toBe(0)
    const t = shell('inner')
    t.go('/stats', 0)
    t.scroll(800, 0)
    expect(recallScroll('/stats', MIN, 'outer')).toBeNull()
  })

  it('流水页记着画到了多少天，换了里外不带过去', () => {
    noteDays('/ledger', 120, 0, 'inner')
    expect(recallScroll('/ledger', MIN, 'inner')?.days).toBe(120)
    noteDays('/ledger', 40, MIN, 'outer')
    noteScroll('/ledger', 300, MIN, 'outer')
    expect(recallScroll('/ledger', MIN, 'outer')?.days).toBe(40)
  })
})

describe('页面接的是这一套', () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')

  it('底栏：在进阶分析点「统计」带 resetAt 回统计页（push，按返回还能回进阶分析）', () => {
    // 变异：TabBar 去掉这一支 → 红
    expect(read('../components/TabBar.tsx')).toMatch(/\} else if \(t\.to === '\/stats' && isStatsPath\(pathname\)\) \{\s+\/\/[^\n]*\n\s+\/\/[^\n]*\n\s+e\.preventDefault\(\)\s+nav\(STATS_ROOT, \{ state: \{ resetAt: Date\.now\(\) \} \}\)/)
  })

  it('Shell：路由一变问 scrollOnNav，滚动、离开、切到后台都记', () => {
    // 变异：Shell 写回自己判断、不记滚动 → 红
    const src = read('../App.tsx')
    expect(src).toMatch(/const top = scrollOnNav\(prev\.current, \{ pathname, key, mode, navigationType, search, reset \}, Date\.now\(\)\)/)
    // 按返回回到带 resetAt 的那一条不算点底栏。变异：去掉 POP 那半句 → 红
    expect(src).toMatch(/const reset = Boolean\(\(state as \{ resetAt\?: number \} \| null\)\?\.resetAt\) && navigationType !== 'POP'/)
    expect(src).toMatch(/if \(top !== null\) mainRef\.current\?\.scrollTo\(\{ top \}\)/)
    expect(src).toMatch(/noteScroll\(here\.current\.pathname, el\.scrollTop, Date\.now\(\), here\.current\.mode\)/)
    expect(src).toMatch(/leavePage\(here\.current\.pathname, Date\.now\(\)\)/)
    expect(src).toMatch(/staleAfterAway\(hiddenAt, Date\.now\(\)\)/)
  })

  it('页面自己不再记位置、不再恢复位置（不然又和 Shell 抢）；流水页只剩「滚到那一天」', () => {
    // 变异：流水页留着原来那句 scrollTo({ top: resume?.top ?? 0 }) → 红
    const ledger = read('../pages/Ledger.tsx')
    expect(ledger).not.toMatch(/scrollTo\(\{ top: resume/)
    expect(ledger.match(/scrollTo\(/g)?.length).toBe(1)
    expect(read('../pages/StatsMore.tsx')).not.toMatch(/scrollTo\(|savedScroll/)
    expect(read('../pages/Ledger.tsx')).toMatch(/params\.toString\(\) \? null : recallScroll\('\/ledger', Date\.now\(\), mode\)/)
  })
})
