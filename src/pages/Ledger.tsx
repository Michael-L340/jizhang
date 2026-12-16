import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useNavigationType, useSearchParams } from 'react-router-dom'
import { AccountIcon } from '../components/AccountIcon'
import { AssistantButton } from '../components/AssistantButton'
import { ChipGroup } from '../components/ChipGroup'
import { MonthPicker } from '../components/MonthPicker'
import { Sheet } from '../components/Sheet'
import { describeTx, TxRow } from '../components/TxRow'
import { TxSwipe } from '../components/TxSwipe'
import { groupByDay, inMonth, monthTotals, splitAccounts } from '../lib/compute'
import type { Category } from '../types'
import { searchTx, type SearchNames } from '../lib/search'
import { fmtDateRel, fmtDateZh, fmtMonthZh, today } from '../lib/date'
import { ALL_MONTHS, daysToShow, monthSections, PAGE_DAYS, ymFromQuery } from '../lib/ledger'
import { offsetLinks } from '../lib/offsetLink'
import { ledgerPosition } from '../lib/ledgerPosition'
import { useAccountMap, useCategoryMap, useRecentState, useTabReset, useRepayOpts } from '../lib/hooks'
import { outerBook, outerList } from '../lib/facade'
import { repayCover } from '../lib/byRepay'
import { prepaidAmounts, prepaidCards, uniqueCards } from '../lib/prepaid'
import type { Transaction } from '../types'
import { CHILD_NONE, CREDIT_ALL, describeFilter, effectiveFilter, filterFromQuery, isFiltered, matchesFilter, NO_FILTER, type LedgerFilter } from '../lib/filter'
import { fmtYuan, parseYuan, yuanPlain } from '../lib/money'
import { useActiveAccounts, useStore } from '../lib/store'
import { editPathOf } from '../lib/repayLink'

const TYPE_OPTS: { id: string; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'expense', label: '支出' },
  { id: 'income', label: '收入' },
  { id: 'transfer', label: '转账' },
  { id: 'adjust', label: '校准' },
]

export function Ledger() {
  const txs = useStore((s) => s.transactions)
  const cats = useStore((s) => s.categories)
  const accounts = useActiveAccounts()
  const allAccounts = useStore((s) => s.accounts)
  const mode = useStore((s) => s.mode)
  const fadj = useStore((s) => s.facade_adjusts)
  const byRepay = useRepayOpts()
  const otxs = useMemo(() => outerBook(txs, accounts, fadj, mode, byRepay), [txs, accounts, fadj, mode, byRepay])
  // 外页面的列表不带任何校准行（真实的、外页面的都不带，用户 2026-09-27 定）。列表、搜索、每日小计全走它，
  // 少了这一条任何一处都能把里页面的校准漏出去。
  const vtxs = useMemo(() => outerList(txs, accounts, mode), [txs, accounts, mode])
  const accMap = useAccountMap()
  const catMap = useCategoryMap()
  const nav = useNavigate()
  const showToast = useStore((s) => s.showToast)

  const [params, setParams] = useSearchParams()
  const { key } = useLocation()
  const navigationType = useNavigationType()
  const [resume] = useState(() => navigationType === 'POP' && ledgerPosition.key === key && ledgerPosition.mode === mode ? { ...ledgerPosition } : null)
  // 月份、搜索词、筛选都是「这次在看什么」：点进一笔改完回来还在，隔几个小时再开就回到全部。
  // 默认看全部、一直往下翻，选了某个月才只看那个月（用户 2026-10-01）。从别的页带参数跳过来时参数优先。
  const [ym, setYm] = useRecentState('jz_ledger_ym', () => ymFromQuery(params.get('ym'), params.get('date')) ?? ALL_MONTHS)
  const all = ym === ALL_MONTHS
  // 全部模式先画多少天，翻到底再加（见 lib/ledger.ts 的 PAGE_DAYS）
  const [limit, setLimit] = useState(resume?.days ?? PAGE_DAYS)
  const moreRef = useRef<HTMLDivElement>(null)
  const [target, setTarget] = useState<string | null>(() => params.get('date'))
  const scrolledFor = useRef<string | null>(null)
  const stickyRef = useRef<HTMLDivElement>(null)

  const broughtWord = useRef(false)

  // 从统计页跳过来时带着 ym / date，点二级分类进来还带着 type / cat / sub；进阶分析的图还会带 cat=all、acc
  useEffect(() => {
    const qYm = params.get('ym')
    const qDate = params.get('date')
    const qCat = params.get('cat')
    // 助手跳过来带日期范围（from / to）：月份切到「全部」，范围交给筛选
    const qRange = params.get('from') || params.get('to')
    // 没带参数就什么都不做：清空参数会让本 effect 再跑一次，
    // 那次不能把刚设好的状态冲掉
    if (!qYm && !qDate && !qCat && !qRange) return
    const jumpYm = ymFromQuery(qYm, qDate) ?? (qRange ? ALL_MONTHS : null)
    if (jumpYm) {
      setYm(jumpYm)
      setTarget(qDate)
      scrolledFor.current = null
    }
    const jumped = filterFromQuery(params)
    if (jumped) {
      // 搜索一开就无视月份，那样带过来的月份和分类会对不上，所以先关掉
      // 例外：助手按关键词查的，连词一起带过来（q），不然点进来是那段时间的全部支出
      const qWord = params.get('q') ?? ''
      setQ(qWord)
      broughtWord.current = qWord !== ''
      setSearchOpen(qWord !== '')
      setFilter(jumped)
    }
    setParams({}, { replace: true })
  }, [params, setParams])
  const [q, setQ] = useRecentState('jz_ledger_q', '')
  const [searchOpen, setSearchOpen] = useRecentState('jz_ledger_searchOpen', false)
  const previousMode = useRef(resume ? mode : null)
  // 退回外页面时清掉搜索词、收起搜索框：里页面搜过藏起来的记录，词留在框里等于把线索摆在外页面上
  useEffect(() => {
    // 刚进这一页、词是助手这一次带过来的：不清（助手的对话一切换里外就清空，带来的词一定是当前模式的）
    const keep = previousMode.current === null && broughtWord.current
    if (mode === 'outer' && previousMode.current !== 'outer' && !keep) {
      setQ('')
      setSearchOpen(false)
    }
    previousMode.current = mode
  }, [mode, setQ, setSearchOpen])
  // 搜索是跨月的——要找三个月前那笔窗帘钱，不该先翻到那个月。
  // 所以一旦输入内容，月份就不参与过滤了，顶上的月份选择器也收起来。
  const searching = q.trim() !== ''
  const [filter, setFilter] = useRecentState<LedgerFilter>('jz_ledger_filter', NO_FILTER)
  // 外页面下「只看隐藏的」一律当没开（理由见 effectiveFilter）。列表、标签、合计全用 eff，不用 filter
  const eff = useMemo(() => effectiveFilter(filter, mode), [filter, mode])
  const { type, accountId, parentId, childId } = filter
  const setHiddenOnly = (hiddenOnly: boolean) => setFilter({ ...filter, hiddenOnly })
  const setType = (type: string) => setFilter({ ...filter, type })
  const setAccountId = (accountId: string) => setFilter({ ...filter, accountId })
  // 换一级分类就把二级清掉：上一个一级的二级挂在新一级下面是筛不出东西的
  const setParentId = (parentId: string) => setFilter({ ...filter, parentId, childId: 'all' })
  const setChildId = (childId: string) => setFilter({ ...filter, childId })
  const amountBad = filter.minCents != null && filter.maxCents != null && filter.minCents > filter.maxCents
  const dateBad = Boolean(filter.fromDate && filter.toDate && filter.fromDate > filter.toDate)
  const [open, setOpen] = useState(false)

  // 搜索结果里点某一天的标题：退出搜索、清掉筛选，回到全部流水并定位到那一天（用户 2026-10-09 要的）
  function gotoDay(date: string) {
    setQ('')
    setSearchOpen(false)
    setFilter(NO_FILTER)
    setYm(ALL_MONTHS)
    setTarget(date)
    scrolledFor.current = null
  }

  // 再点一次「流水」回到默认：全部月份、不筛选、不搜索、滚回顶部。
  // 这里连月份一起重置——统计页刻意不重置（那是用户挑的趋势区间），
  // 而流水页的「默认」就是全部流水。
  useTabReset(() => {
    setYm(ALL_MONTHS)
    setLimit(PAGE_DAYS)
    setQ('')
    setSearchOpen(false)
    setFilter(NO_FILTER)
    setTarget(null)
    setOpen(false)
    scrolledFor.current = null
  })

  // 分类给「一级 · 二级」，两级都能搜到；账户给账户名。搜索模块自己不认识 store。
  const names: SearchNames = useMemo(
    () => ({
      category: (id) => {
        const c = id ? catMap.get(id) : undefined
        if (!c) return ''
        const parent = c.parent_id ? catMap.get(c.parent_id) : undefined
        return parent ? `${parent.name} ${c.name}` : c.name
      },
      account: (id) => (id ? (accMap.get(id)?.name ?? '') : ''),
    }),
    [catMap, accMap],
  )

  // 账户筛选分两级：资产账户 + 「白条」，选到白条再展开四个平台（和记账页同一个样子）
  const { assets, credits } = useMemo(() => splitAccounts(accounts), [accounts])
  const creditIds = useMemo(() => new Set(credits.map((c) => c.id)), [credits])
  const onCredit = accountId === CREDIT_ALL || creditIds.has(accountId)
  // 归档的分类平时不出现在 chip 里，但「正在筛的那一个」必须留着：
  // 从统计页点一个归档分类跳过来时，列表是对的，chip 却一个都不高亮，看着像筛选坏了。
  const keep = (c: Category, current: string) => !c.is_archived || c.id === current
  const roots = useMemo(
    () => cats.filter((c) => !c.parent_id && keep(c, parentId)).sort((a, b) => (a.kind === b.kind ? a.sort - b.sort : a.kind === 'expense' ? -1 : 1)),
    [cats, parentId],
  )
  // 分类筛选也分两级：选了具体一级才展开它的二级（和账户里的白条同一个样子）
  const children = useMemo(
    () => (parentId === 'all' || parentId === 'none' ? [] : cats.filter((c) => c.parent_id === parentId && keep(c, childId)).sort((a, b) => a.sort - b.sort)),
    [cats, parentId, childId],
  )
  const label = (c: Category) => (c.is_archived ? `${c.name}（已归档）` : c.name)

  // 除了「哪个月」之外的条件都筛过的那些：每日小计从这里算（指定了抵哪一笔的抵消可能和那一笔不在同一个月，见 groupByDay）
  const rootOf = useCallback((id: string) => {
    const c = catMap.get(id)
    return c ? (c.parent_id ?? c.id) : undefined
  }, [catMap])
  const pool = useMemo(() => {
    // vtxs 已经是外页面的账本（藏了的记录整条不在），列表、合计、每日小计、搜索小计天然一个口径
    const base = searching ? searchTx(vtxs, q, names) : vtxs
    return base.filter((t) => matchesFilter(t, eff, rootOf, creditIds))
  }, [vtxs, eff, rootOf, searching, q, names, creditIds])
  const list = useMemo(() => (searching || all ? pool : pool.filter((t) => inMonth(t, ym))), [pool, searching, all, ym])

  const totalsByMonth = useMemo(() => monthTotals(otxs), [otxs])
  // 甲（白条支出按还款日算）开着时：每日小计、月份合计按拆开的几片算（流水页「做法1」，和统计、日历对得上），
  // 每一行照旧在原来那天、原来的金额，下单那笔和还款那笔各带一个小标签
  const splitMap = useMemo(() => {
    if (!byRepay) return null
    const m = new Map<string, Transaction[]>()
    for (const t of otxs) if (t.split) m.set(t.split.id, [...(m.get(t.split.id) ?? []), t])
    return m.size ? m : null
  }, [otxs, byRepay])
  const repayTags = useMemo(() => {
    const tags = new Map<string, { text: string; goto?: string }>()
    if (!byRepay || !splitMap) return tags
    for (const [id, pieces] of splitMap) {
      const o = pieces[0].split!
      if (o.type !== 'expense' || o.is_offset) continue
      const moved = pieces.reduce((x, p) => x + (p.date !== o.date ? p.amount : 0), 0)
      // 行里放不下金额（用户 2026-12-10：被截成「已按还款…」），金额在编辑页「详情」里看
      if (moved) tags.set(id, { text: '按还款日' })
    }
    for (const [src, arr] of repayCover(otxs, byRepay.credits ?? accounts)) {
      const sum = arr.reduce((x, a) => x + a.cents, 0)
      const first = arr[0].order
      const name = first.note || describeTx(first, accMap, catMap).title
      tags.set(src, { text: `计入 ${name}${arr.length > 1 ? `等${arr.length}单` : ''} ¥${fmtYuan(sum)}`, goto: first.date })
    }
    return tags
  }, [otxs, byRepay, splitMap, accounts, accMap, catMap])
  // 甲开着时：拆开的那几片（和还款差额换成的支出）按同样的筛选条件筛，小计按它们算（和统计页同一个口径）。
  // 分类、类型、账户看那一片自己的（差额换成的支出带着那一单的分类）；金额比原来那一笔（和「不看大额单笔」一样）；
  // 搜索看原来那一笔有没有被搜到
  const piecePool = useMemo(() => {
    if (!splitMap) return null
    const hit = searching ? new Set(searchTx(vtxs, q, names).map((t) => t.id)) : null
    return otxs.filter((p) => p.split && (!hit || hit.has(p.split.id)) && matchesFilter({ ...p, amount: Math.abs(p.split.amount) }, eff, rootOf, creditIds))
  }, [splitMap, otxs, searching, vtxs, q, names, eff, rootOf, creditIds])
  // 储值（lib/prepaid.ts）：按这本账整本算（扣它的那几笔被筛掉了，折算照旧）
  const ppCards = useMemo(() => prepaidCards(vtxs), [vtxs])
  const ppAmounts = useMemo(() => (ppCards.size ? prepaidAmounts(ppCards) : null), [ppCards])
  /** 储值相关的那几行：显示折算后的金额、第二行写扣的哪笔储值、小标签 */
  const ppView = useMemo(() => {
    const m = new Map<string, { tx: Transaction; sub?: string; tag?: string }>()
    // 和扣储值列表一个叫法：备注，没备注就是分类名（二级）
    const nameOf = (r: Transaction) => r.note || (r.category_id ? catMap.get(r.category_id)?.name : undefined) || '储值'
    for (const c of uniqueCards(ppCards)) {
      for (const p of c.parts) m.set(p.r.id, { tx: { ...p.r, amount: p.remain }, tag: '摊销' })
      for (const u of c.uses) {
        const sub = `${u.cal ? '' : '扣 '}${nameOf(c.r)}储值`
        // 校准只改储值余额、不算收支：行上写那时实际差了多少，小标签写校准成多少
        if (u.cal) m.set(u.tx.id, { tx: { ...u.tx, amount: -u.delta }, sub, tag: u.tx.prepaid_face != null ? `校准为¥${fmtYuan(u.tx.prepaid_face)}` : undefined })
        else m.set(u.tx.id, { tx: { ...u.tx, amount: u.counted }, sub, tag: u.over > 0 ? `超出余额¥${fmtYuan(u.over)}` : u.counted !== u.tx.amount ? `原价¥${fmtYuan(u.tx.amount)}` : undefined })
      }
    }
    return m
  }, [ppCards, accMap, catMap])
  const groups = useMemo(
    () => groupByDay(list, { pool, split: splitMap, pieces: piecePool, prepaid: ppAmounts, inView: (d) => searching || all || d.slice(0, 7) === ym }),
    [list, pool, splitMap, piecePool, ppAmounts, searching, all, ym],
  )
  // 抵消抵的是哪一笔、哪一笔被抵了多少：按这本账整本算（不按筛选后的 list），筛掉了那一笔标签照样在
  const links = useMemo(() => offsetLinks(vtxs), [vtxs])
  // 全部模式（搜索也是跨月的）按月分节，每节开头一条月份标题；只看一个月时就一节、不要标题（顶上已经写着了）
  const sectioned = all || searching
  const shown = sectioned ? daysToShow(groups, limit, target) : groups.length
  const sections = useMemo(() => (sectioned ? monthSections(groups.slice(0, shown), groups) : [{ ym, expense: 0, income: 0, days: groups }]), [sectioned, groups, shown, ym])
  const hasMore = shown < groups.length

  // 先画出离开时已加载的日期，再恢复位置；保存和直接返回都走同一条历史记录。
  useLayoutEffect(() => {
    document.querySelector('.app-main')?.scrollTo({ top: resume?.top ?? 0, behavior: 'instant' })
  }, [resume])
  useLayoutEffect(() => {
    const el = document.querySelector('.app-main')
    if (!el) return
    const remember = () => {
      Object.assign(ledgerPosition, { key, mode, top: el.scrollTop, days: Math.max(limit, shown) })
    }
    remember()
    el.addEventListener('scroll', remember, { passive: true })
    return () => el.removeEventListener('scroll', remember)
  }, [key, mode, limit, shown])
  // 从搜索跳到更早的一天后，高亮结束也不能把那一段收回去。
  useEffect(() => {
    if (shown > limit) setLimit(shown)
  }, [shown, limit])

  // 翻到底（底下那条看不见的线露出来）就接着画下一批
  useEffect(() => {
    const el = moreRef.current
    if (!el || !hasMore) return
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) setLimit((n) => n + PAGE_DAYS)
    // root 得是真正滚动的那个容器，不然 rootMargin 只扩视口、哨兵仍被 .app-main 裁着，提前 600px 加载落空
    }, { root: el.closest('.app-main'), rootMargin: '600px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, shown])

  // 吸顶栏的真实高度：写死的数字会随内容变化而失准，滚动就会过头
  useLayoutEffect(() => {
    const h = stickyRef.current?.offsetHeight
    if (h) document.documentElement.style.setProperty('--ledger-sticky-h', `${h}px`)
  })

  // 从图表或首页跳过来：定位到那一天并短暂高亮；那天没记录就提示一下
  useLayoutEffect(() => {
    if (!target || scrolledFor.current === target) return
    // URL 里的 ym / cat 要等 passive effect 才生效：这时列表还是旧月份、旧筛选，先别定位，否则会先弹「没有记录」再滚到那天
    if (params.get('ym') || params.get('date') || params.get('cat')) return
    const el = document.getElementById(`day-${target}`)
    if (el) {
      scrolledFor.current = target
      // 目标是当月第一组（点「今日开支」进来几乎总是如此）就直接回到顶部，
      // 让吸顶栏和当天标题都完整可见，不做多余的滚动
      if (groups[0]?.date === target) {
        el.closest('.app-main')?.scrollTo({ top: 0, behavior: 'smooth' })
      } else {
        requestAnimationFrame(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }))
      }
      const t = setTimeout(() => setTarget(null), 2400)
      return () => clearTimeout(t)
    }
    // 那个月一条记录都没有时也要收尾，否则提示永远不弹、target 永不清空
    scrolledFor.current = target
    showToast(`${fmtDateZh(target, false)}无记录`)
    setTarget(null)
  }, [target, groups, showToast, params])
  // 按筛选后的口径算。传全量 txs 的话，选了「微信」之后列表和每日小计都只剩微信，
  // 顶上这行却还是全月全账户的数，两个合计对不上会让人以为漏了记录。
  // 直接把每日小计加起来：小计已经按「抵消」换算过（退款从支出里扣、不算收入），
  // 指定了抵哪一笔的也算回了那一天。以前用 monthSummary(list) 吃原始流水，退款被算成收入，
  // 和下面每天的小计对不上（2026-12-01 发现）。
  const sum = useMemo(() => groups.reduce((s, g) => ({ expense: s.expense + g.expense, income: s.income + g.income }), { expense: 0, income: 0 }), [groups])
  // 搜索、筛选那一行的金额也是每天小计加起来（和 sum 一样），不再单独 searchSummary(list)：
  // 指定了抵哪一笔的退款算回那一天，跨月时这个月不算它，单独算会和下面每天的小计、每节标题对不上
  const hits = useMemo(() => ({ count: list.length, ...sum }), [list, sum])
  const filtered = isFiltered(eff)
  // 「已筛选」后面把条件写出来，不然开着「只看藏起来的」看到 0 笔会以为记录丢了
  const filterText = useMemo(() => describeFilter(eff, names, today().slice(0, 4)).join(' · '), [eff, names])

  return (
    <div className="pb-6">
      <div ref={stickyRef} className="sticky top-0 z-10 bg-bg px-4 pt-3 pb-2">
        {searchOpen ? (
          <div className="flex items-center gap-2 rounded-xl bg-card border border-line px-3 py-2 mb-2">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-muted shrink-0">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3.5-3.5" strokeLinecap="round" />
            </svg>
            <input
              autoFocus
              className="flex-1 min-w-0 bg-transparent outline-none text-sm"
              placeholder="搜索备注、分类、账户、金额"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <button
              type="button"
              className="text-muted text-sm px-1"
              aria-label="关闭搜索"
              onClick={() => {
                setQ('')
                setSearchOpen(false)
              }}
            >
              取消
            </button>
          </div>
        ) : null}
        {searching ? null : (
        <MonthPicker
          allowAll
          value={ym}
          onChange={(v) => {
            setTarget(null)
            setYm(v)
          }}
          totals={totalsByMonth}
        />
        )}
        <div className="flex items-center justify-between text-xs text-muted px-1">
          <span className="num">
            {searching ? (
              hits.count ? (
                <>
                  找到 {hits.count} 笔
                  {hits.expense ? (
                    <>
                      {' · '}支出 <span className="text-expense">{fmtYuan(hits.expense)}</span>
                    </>
                  ) : null}
                  {hits.income ? (
                    <>
                      {' · '}收入 <span className="text-income">{fmtYuan(hits.income)}</span>
                    </>
                  ) : null}
                </>
              ) : (
                '无匹配结果'
              )
            ) : all ? (
              // 全部模式：不算「有史以来的支出」（没人要看），只报笔数；开了筛选才把筛出来的收支写上
              <>
                {filtered ? `${filterText} · 共${hits.count}笔` : ''}
                {filtered && hits.expense ? (
                  <>
                    {' · '}支出 <span className="text-expense">{fmtYuan(hits.expense)}</span>
                  </>
                ) : null}
                {filtered && hits.income ? (
                  <>
                    {' · '}收入 <span className="text-income">{fmtYuan(hits.income)}</span>
                  </>
                ) : null}
              </>
            ) : (
              <>
            {filtered ? `${filterText} · ` : ''}
            {sum.expense || sum.income ? (
              <>
                {sum.expense ? (
                  <>
                    支出 <span className="text-expense">{fmtYuan(sum.expense)}</span>
                  </>
                ) : null}
                {sum.expense && sum.income ? ' · ' : ''}
                {sum.income ? (
                  <>
                    收入 <span className="text-income">{fmtYuan(sum.income)}</span>
                  </>
                ) : null}
              </>
            ) : (
              // 筛「转账」或「校准」时收支必然是 0（铁律：这两种不进收支统计）。
              // 显示两个 0.00 而下面列着十几笔，看起来更像坏了，所以改成显示笔数。
              `${list.length} 笔`
            )}
              </>
            )}
          </span>
          <span className="flex items-center gap-1.5">
            {searchOpen ? null : (
              <button type="button" className="chip" style={{ padding: '5px 9px' }} aria-label="搜索" onClick={() => setSearchOpen(true)}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <circle cx="11" cy="11" r="7" />
                  <path d="M20 20l-3.5-3.5" strokeLinecap="round" />
                </svg>
              </button>
            )}
            <button type="button" className={`chip ${filtered ? 'on' : ''}`} style={{ padding: '5px 10px' }} onClick={() => setOpen(true)}>
              筛选{filtered ? ' ·' : ''}
            </button>
            <AssistantButton />
          </span>
        </div>
      </div>

      {groups.length === 0 ? (
        <div className="text-center text-muted text-sm py-16">{searching ? '无匹配结果' : all ? (filtered ? '无符合条件的记录' : '暂无记录') : '该月无记录'}</div>
      ) : (
        sections.map((sec) => (
          <div key={sec.ym}>
            {sectioned ? (
              <div className="flex items-baseline justify-between px-4 pt-5 -mb-1">
                <span className="text-[15px] font-bold">{fmtMonthZh(sec.ym)}</span>
                <span className="num text-xs text-muted">
                  {sec.expense ? (
                    <>
                      支出 <span className="text-expense">{fmtYuan(sec.expense)}</span>
                    </>
                  ) : null}
                  {sec.expense && sec.income ? ' · ' : ''}
                  {sec.income ? (
                    <>
                      收入 <span className="text-income">{fmtYuan(sec.income)}</span>
                    </>
                  ) : null}
                </span>
              </div>
            ) : null}
            {sec.days.map((g) => (
          <div key={g.date} id={`day-${g.date}`} className="mt-3" style={{ scrollMarginTop: 'var(--ledger-sticky-h, 92px)' }}>
            <div className="flex justify-between px-4 pb-1 text-xs text-muted">
              {searching ? (
                <button type="button" className="text-left" onClick={() => gotoDay(g.date)}>
                  {fmtDateZh(g.date)}
                  {fmtDateRel(g.date) === '今天' || fmtDateRel(g.date) === '昨天' ? ` · ${fmtDateRel(g.date)}` : ''}
                  <span className="ml-1 text-brand-ink">›</span>
                </button>
              ) : (
                <span>
                  {fmtDateZh(g.date)}
                  {fmtDateRel(g.date) === '今天' || fmtDateRel(g.date) === '昨天' ? ` · ${fmtDateRel(g.date)}` : ''}
                </span>
              )}
              <span className="num">
                {g.expense ? `支出 ${fmtYuan(g.expense)}` : ''}
                {g.expense && g.income ? ' · ' : ''}
                {g.income ? `收入 ${fmtYuan(g.income)}` : ''}
              </span>
            </div>
            <div className={`card mx-4 divide-y divide-line overflow-hidden ${target === g.date ? 'day-flash' : ''}`}>
              {/* 甲：这天的小计里有按还款日算过来的钱，可当天列表里没有那笔还款（被筛选筛掉了）——列出来是哪几单，点了跳到下单那天 */}
              {g.moved?.length && !g.items.some((t) => repayTags.has(t.id)) ? (
                g.moved.map((p) => {
                  const o = p.split!
                  const name = o.note || describeTx(o, accMap, catMap).title
                  return (
                    <button key={p.id} type="button" className="w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left text-sm active:bg-bg" onClick={() => gotoDay(o.type === 'adjust' ? p.date : o.date)}>
                      <span className="min-w-0 truncate text-muted">
                        {name} · 按还款日计{o.type === 'adjust' ? '' : <span className="text-brand-ink"> ›</span>}
                      </span>
                      <span className={`num shrink-0 ${p.type === 'income' ? 'text-income' : 'text-expense'}`}>
                        {p.type === 'income' ? '+' : '-'}
                        {fmtYuan(p.amount)}
                      </span>
                    </button>
                  )
                })
              ) : null}
              {g.items.map((t) => (
                <TxSwipe key={t.id} tx={t}>
                  <TxRow
                    tx={ppView.get(t.id)?.tx ?? t}
                    sub={ppView.get(t.id)?.sub}
                    accounts={accMap}
                    categories={catMap}
                    onClick={() => nav(editPathOf(t, txs, allAccounts))}
                    origin={links.originOf.get(t.id)}
                    taken={links.takenOf.get(t.id)}
                    onOrigin={() => {
                      const o = links.originOf.get(t.id)
                      if (o) gotoDay(o.date)
                    }}
                    repayTag={repayTags.get(t.id)?.text ?? ppView.get(t.id)?.tag}
                    onRepayTag={repayTags.get(t.id)?.goto ? () => gotoDay(repayTags.get(t.id)!.goto!) : undefined}
                  />
                </TxSwipe>
              ))}
            </div>
          </div>
            ))}
          </div>
        ))
      )}
      {hasMore ? (
        <div ref={moreRef} className="text-center text-xs text-muted py-6">
          加载中…
        </div>
      ) : sectioned && groups.length ? (
        <div className="text-center text-xs text-muted pt-6">已全部加载</div>
      ) : null}

      <Sheet open={open} onClose={() => setOpen(false)} title="筛选">
        <div className="text-xs text-muted mb-2">类型</div>
        <ChipGroup options={TYPE_OPTS} value={type} onChange={setType} className="mb-4" />
        <div className="text-xs text-muted mb-2">账户</div>
        <ChipGroup
          options={[
            { id: 'all', label: '全部' },
            ...assets.map((a) => ({ id: a.id, label: a.name, node: <AccountIcon name={a.name} size={18} /> })),
            // 选了单个平台时这个 chip 只描一圈边（半选），提示「范围在白条里」但不假装是当前值
            ...(credits.length ? [{ id: CREDIT_ALL, label: '白条', node: <AccountIcon name="白条" size={18} />, className: onCredit && accountId !== CREDIT_ALL ? 'border-brand text-brand-ink' : undefined }] : []),
            { id: 'none', label: '未指定' },
          ]}
          value={accountId === CREDIT_ALL ? CREDIT_ALL : onCredit ? '' : accountId}
          onChange={(id) => {
            // 已经选了某个平台时再点「白条」，不该悄悄把范围放大回四个平台
            if (id === CREDIT_ALL && onCredit) return
            setAccountId(id)
          }}
          className={onCredit ? 'mb-2' : 'mb-4'}
        />
        {onCredit ? (
          <ChipGroup
            options={[{ id: CREDIT_ALL, label: '全部白条' }, ...credits.map((a) => ({ id: a.id, label: a.name, node: <AccountIcon name={a.name} size={18} /> }))]}
            value={accountId}
            onChange={setAccountId}
            className="mb-4 pl-2.5 border-l-2 border-brand"
          />
        ) : null}
        <div className="text-xs text-muted mb-2">分类</div>
        {/* 支出、收入分成两组，组上各一行小字；「全部」「未分类」不属于哪一边，单独一排放最上面。
            选了哪个一级，二级紧跟在那一组下面（用户 2026-11-08 选「甲」：「区分一下，不然容易混乱」；
            以前接着排、二级排在所有分类后面，选了支出的「经常生活开支」，二级看着像收入「房租」底下的） */}
        <ChipGroup
          options={[{ id: 'all', label: '全部' }, { id: 'none', label: '未分类' }]}
          value={parentId}
          onChange={setParentId}
          className="mb-3"
        />
        {(['expense', 'income'] as const).map((kind) => {
          const group = roots.filter((c) => c.kind === kind)
          if (!group.length) return null
          const here = children.length > 0 && roots.find((c) => c.id === parentId)?.kind === kind
          return (
            <div key={kind}>
              <div className="flex items-center gap-2 text-[11px] text-muted mb-2">
                <span>{kind === 'expense' ? '支出' : '收入'}</span>
                <span className="flex-1 h-px bg-line" />
              </div>
              <ChipGroup
                options={group.map((c) => ({ id: c.id, label: label(c), icon: c.icon }))}
                value={parentId}
                onChange={setParentId}
                className={here ? 'mb-2' : 'mb-4'}
              />
              {here ? (
                <ChipGroup
                  options={[
                    { id: 'all', label: '全部' },
                    ...children.map((c) => ({ id: c.id, label: label(c), icon: c.icon })),
                    // 直接记在一级上、没选二级的那几笔，统计页饼图里也叫这个名字
                    { id: CHILD_NONE, label: '未细分' },
                  ]}
                  value={childId ?? 'all'}
                  onChange={setChildId}
                  className="mb-4 pl-2.5 border-l-2 border-brand"
                />
              ) : null}
            </div>
          )
        })}
        <div className="text-xs text-muted mb-2">金额</div>
        {/* 一笔多少钱，两头都含；两个框撑满一行，和底下「清除」「完成」同一个样子（用户 2026-10-23 选的） */}
        <div className={`flex items-center gap-2 ${amountBad ? 'mb-1.5' : 'mb-4'}`}>
          <AmountBox value={filter.minCents} placeholder="最低" onChange={(minCents) => setFilter({ ...filter, minCents })} />
          <span className="text-muted">–</span>
          <AmountBox value={filter.maxCents} placeholder="最高" onChange={(maxCents) => setFilter({ ...filter, maxCents })} />
        </div>
        {amountBad ? <div className="text-xs text-expense mb-4">最低不能高于最高</div> : null}
        <div className="text-xs text-muted mb-2">日期</div>
        {/* 两头都含，空着 = 不限；和顶上的月份一起生效（助手「最近两个月」跳过来时月份已经切到「全部」） */}
        <div className={`flex items-center gap-2 ${dateBad ? 'mb-1.5' : 'mb-4'}`}>
          <DateBox value={filter.fromDate} label="开始日期" onChange={(fromDate) => setFilter({ ...filter, fromDate })} />
          <span className="text-muted">–</span>
          <DateBox value={filter.toDate} label="结束日期" onChange={(toDate) => setFilter({ ...filter, toDate })} />
        </div>
        {dateBad ? <div className="text-xs text-expense mb-4">开始不能晚于结束</div> : null}
        {mode === 'inner' ? (
          <>
            {/* 只在里页面出现。外页面的筛选弹层里没有这一项，那边不能有任何暗示「有东西被藏了」的字 */}
            <div className="text-xs text-muted mb-2">外面隐藏</div>
            <ChipGroup
              options={[
                { id: 'all', label: '全部' },
                { id: 'only', label: '只看藏起来的' },
              ]}
              value={filter.hiddenOnly ? 'only' : 'all'}
              onChange={(id) => setHiddenOnly(id === 'only')}
              className="mb-4"
            />
          </>
        ) : null}
        <div className="flex gap-2">
          <button
            type="button"
            className="flex-1 chip text-center"
            onClick={() => setFilter(NO_FILTER)}
          >
            清除
          </button>
          <button type="button" className="flex-1 chip on text-center" onClick={() => setOpen(false)}>
            完成
          </button>
        </div>
      </Sheet>
    </div>
  )
}

/**
 * 金额筛选的一个框。框里留着用户敲的原文（敲到「12.」时不能被回填成「12」），
 * 外面的值变了（点「清除」、再点底部「流水」）才跟着改。负数、敲不成金额的当没填。
 */
/** 筛选里的日期框：空着 = 不限。iOS 的日期框没有占位字，空的时候用一层灰字「不限」垫着 */
function DateBox({ value, label, onChange }: { value: string | undefined; label: string; onChange: (ymd: string | undefined) => void }) {
  return (
    <label className="chip flex-1 min-w-0 relative text-center" style={{ padding: '7px 12px', fontSize: 16 }}>
      {value ? null : <span className="absolute inset-0 flex items-center justify-center text-muted pointer-events-none">不限</span>}
      <input type="date" aria-label={label} className={`w-full text-center bg-transparent outline-none ${value ? '' : 'opacity-0'}`} value={value ?? ''} max={today()} onChange={(e) => onChange(e.target.value || undefined)} />
    </label>
  )
}

function AmountBox({ value, placeholder, onChange }: { value: number | undefined; placeholder: string; onChange: (cents: number | undefined) => void }) {
  const [text, setText] = useState(value == null ? '' : yuanPlain(value))
  const toCents = (t: string) => {
    const c = parseYuan(t)
    return c !== null && c >= 0 ? c : undefined
  }
  useEffect(() => {
    if (toCents(text) !== value) setText(value == null ? '' : yuanPlain(value))
  }, [value, text])
  return (
    <input
      className="chip flex-1 min-w-0 text-center"
      style={{ padding: '7px 12px', fontSize: 16 }}
      inputMode="decimal"
      placeholder={placeholder}
      aria-label={`${placeholder}金额`}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        onChange(toCents(e.target.value))
      }}
    />
  )
}
