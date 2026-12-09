import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocation } from 'react-router-dom'
import type { Account, Category } from '../types'
import { useStore } from './store'
import { packRecent, RECENT_MS, unpackRecent } from './recent'
import { byRepayOn, interestCatOf } from './prefs'
import type { RepayOpts } from './byRepay'

export function useAccountMap(): Map<string, Account> {
  const accounts = useStore((s) => s.accounts)
  return useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts])
}

export function useCategoryMap(): Map<string, Category> {
  const categories = useStore((s) => s.categories)
  return useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories])
}

export function useOnline(): boolean {
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine)
  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])
  return online
}

/** 记住用户的选择：切页面再回来保持原样，重开 App 也还在 */
export function usePersistedState<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key)
      return raw === null ? initial : (JSON.parse(raw) as T)
    } catch {
      return initial
    }
  })
  const set = useCallback(
    (next: T) => {
      setValue(next)
      try {
        localStorage.setItem(key, JSON.stringify(next))
      } catch {
        /* 存储被禁用时只保留内存里的值 */
      }
    },
    [key],
  )
  return [value, set]
}

/**
 * 最近用过就保留的状态：切页面、点进一笔再回来还在；超过 RECENT_MS 没碰就回到默认。
 * 给「当前看的月份」「搜索词」这种属于本次使用的东西用；长期偏好用 usePersistedState。
 * 打开时还新鲜就顺手续期，连着用就一直不丢。
 */
export function useRecentState<T>(key: string, initial: T | (() => T)): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    let raw: string | null = null
    try {
      raw = localStorage.getItem(key)
    } catch {
      /* 存储被禁用 */
    }
    const kept = unpackRecent<T>(raw, Date.now(), RECENT_MS)
    if (kept === undefined) return typeof initial === 'function' ? (initial as () => T)() : initial
    saveRecent(key, kept)
    return kept
  })
  const set = useCallback(
    (next: T) => {
      setValue(next)
      saveRecent(key, next)
    },
    [key],
  )
  return [value, set]
}

function saveRecent(key: string, value: unknown) {
  try {
    localStorage.setItem(key, packRecent(value, Date.now()))
  } catch {
    /* ignore */
  }
}

/** 读写 localStorage 的小工具，失败时静默 */
export function loadLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? { ...fallback, ...(JSON.parse(raw) as T) } : fallback
  } catch {
    return fallback
  }
}

export function saveLocal(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* ignore */
  }
}

/**
 * 底部标签被再点一次时「回到这一页刚打开的样子」。
 * TabBar 会原地 replace 并换一个 resetAt 时间戳（路由没变、state 变了），靠它触发。
 *
 * 滚回顶部是四页共同的，放在这里做；各页自己要清什么状态写在 onReset 里。
 * 依赖只放 resetAt：onReset 每次渲染都是新函数，放进依赖会让 effect 每次都跑。
 */
const handledTabResets = new Set<string>()

export function useTabReset(onReset?: () => void): void {
  const location = useLocation()
  const resetAt = (location.state as { resetAt?: number } | null)?.resetAt
  useEffect(() => {
    if (!resetAt) return
    const token = `${location.key}:${resetAt}`
    if (handledTabResets.has(token)) return
    handledTabResets.add(token)
    onReset?.()
    document.querySelector('.app-main')?.scrollTo({ top: 0 })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetAt])
}

/**
 * 软键盘弹起时屏幕上还看得见的那一块（visualViewport），没弹键盘时为 null。
 * iOS 主屏 App 弹键盘时布局视口不缩，position:fixed 贴底的弹层整块被键盘盖住，
 * 助手的输入框就在键盘底下、看不见自己打了什么（用户 2026-12-09 截图）。
 * 弹层拿到它就把自己摆进这一块里。两指放大时也会变小，那时不算键盘，返回 null。
 */
export function useKeyboardViewport(active: boolean): { top: number; height: number } | null {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null)
  useEffect(() => {
    const vv = typeof window === 'undefined' ? undefined : window.visualViewport
    if (!active || !vv) {
      setBox(null)
      return
    }
    const update = () => {
      const covered = window.innerHeight - vv.height - vv.offsetTop
      const keyboard = vv.scale < 1.01 && (covered > 80 || vv.offsetTop > 0)
      setBox((prev) => {
        if (!keyboard) return null
        const next = { top: Math.round(vv.offsetTop), height: Math.round(vv.height) }
        return prev && prev.top === next.top && prev.height === next.height ? prev : next
      })
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [active])
  return box
}

/**
 * 甲「白条支出按还款日算」开着就给 outerBook 的第五个参数，关着是 null（设置 → 参数，lib/byRepay.ts）。
 * 统计、首页、流水、进阶分析、助手都用它，几处的数才对得上。
 */
export function useRepayOpts(): RepayOpts | null {
  const prefs = useStore((s) => s.prefs)
  const categories = useStore((s) => s.categories)
  const accounts = useStore((s) => s.accounts)
  const on = byRepayOn(prefs)
  const interestCat = interestCatOf(prefs, categories)
  // 归档了的白条照样拆（不然它的单在统计页拆、在首页不拆，见 RepayOpts.credits）
  const credits = useMemo(() => accounts.filter((a) => a.kind === 'credit'), [accounts])
  return useMemo(() => (on ? { interestCat, credits } : null), [on, interestCat, credits])
}
