// 每一页停在哪。几页共用 App.tsx 的 Shell 里同一个滚动容器（.app-main），所以由 Shell 统一记、统一滚。
//
// 用户 2026-12-29：「只有要么很久没动静，要么我再点击底栏，才滚回上面」。所以：
// - 切页（点底栏、点进一笔再返回、从别的页点回来）都回到这一页上次停的位置；
// - 离开这一页超过 SCROLL_TTL_MS（用户选的 10 分钟）、App 切走超过这么久，才从头开始；
// - 已经在这一页、再点一下底栏，回到顶上：走 hooks.ts 的 useTabReset，这里只是不插手；
// - 带参数跳进来的（统计图点进流水页某一天、饼图点进某个分类、助手带日期范围）是去看指定的东西，
//   从顶上开始，由那一页自己定位；
// - 切换里外从头开始，里页面记的位置外页面不认（每个位置记着是哪种模式下记的）。
// 只放内存：App 被系统关掉再打开，本来就从首页开始。
//
// 以前是「一换页就滚回顶上」，流水页收下跳转参数后清地址栏（同一页 replace）也被当成换页，
// 和「滚到那一天」抢先后，从图上点进来多半停在最顶上。

export const SCROLL_TTL_MS = 10 * 60_000

type Spot = { top: number; at: number; mode: string; days?: number }

const spots = new Map<string, Spot>()

/** 滚动时记下来（at = 最后一次在这一页的时间） */
export function noteScroll(path: string, top: number, now: number, mode: string): void {
  const s = spots.get(path)
  spots.set(path, { top, at: now, mode, days: s && s.mode === mode ? s.days : undefined })
}

/** 流水页另外记画到了多少天：回来时先画出这么多，才滚得到原来的位置 */
export function noteDays(path: string, days: number, now: number, mode: string): void {
  const s = spots.get(path)
  spots.set(path, s && s.mode === mode ? { ...s, days } : { top: 0, at: now, mode, days })
}

/** 离开这一页：从这一刻起算多久没来 */
export function leavePage(path: string, now: number): void {
  const s = spots.get(path)
  if (s) s.at = now
}

/** 这一页上次停在哪；没去过、过了 10 分钟、换过里外 → null（从头开始） */
export function recallScroll(path: string, now: number, mode: string): Spot | null {
  const s = spots.get(path)
  if (!s) return null
  if (s.mode !== mode || now - s.at > SCROLL_TTL_MS) {
    spots.delete(path)
    return null
  }
  return s
}

/** App 切走超过 10 分钟再回来：全部忘掉，当前这一页回到顶上 */
export function staleAfterAway(hiddenAt: number | null, now: number): boolean {
  if (hiddenAt === null || now - hiddenAt <= SCROLL_TTL_MS) return false
  spots.clear()
  return true
}

/** 测试用 */
export function forgetAllScroll(): void {
  spots.clear()
}

export type Place = { pathname: string; key: string; mode: string }

/**
 * 路由变了（或切换了里外）之后滚到哪。返回 null = 不动。
 * @param prev 上一次在哪（Shell 刚挂上时是 null：冷启动、从记一笔页回来）
 * @param now.reset 点底栏要回顶上（state 带 resetAt、而且不是按返回回到这一条）
 */
export function scrollOnNav(prev: Place | null, now: Place & { navigationType: string; search: string; reset: boolean }, at: number): number | null {
  if (prev && prev.mode !== now.mode) return 0
  // 地址没变（StrictMode 重跑一遍）
  if (prev && prev.key === now.key) return null
  if (prev && prev.pathname !== now.pathname) leavePage(prev.pathname, at)
  if (now.reset) return 0
  // 同一页 replace 换了地址（流水页收下跳转参数后清地址栏）：不插手，不跟「滚到那一天」抢
  if (prev && prev.pathname === now.pathname && now.navigationType === 'REPLACE') return null
  if (now.search) return 0
  return recallScroll(now.pathname, at, now.mode)?.top ?? 0
}
