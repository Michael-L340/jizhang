import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { AccountIcon, accountColor } from '../components/AccountIcon'
import { CatIcon } from '../components/CatIcon'
import { ChipGroup } from '../components/ChipGroup'
import { AssistantRow } from '../components/AssistantButton'
import { HelpTip } from '../components/HelpTip'
import { Sheet } from '../components/Sheet'
import { describeTx } from '../components/TxRow'
import { balances, balanceShares, creditBill, currentDueDate, debtOf, dueNow, groupByDue, monthByAccount, previewRepay, repayDiffOf, splitAccounts } from '../lib/compute'
import type { BillRow, CreditBill } from '../lib/compute'
import { daysBetween, fmtDateZh, fmtIsoZh, monthOf, nowIso, today } from '../lib/date'
import { facadeDelta, hiddenSummary, lastAdjustAt, latestFacadeAdjust, outerBook, outerList } from '../lib/facade'
import { useAccountMap, useCategoryMap, usePersistedState, useRepayOpts, useTabReset } from '../lib/hooks'
import { newId } from '../lib/id'
import { guessIcon } from '../lib/icons'
import { calcDelta, fmtYuan, parseYuan } from '../lib/money'
import { useActiveAccounts, useStore } from '../lib/store'
import { salaryPlanValue } from '../lib/prefs'
import { isEmptyPlan, parsePlan, planYuan, runPlan } from '../lib/salaryPlan'
import type { Account, Transaction } from '../types'

export function Accounts() {
  const txs = useStore((s) => s.transactions)
  const addTx = useStore((s) => s.addTx)
  const removeTx = useStore((s) => s.removeTx)
  const editTx = useStore((s) => s.editTx)
  const showToast = useStore((s) => s.showToast)
  const salaryValue = useStore((s) => salaryPlanValue(s.prefs))
  const salaryPlan = useMemo(() => {
    const p = parsePlan(salaryValue)
    return isEmptyPlan(p) ? null : p
  }, [salaryValue])
  const syncFailed = useStore((s) => s.syncFailed)
  const syncError = useStore((s) => s.syncError)
  const syncRetrying = useStore((s) => s.syncRetrying)
  const mode = useStore((s) => s.mode)
  const fadj = useStore((s) => s.facade_adjusts)
  const addFacadeAdjust = useStore((s) => s.addFacadeAdjust)
  const updateAccount = useStore((s) => s.updateAccount)
  const syncing = useStore((s) => s.syncing)
  const refresh = useStore((s) => s.refresh)
  const outboxCount = useStore((s) => s.outboxCount)
  const accounts = useActiveAccounts()
  const catMap = useCategoryMap()
  const accMap = useAccountMap()
  const { assets, credits } = useMemo(() => splitAccounts(accounts), [accounts])
  // 当前模式那本账：里页面是原始流水（真实余额），外页面是 outerBook（藏掉的不算、真实校准不算、外页面校准记录算）。
  // 这一页所有算钱的地方只准吃它；白条那一套照旧吃原始 txs（白条不参与里外，两本账里它的数一样）
  const otxs = useMemo(() => outerBook(txs, accounts, fadj, mode), [txs, accounts, fadj, mode])
  const bal = useMemo(() => balances(otxs, accounts), [otxs, accounts])
  // 外页面那本账的余额，两种模式都算一份：里页面校准弹层的「对外显示」要预填外页面现在显示的数，
  // 写外页面校准记录时差额也按它算（facade.test.ts 有源码守卫）
  const outerBal = useMemo(() => balances(outerBook(txs, accounts, fadj, 'outer'), accounts), [txs, accounts, fadj])
  // 卡片右下的「本月 ±」走外页面的列表口径（校准行外页面看不见）。副标题的「上次校准」不走它，见 lastAdjustAt 的注释
  const vtxs = useMemo(() => outerList(txs, accounts, mode), [txs, accounts, mode])
  // 不用 totalOf(bal) + debt：debt 只加回负余额，某个白条多还成正数时那笔会留在合计里，
  // 而下面的卡片列表里没有它，两个数就对不上（首页同样的理由，同样的算法）
  const assetTotal = useMemo(() => assets.reduce((s, a) => s + (bal[a.id] ?? 0), 0), [assets, bal])
  // 里页面校准弹层那行「外页面上次校准 9/27」：外页面校准记录哪里都不列（用户 2026-09-27 定），只在这里露最近一条给本人核对
  const lastFacade = useMemo(() => latestFacadeAdjust(fadj), [fadj])
  // 原来在 accounts.map() 内部对全量流水扫描，而输入框每次按键都会重渲染整页。
  // 用原始 txs 不用 vtxs：外页面下四个账户的副标题必须长一样（facade.test.ts 守着）
  const lastAdjusts = useMemo(() => lastAdjustAt(txs), [txs])
  // 里页面校准弹层里那行「外面看不到的 n 笔」。纯展示，不参与任何计算（用户 2026-09-18 要的就是「告诉我一下」）
  const hiddenSum = useMemo(() => hiddenSummary(txs, accounts), [txs, accounts])
  const [target, setTarget] = useState<Account | null>(null)
  const [input, setInput] = useState('')
  // 里页面第二个框：这个账户在外页面显示多少
  const [facadeInput, setFacadeInput] = useState('')
  // 真实校准那一行的备注（用户 2026-09-27 要的）。空着就是「余额校准」
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  // 里外一切换就关掉校准弹层：在里页面开着弹层切去银行 App 查余额，60 秒后自动退回外页面，
  // 弹层还开着、框里预填的还是真实余额，这时点确认会把真实余额写成外页面校准（2026-10-09 审出来的）
  useEffect(() => {
    setTarget(null)
  }, [mode])

  // 白条：余额为负是欠款。核对时让用户输「待还」（正数），差额再翻回余额的方向。
  const creditTarget = target ? credits.some((c) => c.id === target.id) : false
  // 外页面点开非白条账户时，这个框改的是「外面显示多少」：只记一条外页面校准记录、不写任何流水。
  // 白条不分里外，所以在外页面点白条走的还是真正的校准。
  const facadeOnly = mode === 'outer' && Boolean(target) && !creditTarget
  // 里页面的非白条账户才有第二个框
  const showFacadeField = mode === 'inner' && Boolean(target) && !creditTarget
  // bal 已经是当前模式该显示的数：里页面是真实余额，外页面是外页面那本账
  const computed = target ? bal[target.id] ?? 0 : 0
  const lf = target ? lastFacade.get(target.id) : undefined
  const shown = creditTarget ? -computed : computed
  const rawDelta = calcDelta(input, shown) // 算式本体在 lib/money.ts，那里测得到
  const delta = rawDelta === null ? null : creditTarget ? -rawDelta : rawDelta

  function open(a: Account) {
    setTarget(a)
    const isCred = credits.some((c) => c.id === a.id)
    // 预填屏幕上那个数：外页面就是外页面那本账的数，里页面是真实余额；白条按「待还」翻个方向
    const cur = bal[a.id] ?? 0
    setInput(fmtYuan(isCred ? -cur : cur).replace(/,/g, ''))
    setFacadeInput(fmtYuan(outerBal[a.id] ?? 0).replace(/,/g, ''))
    setNote('')
  }

  /**
   * 里页面改「实际余额」时，「对外显示」跟着同幅变动：你看到的直接是最终结果，不用心算。
   * 想单独定外面那个数就直接改下面那个框。差额按外页面现在显示的数算（outerBal），
   * 不按真实余额算——真实校准外页面看不见，两本账各走各的。
   */
  function onRealInput(v: string) {
    setInput(v)
    if (!target || creditTarget || mode !== 'inner') return
    const r = parseYuan(v)
    if (r !== null) setFacadeInput(fmtYuan((outerBal[target.id] ?? 0) + (r - (bal[target.id] ?? 0))).replace(/,/g, ''))
  }

  /** 「对外显示」填的数和外页面现在显示的数不一样，才需要写一条外页面校准 */
  function facadeChanged(a: Account): boolean {
    if (creditTarget) return false
    const want = parseYuan(facadeOnly ? input : facadeInput)
    return want !== null && facadeDelta(want, outerBal[a.id] ?? 0) !== 0
  }

  /**
   * 把「对外显示多少」写成一条外页面校准记录：记在今天，差额 = 填的 − 外页面现在显示的数。
   * 从今天起外页面就是填的那个数，以前的曲线不动（2026-09-27 起；以前是改固定差值、整条曲线上下移）。
   * 没差额就不写；白条不参与里外。
   */
  async function saveFacade(a: Account): Promise<boolean> {
    if (!facadeChanged(a)) return true
    const want = parseYuan(facadeOnly ? input : facadeInput)!
    // 键的顺序和 api.ts 的 rowToFa 一致，导出的 JSON 才和备份脚本抓的逐字节对得上
    return await addFacadeAdjust({ id: newId(), account_id: a.id, date: today(), cents: facadeDelta(want, outerBal[a.id] ?? 0), created_at: nowIso() })
  }

  async function confirm() {
    // 备注框按两次回车会提交两次（按钮禁了、confirm 自己没看 busy），第二次会再写一条外页面校准
    if (busy) return
    if (!target) return
    // 外页面：不写流水，只记一条外页面校准（改这个账户在外面显示多少）
    if (facadeOnly) {
      if (parseYuan(input) === null) return
      setBusy(true)
      const ok = await saveFacade(target)
      setBusy(false)
      if (ok) setTarget(null)
      return
    }
    if (delta === null) return
    // 没差额就不留痕：以前会写一条 0 元「余额核对」，只是为了同步「上次核对时间」，
    // 结果流水里全是 0 元行，用户嫌碍眼。核对本身不产生数据。
    if (delta === 0) {
      const changed = facadeChanged(target)
      setBusy(true)
      const ok = await saveFacade(target)
      setBusy(false)
      if (!ok) return
      showToast(changed ? `${target.name} 真实余额无差异，对外显示已改` : `${target.name}无差异`)
      setTarget(null)
      return
    }
    setBusy(true)
    const ok = await addTx({
      id: newId(),
      date: today(),
      type: 'adjust',
      amount: delta,
      account_id: target.id,
      to_account_id: null,
      category_id: null,
      note: note.trim() || '余额校准',
      installments: null,
      settles: null,
      hidden: null, is_offset: null,
      created_at: nowIso(),
    })
    // 真实校准外页面看不见，所以「对外显示」那一条按外页面现在显示的数算差额，和上面那笔无关；
    // 默认预填的是「跟着同幅变」的结果，所以不特意改它的话，外页面今天也跟着一个同样的台阶
    const fok = ok ? await saveFacade(target) : true
    setBusy(false)
    if (ok) {
      // 真实校准已经落了（没网也进了待传队列），弹层必须关——留着再点一次会再记一笔。
      // 外页面那条没写成时要说清楚是哪一半没成，不能让 store 那句「校准失败」盖住「其实已校准」
      showToast(fok ? `${target.name} 已校准 ${fmtYuan(delta, { sign: true })}` : `${target.name} 已校准 ${fmtYuan(delta, { sign: true })}，但对外显示没改成，稍后在这里再改一次`)
      setTarget(null)
    }
  }

  const ym = monthOf(today())
  const byAcc = useMemo(() => monthByAccount(vtxs, ym), [vtxs, ym])
  const nameOf = (id: string): string => accounts.find((a) => a.id === id)?.name ?? ''
  // 占比条跟着屏幕上的数字走，否则外页面「各占多少」和四张卡对不上
  const shares = useMemo(() => balanceShares(bal, assets.map((a) => a.id)), [bal, assets])

  // ---- 白条 ----
  const today0 = today()
  const due = useMemo(() => dueNow(txs, credits, today0), [txs, credits, today0])
  const dueTotal = [...due.values()].reduce((s, v) => s + v, 0)
  const debt = debtOf(bal, credits)
  const withDebt = credits.filter((c) => (bal[c.id] ?? 0) < 0).length
  const [creditOpen, setCreditOpen] = usePersistedState('jz_acc_creditOpen', false)
  const [creditTarget2, setCreditTarget2] = useState<Account | null>(null)
  /** 从流水页跳进来改还款的：面板关了（保存、删除、点外面）就回流水页。见下面 ?repay= 那段 */
  const pendingBack = useRef(false)
  const backOnClose = useRef(false)
  const dropBack = () => {
    pendingBack.current = false
    backOnClose.current = false
  }
  // 面板按「一行 = 一期」画：本期该还的在上面，往后没到期的灰着列在下面。
  /** 勾选的行（存「支出 id + 第几期」）。默认全勾本期那几行，金额就是本期该还 */
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  /** 正在修改的那笔还款；null = 在记新的一笔 */
  const [editingRepay, setEditingRepay] = useState<Transaction | null>(null)
  /** 编辑还款时的付款账户和备注（用户 2026-12-09：这种还款只能在面板里改，这两样也要能改）。不动「我一般用哪个还」那个偏好 */
  const [editFrom, setEditFrom] = useState<string | null>(null)
  const [editNote, setEditNote] = useState('')
  // 改某笔还款时要把它自己排除掉，否则被它结清的那几单不在账单里，取消都取消不了
  const bill = useMemo(() => (creditTarget2 ? creditBill(txs, creditTarget2, today0, editingRepay?.id) : null), [txs, creditTarget2, today0, editingRepay])
  /** 本期 + 往后，合成一份可勾选的清单。往后那几行勾上就是提前还 */
  const billRows = useMemo(() => [...(bill?.rows ?? []), ...(bill?.upcoming ?? [])], [bill])
  // 本期还没还的 / 已经付过的（本期还清了的 + 被「已经付过了」或勾选结清的往后几期）/ 往后还欠着的，三栏分开
  const dueRows = useMemo(() => (bill?.rows ?? []).filter((r) => r.paid < r.due.amount), [bill])
  // 往后的期被勾选还满了（提前还）也划进「已经付过了」：留在「往后还有」里勾选框点了没反应，期数金额也对不上（2026-12-09 挑刺测试）
  const paidRows = useMemo(() => [...(bill?.rows ?? []).filter((r) => r.paid >= r.due.amount), ...(bill?.upcoming ?? []).filter((r) => r.settledBy || r.paid >= r.due.amount)], [bill])
  const upRows = useMemo(() => (bill?.upcoming ?? []).filter((r) => !r.settledBy && r.paid < r.due.amount), [bill])
  /**
   * 这一期是被哪条记录付掉的（长按能撤销 / 去改）：结清它的那条，或者勾了这一期、一笔就把它还满的那笔还款。
   * 被往前顶的钱还满的不算（那笔钱没指名它，撤销不了）
   */
  const payerOf = (r: BillRow): string | null => {
    if (r.settledBy) return r.settledBy
    const srcs = [...new Set(r.paidBy.map((x) => x.src))]
    if (r.paid < r.due.amount || srcs.length !== 1) return null
    const t = txs.find((x) => x.id === srcs[0])
    return t?.type === 'transfer' && (t.settle_parts ?? []).includes(keyOf(r)) ? t.id : null
  }
  /** 撤销要去改那笔还款（它还勾了别的），而不是整笔删掉 */
  const editsInstead = (t: Transaction | null) => t?.type === 'transfer' && ((t.settles ?? []).length > 1 || (t.settle_parts ?? []).length > 0)
  const [paidOpen, setPaidOpen] = useState(false)
  // 这个白条上最近的几笔还款，点一条可以回去改勾选（勾错了不用删掉重记）
  const recentRepays = useMemo(
    () =>
      creditTarget2
        ? txs
            .filter((t) => t.type === 'transfer' && t.to_account_id === creditTarget2.id)
            .sort((a, b) => (a.date === b.date ? (a.created_at < b.created_at ? 1 : -1) : a.date < b.date ? 1 : -1))
            .slice(0, 5)
        : [],
    [txs, creditTarget2],
  )
  const yuanStr = (cents: number) => fmtYuan(cents).replace(/,/g, '')
  /** 白条面板里到处要写的「9/17」。整条链路都是北京时间 YYYY-MM-DD，直接切字符串 */
  const mmdd = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`
  /** 提前还的钱最远抵到哪一期，用来交代「另提前还了¥X，抵到12/1」 */
  const lastPrepaidDate = (b: CreditBill) => [...b.upcoming].reverse().find((r) => r.paid > 0)?.due.date ?? ''
  /** 白条余额可以是正的：还多了，或者有退款。以前正余额一律显示「已还清」，那笔钱在面板里看不见 */
  const creditTitle = (cents: number) => (cents < 0 ? `欠 ${fmtYuan(-cents, { symbol: true })}` : cents > 0 ? `余 ${fmtYuan(cents, { symbol: true })}` : '已还清')
  /**
   * 勾选的键。一张分期订单在清单里占好几行（第 1/3 期、第 2/3 期……），
   * 光拿 tx.id 当键会把它们连成一片，勾一行等于勾了整单。
   */
  const keyOf = (r: { tx: Transaction; due: { seq: number } }) => `${r.tx.id}#${r.due.seq}`
  /** 勾选之和。改勾选时金额跟着变，但用户仍然可以自己改成别的数 */
  function pickSum(ids: ReadonlySet<string>): number {
    // 按未还部分算，不按整期：已经被往前顶还掉的那部分不能再还一遍
    return billRows.reduce((sum, r) => sum + (ids.has(keyOf(r)) ? Math.max(0, r.due.amount - r.paid) : 0), 0)
  }
  const pickedSum = pickSum(picked)
  /** 勾了几行（还没还完的才算） */
  const pickedCount = billRows.filter((r) => picked.has(keyOf(r)) && r.paid < r.due.amount).length
  function togglePick(id: string) {
    const next = new Set(picked)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setPicked(next)
    setRepayInput(null)
  }
  const [repayFrom, setRepayFrom] = usePersistedState<string | null>('jz_repay_from', null)
  /** 金额框里用户敲的字；null = 跟着勾选之和走（底栏常驻「已选 ¥X」，用户 2026-12-01） */
  const [repayInput, setRepayInput] = useState<string | null>(null)
  /** 往后几期默认收起来（用户 2026-12-01：「往后还多少应该收起来，可以展开」） */
  const [upOpen, setUpOpen] = useState(false)
  const [repaysOpen, setRepaysOpen] = useState(false)
  const [fromOpen, setFromOpen] = useState(false)
  /**
   * 金额和勾的对不上时差额是什么（用户 2026-12-01：「修改了额度，那么一样视作全部还款了」，差额选的「甲」记校准）。
   * 少付：free = 不用还了（优惠 / 抹零），勾上的全部算还清；later = 下期再还（钱照旧往前顶）。
   * 多付：fee = 利息 / 手续费，勾上的全部算还清；ahead = 多还的，顶到下一期。
   */
  const [lessMode, setLessMode] = useState<'free' | 'later'>('free')
  const [moreMode, setMoreMode] = useState<'fee' | 'ahead'>('fee')
  /**
   * 甲（白条支出按还款日算）开着时：差额算在哪一单（用户 2026-12-09「1 可以」）。null = 按比例算进勾的几单。
   * 存在差额校准的 settles 第二项（lib/byRepay.ts 读它）；只影响统计里这几分钱算哪个分类，账单不受影响。
   */
  const [diffTo, setDiffTo] = useState<string | null>(null)
  const byRepay = useRepayOpts()

  // 再点一次「账户」：收起白条、关掉弹层、滚回顶部。
  // repayFrom 不清——「我一般用中国银行还」是偏好，不是「这次在看什么」。
  useTabReset(() => {
    dropBack()
    setCreditOpen(false)
    setTarget(null)
    setCreditTarget2(null)
  })
  const repayText = repayInput ?? (pickedSum > 0 ? yuanStr(pickedSum) : '')
  const repayCents = parseYuan(repayText)
  const fromAcc = assets.find((a) => a.id === repayFrom) ?? assets[0]
  /** 填的比勾的多（+）还是少（-）。没勾就不比 */
  const repayDelta = pickedSum > 0 && repayCents !== null && repayCents > 0 ? repayCents - pickedSum : 0
  /** 勾上的全部算还清、差额记一条校准挂在这笔还款上（compute.repayDiffOf） */
  const coverAll = repayDelta < 0 ? lessMode === 'free' : repayDelta > 0 ? moreMode === 'fee' : false
  /** 勾了的那几单（差额「算在哪一单」的候选），按勾选顺序、同一单只留一次 */
  const pickedOrders = [...new Map(billRows.filter((r) => picked.has(keyOf(r))).map((r) => [r.tx.id, r.tx])).values()]
  const diffToEff = diffTo && pickedOrders.some((o) => o.id === diffTo) ? diffTo : null
  /** 要不要问「差额算在哪一单」：甲开着、勾上的全部算还清、勾了不止一单；多付而且设了利息分类的整笔进那个分类，不用问 */
  const askDiffTo = Boolean(byRepay) && coverAll && pickedOrders.length > 1 && !(repayDelta > 0 && byRepay?.interestCat)
  // 甲关着时不问，但以前选过的「计入哪一单」原样留着（以后再开甲还在）；甲开着却不用问的（只勾一单、多付进利息分类）就不留
  const diffSettles = (repayId: string) => ((askDiffTo || !byRepay) && diffToEff ? [repayId, diffToEff] : [repayId])
  /** 挂在某笔还款上的差额校准 */
  const diffsOf = (repayId: string, acc: Account) => txs.filter((t) => repayDiffOf(t, acc, new Set([repayId])) === repayId)
  const diffNote = (cents: number) => (cents > 0 ? '还款差额 · 优惠 / 抹零' : '还款差额 · 利息 / 手续费')
  function diffTx(acc: Account, repayId: string, cents: number, date: string): Transaction {
    return {
      id: newId(),
      date,
      type: 'adjust',
      amount: cents,
      account_id: acc.id,
      to_account_id: null,
      category_id: null,
      note: diffNote(cents),
      installments: null,
      settles: diffSettles(repayId),
      hidden: null, is_offset: null,
      created_at: nowIso(),
    }
  }
  /**
   * 「抵 10/1 那期 ¥6.66，剩 ¥3.34 抵到 11/1」——跟着输入框实时变。
   * 改还款时不预告：那笔钱已经被排除在账单外了，再算一遍只会让人更糊涂。
   */
  const alloc = useMemo(() => {
    if (!bill || editingRepay || !repayCents || repayCents <= 0 || coverAll) return ''
    const { hits, extra } = previewRepay(bill, repayCents)
    if (!hits.length) return extra > 0 ? `无待还，${fmtYuan(extra, { symbol: true })}计入余额` : ''
    // 带上是哪一单：同一天到期好几单时，光写「12/17期」看不出抵的是谁
    const parts = hits.map((h) => `${h.tx.note || (h.tx.category_id ? catMap.get(h.tx.category_id)?.name : '') || '未分类'} ${mmdd(h.due.date)}期${fmtYuan(h.amount, { symbol: true })}`)
    return `抵${parts.join('、')}${extra > 0 ? `，超出${fmtYuan(extra, { symbol: true })}计入余额` : ''}`
  }, [bill, editingRepay, repayCents, coverAll, catMap])
  // 勾了单又多付、选「顶到下一期」：多出来的超过往后全部欠款时，剩下的存成余额，要说一声
  const aheadExtra = useMemo(() => {
    if (!bill || editingRepay || repayDelta <= 0 || moreMode !== 'ahead' || !repayCents) return 0
    return previewRepay(bill, repayCents).extra
  }, [bill, editingRepay, repayDelta, moreMode, repayCents])

  function openCredit(a: Account) {
    // 用户在面板里自己换了事做（取消编辑、核对待还、再点一下「账户」）：不再算「关了就回流水页」
    dropBack()
    setCreditTarget2(a)
    setEditingRepay(null)
    // 默认只勾本期那几行（含逾期），往后的留着不勾——想提前还自己去勾。
    // 金额栏就等于勾选之和，也就是「本期该还」。全都还清了就留空，不再兜底填全部欠款：
    // 那个兜底正是用户 2026-09-08 撞上的坑，面板空着却预填 20.00，看着像在催一次还清。
    const b = creditBill(txs, a, today0)
    // 只勾还没还完的行，金额预填「还差多少」（b.left），不是整期金额：已经还掉的不能再还一遍
    setPicked(new Set(b.rows.filter((r) => r.paid < r.due.amount).map((r) => `${r.tx.id}#${r.due.seq}`)))
    setRepayInput(null)
    setUpOpen(false)
    setRepaysOpen(false)
    setFromOpen(false)
    setLessMode('free')
    setMoreMode('fee')
    setDiffTo(null)
  }

  /** 点最近的某笔还款：把它的金额和勾选装回面板，改完保存。acc 给从流水页跳过来的那条路用（那时 creditTarget2 还没生效） */
  function editRepay(t: Transaction, acc: Account | null = creditTarget2) {
    setEditingRepay(t)
    setEditFrom(t.account_id)
    setEditNote(t.note ?? '')
    setFromOpen(false)
    // settles 存的是整单 id，而清单的键带期数。能被结清的只有「一次还清」的单，所以固定是 #1；
    // 分期勾的那几期存在 settle_parts 里，本来就是「哪一单#第几期」（0016 之前的还款没有，分期那几行就不勾）
    const keys = new Set([...(t.settles ?? []).map((id) => `${id}#1`), ...(t.settle_parts ?? [])])
    setPicked(keys)
    setRepayInput(yuanStr(t.amount))
    // 当时记了差额校准的，就是「勾上的全部算还清」；金额和勾的对不上、又没记差额的，是选了「下期再还 / 顶到下一期」。
    // 当时正好对得上的（没有差额可言）：和记新还款一样默认「优惠 / 抹零」「利息 / 手续费」——不然同样改小金额，
    // 新记和编辑记出来的欠款不一样（2026-12-09 挑刺测试）
    const had = acc ? diffsOf(t.id, acc).length > 0 : false
    const b0 = acc ? creditBill(txs, acc, today0, t.id) : null
    const sum0 = b0 ? [...b0.rows, ...b0.upcoming].filter((r) => keys.has(keyOf(r))).reduce((x, r) => x + r.due.amount - r.paid, 0) : 0
    const chose = !had && sum0 > 0 && t.amount !== sum0
    setLessMode(chose ? 'later' : 'free')
    setMoreMode(chose ? 'ahead' : 'fee')
    setDiffTo(acc ? (diffsOf(t.id, acc)[0]?.settles?.[1] ?? null) : null)
  }

  // 从流水页点了一笔勾了单 / 挂着差额的还款（lib/repayLink.ts，用户 2026-12-09 选的「甲」）：
  // 直接打开那个白条的面板、进「编辑还款」；面板一关（保存、删除、点外面）就回流水页
  const nav = useNavigate()
  const [params, setParams] = useSearchParams()
  // 跳过来的那一下置 pendingBack，等面板真的打开了才转成 backOnClose（同一轮里面板的 state 还没生效，不能直接判「关了」）
  const repayParam = params.get('repay')
  useEffect(() => {
    if (!repayParam) return
    const t = txs.find((x) => x.id === repayParam && x.type === 'transfer')
    // 归档了的白条也要能打开（流水页那边按全部账户认的）
    const acc0 = t?.to_account_id ? accMap.get(t.to_account_id) : undefined
    const acc = acc0?.kind === 'credit' ? acc0 : null
    if (!t && !txs.length) return // 账本还没出来，等一下
    setParams({}, { replace: true })
    if (!t || !acc) {
      showToast('未找到这笔还款')
      return
    }
    openCredit(acc)
    editRepay(t, acc)
    pendingBack.current = true
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repayParam, txs, accMap])
  useEffect(() => {
    if (creditTarget2) {
      if (pendingBack.current) backOnClose.current = true
      pendingBack.current = false
      return
    }
    if (!backOnClose.current) return
    backOnClose.current = false
    nav(-1)
  }, [creditTarget2, nav])

  /**
   * 「本期已还过款，这笔可能算下期」那几笔，用户逐笔定（0015 due_shift，2026-12-01）：
   * 0 = 算本期、1 = 算下期；再点一下选中的那个 = 改回没定。改的是那一笔支出本身（两台手机一样）。
   */
  async function setDueShift(r: BillRow, v: 0 | 1 | null) {
    const raw = txs.find((t) => t.id === r.tx.id)
    if (!raw || editingRepay) return
    const before = raw.due_shift ?? null
    setBusy(true)
    const ok = await editTx({ ...raw, due_shift: v })
    setBusy(false)
    if (!ok) return
    // 挪去下期的，这一单的几行都不勾了；改回本期的勾上第一期（只在弹层还停在这个白条的正常记账状态时）
    if (creditTarget2 && samePanel(creditTarget2.id)) {
      setPicked((prev) => {
        const next = new Set([...prev].filter((k) => !k.startsWith(`${raw.id}#`)))
        if (v !== 1) next.add(`${raw.id}#1`)
        return next
      })
      setRepayInput(null)
    }
    setMenuRow(null)
    showToast(v === 1 ? '已算下一期' : v === 0 ? '此单算本期' : '已恢复默认', async () => {
      const cur = useStore.getState().transactions.find((t) => t.id === raw.id)
      if (cur) await editTx({ ...cur, due_shift: before })
    })
  }

  /**
   * 弹层此刻停在哪：存完一条记录（网慢最多等 4 秒）或点提示条上的撤销时，用户可能已经点进去改一笔还款、换了白条、关了弹层。
   * 那时候再按点击时闭包里的旧勾选去改 picked / 金额框，会把正在改的那笔还款的勾选和金额冲掉，保存后记错（2026-12-01 第二轮审查抓到的）
   */
  const panelNow = useRef<{ creditId: string | null; editing: boolean }>({ creditId: null, editing: false })
  panelNow.current = { creditId: creditTarget2?.id ?? null, editing: Boolean(editingRepay) }
  /** 弹层还停在这个白条的正常记账状态，才动勾选和金额框 */
  const samePanel = (creditId: string) => panelNow.current.creditId === creditId && !panelNow.current.editing

  // ---- 长按任意一笔：「已经付过了 / 算下一期」（用户 2026-12-01 看可点原型选的「甲 · 长按」）----
  const press = useRef<{ timer: number | null; x: number; y: number; fired: boolean }>({ timer: null, x: 0, y: 0, fired: false })
  const [menuRow, setMenuRow] = useState<BillRow | null>(null)
  function pressStart(e: React.PointerEvent, r: BillRow) {
    const p = press.current
    if (p.timer) window.clearTimeout(p.timer)
    p.fired = false
    // 改一笔还款时只用来改勾选：不弹「已经付过了 / 算下一期」（那时的账单当那笔还款不存在，按它记会算错钱）
    if (editingRepay) return
    p.x = e.clientX
    p.y = e.clientY
    p.timer = window.setTimeout(() => {
      p.timer = null
      p.fired = true
      navigator.vibrate?.(10)
      setMenuRow(r)
    }, 450)
  }
  function pressEnd() {
    const p = press.current
    if (p.timer) window.clearTimeout(p.timer)
    p.timer = null
  }
  /** 手指挪开就不算长按：弹层在上下滚 */
  function pressMove(e: React.PointerEvent) {
    const p = press.current
    if (p.timer && (Math.abs(e.clientX - p.x) > 8 || Math.abs(e.clientY - p.y) > 8)) pressEnd()
  }
  /**
   * 「已经付过了」（用户 2026-12-01：点了不该再问哪个账户付的；选「直接抹掉，不扣任何账户」）：
   * 记一条这个白条上的校准把这一期抹平，欠款跟着少、银行余额不动、不算收支。
   * 一次还清的单 settles 指名它（compute 把它当结清：整单还清、本期照样列着）；
   * 分期的某一期指名不了（settles 只能整单），钱照老规矩从最早没还的那一期往后顶。
   */
  async function markPaid(r: BillRow) {
    const credit = creditTarget2
    setMenuRow(null)
    // 改一笔还款时面板是「当那笔还款不存在」算的（ignoreRepayId），行上的「已还」偏少，按它记会多抹钱、把别的单挤动
    // （2026-12-01 发布前审查抓到的）。改还款时界面上本来就不给这两个入口，这里再按真实的账单重算一遍还欠多少
    if (!credit || editingRepay) return
    const real = creditBill(txs, credit, today0)
    const now = [...real.rows, ...real.upcoming].find((x) => keyOf(x) === keyOf(r))
    const owe = now ? Math.max(0, now.due.amount - now.paid) : 0
    if (owe <= 0) return
    const { title } = planTitle(r.tx.category_id, r.tx.note)
    const t: Transaction = {
      id: newId(),
      date: today(),
      type: 'adjust',
      amount: owe,
      account_id: credit.id,
      to_account_id: null,
      category_id: null,
      note: `已经付过了 · ${mmdd(r.tx.date)} ${title}${r.due.of > 1 ? ` 第 ${r.due.seq}/${r.due.of} 期` : ''}`,
      // 哪一单（settles）的第几期（installments）：compute.markOf 认它，钱只给这一期，别的行一分不动
      installments: r.due.seq,
      settles: [r.tx.id],
      hidden: null, is_offset: null,
      created_at: nowIso(),
    }
    const wasPicked = picked.has(keyOf(r))
    setBusy(true)
    const ok = await addTx(t)
    setBusy(false)
    if (!ok) return
    if (samePanel(credit.id)) {
      setPicked((prev) => new Set([...prev].filter((k) => k !== keyOf(r))))
      setRepayInput(null)
    }
    showToast(`已移至「已经付过了」，欠款减少¥${fmtYuan(owe)}`, async () => {
      if (await removeTx(t.id)) {
        // 撤销 = 回到点之前：原来勾着的照样勾上（弹层已经去改还款、换了白条、关了的话不动勾选和金额框）
        if (samePanel(credit.id)) {
          if (wasPicked) setPicked((prev) => new Set(prev).add(keyOf(r)))
          setRepayInput(null)
        }
        showToast('已撤销')
      }
    })
  }
  /** 撤销「已经付过了」：那笔还款只结清了这一单就整笔删掉（连差额），结清了好几单就去改那笔还款的勾选 */
  async function undoPaid(r: BillRow) {
    const credit = creditTarget2
    setMenuRow(null)
    if (!credit) return
    // 「已经付过了」的标：打在这一期上的全删掉；旧版本（v1.5.9）在这一期上重复记的几条也一起删，
    // 不然删了这一条，下一条重复的又顶上这一期，撤了等于没撤
    const marks = [...r.marks, ...r.dupes].map((id) => txs.find((x) => x.id === id)).filter((x): x is Transaction => Boolean(x))
    if (marks.length) {
      setBusy(true)
      let ok = true
      await useStore.getState().changeGroup(async () => {
        for (const m of marks) ok = (await removeTx(m.id)) && ok
      })
      setBusy(false)
      // 回到待还的那一期重新勾上（本期的才勾：和打开面板时默认只勾本期一样），金额跟着勾选走
      if (ok && r.state !== 'upcoming' && samePanel(credit.id)) {
        setPicked((prev) => new Set([...prev, keyOf(r)]))
        setRepayInput(null)
      }
      const extra = r.dupes.length
      if (ok) showToast(extra ? `已撤销（含旧版多记的${extra}条）` : '已撤销「已经付过了」，此期恢复为待还', async () => {
        for (const m of marks) await addTx(m)
      })
      return
    }
    const t = txs.find((x) => x.id === payerOf(r))
    if (!t) return
    if (editsInstead(t)) {
      editRepay(t)
      return
    }
    const diffs = diffsOf(t.id, credit)
    setBusy(true)
    const ok = await useStore.getState().changeGroup(async () => {
      const done = await removeTx(t.id)
      for (const d of done ? diffs : []) await removeTx(d.id)
      return done
    })
    setBusy(false)
    if (!ok) return
    showToast(t.type === 'adjust' ? '已撤销「已经付过了」，此单恢复为待还' : `已删除${mmdd(t.date)}的还款¥${fmtYuan(t.amount)}，此单恢复为待还`, async () => {
      if (await addTx(t)) for (const d of diffs) await addTx(d)
    })
  }
  const repayById = (id: string | null) => (id ? txs.find((x) => x.id === id) ?? null : null)

  /**
   * 勾中且「能记结清」的那些订单 id。分期订单能勾（要算进金额），但不写进 settles——
   * settles 指的是一整单结清，分期有好几期，说不清勾一下算结清了整单还是某一期。
   */
  function settlesOfPicked(): string[] | null {
    const ids = billRows.filter((r) => r.selectable && picked.has(keyOf(r))).map((r) => r.tx.id)
    return ids.length ? ids : null
  }

  /**
   * 勾中的分期那几期，存成「哪一单#第几期」（0016，用户 2026-12-09：「勾哪期就记哪期」）。
   * compute.creditPeriods 在别的钱分完以后，用这笔还款补满这几期；以前不存，钱从最早到期的那期往后顶，
   * 提前还耳机第 3 期，钱却算给了衣服第 2 期。
   */
  function partsOfPicked(): string[] | null {
    const keys = billRows.filter((r) => !r.selectable && picked.has(keyOf(r))).map(keyOf)
    return keys.length ? keys : null
  }

  /**
   * 删掉正在改的这笔还款。结清关系挂在这条记录上，删了它，被它结清的订单
   * 自动回到账单里，不用另外去取消勾选。
   */
  async function deleteRepay() {
    const t = editingRepay
    if (!t) return
    const n = t.settles?.length ?? 0
    if (!window.confirm(`删除${mmdd(t.date)}的还款¥${fmtYuan(t.amount)}？${n ? `其结清的${n}单将恢复为待还。` : ''}`)) return
    // 挂在它上面的差额校准一起删：留着就成了一条没头没尾的校准
    const diffs = creditTarget2 ? diffsOf(t.id, creditTarget2) : []
    setBusy(true)
    const ok = await useStore.getState().changeGroup(async () => {
      const done = await removeTx(t.id)
      for (const d of done ? diffs : []) await removeTx(d.id)
      return done
    })
    setBusy(false)
    if (!ok) return
    setCreditTarget2(null)
    showToast(`已删除还款¥${fmtYuan(t.amount)}`, async () => {
      // 撤销就是把原样那条加回去：id 和 settles 都不变，结清关系跟着一起回来
      if (await addTx(t)) {
        for (const d of diffs) await addTx(d)
        showToast('已恢复还款')
      }
    })
  }

  async function repay() {
    if (!creditTarget2 || !repayCents || repayCents <= 0) return
    const credit = creditTarget2
    setBusy(true)
    if (editingRepay) {
      const next: Transaction = {
        ...editingRepay,
        account_id: editFrom ?? editingRepay.account_id,
        note: editNote.trim() || null,
        amount: repayCents,
        settles: settlesOfPicked(),
        settle_parts: partsOfPicked(),
      }
      // 还款和它的差额校准在修改和删除记录里算一次（改回时一起回去）
      const ok = await useStore.getState().changeGroup(async () => {
        const done = await editTx(next)
        if (done) {
          // 差额校准跟着改：要的话改第一条（没有就加一条），多的删掉；不要了就全删
          const old = diffsOf(editingRepay.id, credit)
          if (coverAll) {
            if (old[0]) await editTx({ ...old[0], amount: -repayDelta, note: diffNote(-repayDelta), settles: diffSettles(editingRepay.id) })
            else await addTx(diffTx(credit, editingRepay.id, -repayDelta, editingRepay.date))
          }
          for (const d of coverAll ? old.slice(1) : old) await removeTx(d.id)
        }
        return done
      })
      setBusy(false)
      if (!ok) return
      setCreditTarget2(null)
      showToast(`已修改还款¥${fmtYuan(repayCents)}`)
      return
    }
    if (!fromAcc) {
      setBusy(false)
      return
    }
    const tx: Transaction = {
      id: newId(),
      date: today(),
      type: 'transfer',
      amount: repayCents,
      account_id: fromAcc.id,
      to_account_id: credit.id,
      category_id: null,
      note: '还款',
      installments: null,
      settles: settlesOfPicked(),
      settle_parts: partsOfPicked(),
      hidden: null, is_offset: null,
      created_at: nowIso(),
    }
    const ok = await addTx(tx)
    // 勾上的全部算还清：差额（少付为正、多付为负）记一条这个白条上的校准，挂在这笔还款上
    const diff = ok && coverAll ? diffTx(credit, tx.id, -repayDelta, tx.date) : null
    const diffOk = diff ? await addTx(diff) : false
    setBusy(false)
    if (!ok) return
    setCreditTarget2(null)
    showToast(`已记还款¥${fmtYuan(repayCents)} · ${fromAcc.name} → ${credit.name}`, async () => {
      if (diff && diffOk) await removeTx(diff.id)
      const removed = await removeTx(tx.id)
      if (removed) showToast(`已撤销还款¥${fmtYuan(repayCents)}`)
    })
  }

  /**
   * 按到期日切段渲染。分期多了之后 11/1 和 12/1 的行会混在一起看不出断点，
   * 所以每个到期日单独一段，段头写日期 + 这一期合计；点段头整组勾选，
   * 「提前还一期」一下就选好了（用户 2026-09-08 提的）。
   * 只有一个日期时不画段头——一条横线加个标题反而更碎。
   * 行上的「· 12/8 到期」只在上面已经写了同一个日子时省掉：有段头的、或只有一个日子且和小结（summaryDate）写的一样。
   */
  function billSection(rows: BillRow[], summaryDate: string | null) {
    const groups = groupByDue(rows)
    if (groups.length <= 1) {
      const showDue = !(groups[0] && summaryDate && groups[0].date === summaryDate)
      return rows.map((r) => billLine(r, showDue))
    }
    return groups.map((g) => {
      const keys = g.rows.map(keyOf)
      const allOn = keys.every((k) => picked.has(k))
      return (
        <div key={g.date} className="mt-1.5 first:mt-0">
          <button
            type="button"
            className="w-full flex items-baseline justify-between px-1 py-1 text-[11px]"
            onClick={() => {
              const next = new Set(picked)
              for (const k of keys) allOn ? next.delete(k) : next.add(k)
              setPicked(next)
              setRepayInput(null)
            }}
          >
            <span className={allOn ? 'text-brand-ink font-medium' : 'text-muted'}>
              {mmdd(g.date)} 到期 · {g.rows.length} 笔
            </span>
            {/* 和「往后还有 N 期 · ¥X」、勾选加总同一个口径：还欠多少 */}
            <span className={`num ${allOn ? 'text-brand-ink font-medium' : 'text-muted'}`}>{fmtYuan(g.rows.reduce((x, r) => x + r.due.amount - r.paid, 0), { symbol: true })}</span>
          </button>
          <div className="border-t border-line">{g.rows.map((r) => billLine(r, false))}</div>
        </div>
      )
    })
  }

  /** 「已经付过了」那一栏的一行：没有勾选框，点了没反应；被那条记录 / 那笔还款结清的长按能撤销 */
  function paidLine(r: BillRow) {
    const { icon, title } = planTitle(r.tx.category_id, r.tx.note)
    const by = repayById(payerOf(r))
    return (
      <div
        key={keyOf(r)}
        className="w-full flex items-center gap-2.5 py-2 border-t border-line first:border-t-0 select-none [-webkit-touch-callout:none]"
        onPointerDown={(e) => by && pressStart(e, r)}
        onPointerMove={pressMove}
        onPointerUp={pressEnd}
        onPointerLeave={pressEnd}
        onPointerCancel={pressEnd}
        onContextMenu={(e) => e.preventDefault()}
      >
        <span className="w-[19px] h-[19px] rounded-md shrink-0 flex items-center justify-center text-[12px] font-bold bg-income/15 text-income">✓</span>
        <span className="text-xl w-7 shrink-0 flex items-center justify-center opacity-60">
          <CatIcon icon={icon} size={24} />
        </span>
        <span className="flex-1 min-w-0">
          <span className="block text-sm truncate text-muted">{title}</span>
          <span className="block text-[11px] text-muted num">
            {mmdd(r.tx.date)}
            下单{r.due.of > 1 ? `¥${fmtYuan(r.tx.amount)} · 第${r.due.seq}/${r.due.of}期` : ''}
            {creditTarget2?.repay_day ? ` · ${mmdd(r.due.date)}到期` : ''}
          </span>
          {by ? (
            <span className="block text-[11px] text-income num">
              {`${mmdd(by.date)}${by.type === 'transfer' && by.account_id ? ` · ${nameOf(by.account_id)}` : ''}`}
            </span>
          ) : null}
        </span>
        <span className="num text-sm shrink-0 text-muted font-medium">¥{fmtYuan(r.due.amount)}</span>
      </div>
    )
  }

  /** 白条面板里一行账单。本期和「往后」两段共用，只是往后那段整体灰一档。长按任意一行弹「已经付过了 / 算下一期」 */
  function billLine(r: BillRow, showDue: boolean) {
    const { icon, title } = planTitle(r.tx.category_id, r.tx.note)
    const on = picked.has(keyOf(r))
    const ahead = r.state === 'upcoming'
    const by = repayById(r.settledBy)
    return (
      <div key={keyOf(r)} className={`border-t border-line first:border-t-0 ${on ? 'bg-brand-soft' : ''}`}>
        <button
          type="button"
          className="w-full text-left flex items-center gap-2.5 py-2 select-none [-webkit-touch-callout:none]"
          onPointerDown={(e) => pressStart(e, r)}
          onPointerMove={pressMove}
          onPointerUp={pressEnd}
          onPointerLeave={pressEnd}
          onPointerCancel={pressEnd}
          onContextMenu={(e) => e.preventDefault()}
          onClick={() => {
            // 长按弹了菜单，松手的这一下不算点击
            if (press.current.fired) {
              press.current.fired = false
              return
            }
            togglePick(keyOf(r))
          }}
        >
          <span className={`w-[19px] h-[19px] rounded-md shrink-0 flex items-center justify-center text-[12px] font-bold ${on ? 'bg-brand text-on-brand' : 'border-2 border-line'}`}>
            {on ? '✓' : ''}
          </span>
          <span className={`text-xl w-7 shrink-0 flex items-center justify-center ${ahead || by ? 'opacity-60' : ''}`}>
            <CatIcon icon={icon} size={24} />
          </span>
          <span className="flex-1 min-w-0">
            <span className={`block text-sm truncate ${ahead || by ? 'text-muted' : ''}`}>{title}</span>
            <span className="block text-[11px] text-muted num">
              {mmdd(r.tx.date)}
              下单{r.due.of > 1 ? `¥${fmtYuan(r.tx.amount)} · 第${r.due.seq}/${r.due.of}期` : ''}
              {creditTarget2?.repay_day && showDue ? ` · ${mmdd(r.due.date)}到期` : ''}
            </span>
            {/* 逾期要说清欠了多久：平台那边多半已经在计息了 */}
            {r.state === 'overdue' ? <span className="block text-[11px] text-expense">已逾期 {daysBetween(r.due.date, today0)} 天</span> : null}
            {by ? (
              <span className="block text-[11px] text-income num">
                已经付过了 · {mmdd(by.date)}
                {by.type === 'transfer' && by.account_id ? ` · ${nameOf(by.account_id)}` : ''}
              </span>
            ) : r.paid >= r.due.amount ? (
              <span className="block text-[11px] text-income">{ahead ? '已提前还' : '此期已还清'}</span>
            ) : r.paid > 0 ? (
              <span className="block text-[11px] text-income num">还差¥{fmtYuan(r.due.amount - r.paid)}</span>
            ) : null}
            {r.due.seq === 1 && r.tx.due_shift === 1 ? <span className="block text-[11px] text-brand-ink">已顺延至下期</span> : null}
          </span>
          <span className={`num text-sm shrink-0 ${ahead || r.paid >= r.due.amount ? 'text-muted font-medium' : 'font-medium'}`}>¥{fmtYuan(r.due.amount)}</span>
        </button>
        {/* 平台有账单周期，App 不知道那个截止日。本期还过款之后才下的单，行上直接给两个按钮让用户定 */}
        {r.afterRepay && !editingRepay ? (
          <div className="pl-[58px] pr-1 pb-2 -mt-1">
            <div className="text-[11px] text-adjust mb-1.5">可能算下期：</div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" disabled={busy} className="text-[12px] px-2.5 py-1 rounded-full border bg-card border-line disabled:opacity-40" onClick={() => markPaid(r)}>
                已经付过了
              </button>
              {creditTarget2?.repay_day ? (
                <button type="button" disabled={busy} className="text-[12px] px-2.5 py-1 rounded-full border bg-card border-line disabled:opacity-40" onClick={() => setDueShift(r, 1)}>
                  算下一期
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  const planTitle = (categoryId: string | null, note: string | null): { icon: string; title: string } => {
    const c = categoryId ? catMap.get(categoryId) : undefined
    const parent = c?.parent_id ? catMap.get(c.parent_id) : c
    const name = c ? (c.parent_id ? `${parent?.name ?? ''} · ${c.name}` : c.name) : '未分类'
    const icon = (c?.parent_id ? c.icon ?? guessIcon(c.name) : null) ?? parent?.icon ?? '🧾'
    return { icon, title: note ? `${name} · ${note}` : name }
  }

  return (
    <div className="px-4 pb-6">
      <div className="flex items-center justify-between pt-4 pb-1">
        <span className="text-2xl font-bold">账户</span>
        <Link to="/settings" className="text-sm text-brand-ink px-2 py-1">
          设置
        </Link>
      </div>
      {/* 「设置」留在第一行，助手第二行（用户 2026-11-28 定的） */}
      <AssistantRow className="mb-3" />

      <div className="card p-4 mb-3">
        {/* 大数字和首页保持同一个口径：资产账户之和，不含白条。
            以前这里是「总余额」（已经减掉白条），两页大数字差一个欠款额，对着看容易懵。
            全项目只留三个词：总资产（不含白条）、白条待还、净资产（前两者相减）。 */}
        <div className="flex items-center justify-between">
          <span className="text-xs text-muted">总资产</span>
          <HelpTip title="账户和白条">
            <p>点击账户输入实际余额：一致则不记录；不一致时差额记为一条「余额校准」，不计入收支，可随时删除。</p>
            {credits.length ? <p>白条：下单记为支出（账户选白条、填写期数），到期日按还款日计算；平台扣款时打开白条，勾选所还各项后记还款，记为转账。</p> : null}
          </HelpTip>
        </div>
        <div className={`num text-3xl font-bold ${assetTotal < 0 ? 'text-expense' : ''}`}>{fmtYuan(assetTotal, { symbol: true })}</div>
        {/* 同步失败时这里是用户最先看见的地方，得能就地重试——
            以前只有设置页那个不像按钮的状态格能点，等于没有。 */}
        {/* 正常时不显示（用户 2026-12-04：页面太冗杂），只在自动重试、同步失败、有待上传时出现 */}
        {syncFailed || syncRetrying || outboxCount > 0 ? (
          <div className={`text-xs mt-1 flex items-center gap-2 ${syncFailed ? 'text-adjust' : 'text-muted'}`}>
            <span>
              {[syncRetrying ? '正在自动重试' : syncFailed ? `同步失败${syncError ? `：${syncError}` : ''}` : '', outboxCount > 0 ? `${outboxCount}笔待上传` : '']
                .filter(Boolean)
                .join(' · ')}
            </span>
            {syncFailed ? (
              <button type="button" className="chip shrink-0" style={{ padding: '2px 9px' }} disabled={syncing} onClick={() => void refresh()}>
                {syncing ? '同步中…' : '重试'}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        {assets.map((a) => {
          const lc = lastAdjusts.get(a.id) ?? null
          return (
            <button key={a.id} type="button" className="card p-4 text-left flex items-center gap-3" onClick={() => open(a)}>
              <AccountIcon name={a.name} />
              <span className="flex-1 min-w-0">
                <span className="block font-medium">{a.name}</span>
                <span className="block text-xs text-muted">{lc ? `上次校准 ${fmtIsoZh(lc)}` : '未校准'}</span>
              </span>
              <span className="text-right">
                <span className={`block num text-lg font-semibold ${(bal[a.id] ?? 0) < 0 ? 'text-expense' : ''}`}>{fmtYuan(bal[a.id] ?? 0)}</span>
                {/* 本月这个账户进出了多少。转账两头都算、校准也算，所以它和余额的变化能对上。 */}
                {(() => {
                  const m = byAcc.get(a.id)
                  if (!m || m.delta === 0) return null
                  return (
                    <span className={`block num text-[11px] ${m.delta < 0 ? 'text-expense' : 'text-income'}`}>
                      本月 {fmtYuan(m.delta, { sign: true })}
                    </span>
                  )
                })()}
              </span>
            </button>
          )
        })}

        {/* 白条平时收成一行：欠款合计 + 接下来要还的。点开才展开各平台，再点收起。 */}
        {credits.length ? (
          <div className="card p-4 pt-3">
            <button type="button" className="w-full text-left flex items-center gap-3" onClick={() => setCreditOpen(!creditOpen)}>
              <AccountIcon name="白条" />
              <span className="flex-1 min-w-0">
                <span className="block font-medium">白条</span>
                {withDebt ? <span className="block text-xs text-muted">{withDebt}个有欠款</span> : null}
              </span>
              <span className="text-right">
                <span className={`block num text-lg font-semibold ${debt > 0 ? 'text-expense' : 'text-muted'}`}>{debt > 0 ? `欠 ${fmtYuan(debt)}` : '已还清'}</span>
                <span className="block num text-[11px] text-muted">
                  {dueTotal > 0 ? `待还${fmtYuan(dueTotal)} ` : ''}{creditOpen ? '⌄' : '›'}
                </span>
              </span>
            </button>
            {creditOpen ? (
              <div className="mt-2 ml-5 pl-3 border-l-2 border-brand">
                {credits.map((c) => {
                  const owed = Math.max(0, -(bal[c.id] ?? 0))
                  const d = due.get(c.id) ?? 0
                  // 只数还欠着的（本期全还清了还写「本期2笔」像是没还）
                  const n = creditBill(txs, c, today0).rows.filter((r) => r.paid < r.due.amount).length
                  return (
                    <button key={c.id} type="button" className="w-full text-left flex items-center gap-2.5 py-2.5" onClick={() => openCredit(c)}>
                      <AccountIcon name={c.name} size={28} />
                      <span className="flex-1 min-w-0">
                        <span className="block text-[15px]">{c.name}</span>
                        {n ? <span className="block text-[11px] text-muted">本期{n}笔</span> : null}
                      </span>
                      <span className="text-right">
                        <span className={`block num font-semibold ${owed > 0 ? 'text-expense' : 'text-muted text-sm'}`}>{owed > 0 ? `欠 ${fmtYuan(owed)}` : '已还清'}</span>
                        {/* 各家还款日不同，直接把日期写出来，比「本月应还」准 */}
                        {d > 0 ? (
                          <span className="block num text-[11px] text-muted">
                            {c.repay_day ? `${mmdd(currentDueDate(today0, c.repay_day) ?? today0)} 应还` : '待扣款'} {fmtYuan(d)}
                          </span>
                        ) : null}
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {shares.length ? (
        <div className="card p-4 mt-3">
          <div className="text-xs text-muted mb-2">资产分布</div>
          <div className="flex h-2.5 rounded-full overflow-hidden bg-line">
            {shares.map((s) => (
              <span key={s.id} style={{ width: `${s.ratio * 100}%`, background: accountColor(nameOf(s.id)) }} />
            ))}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2.5 text-[11px] text-muted">
            {shares.map((s) => (
              <span key={s.id} className="flex items-center gap-1.5">
                <i className="w-2 h-2 rounded-full" style={{ background: accountColor(nameOf(s.id)) }} />
                {nameOf(s.id)} {Math.round(s.ratio * 100)}%
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {/* 收入分配方案（2026-12-14，用户：放到账户页最底下）：只做计算、不动账本，点进 /salary */}
      <Link to="/salary" className="card p-4 mt-3 flex items-center gap-3">
        <span className="flex-1 min-w-0">
          <span className="block font-medium">收入分配方案</span>
          <span className="block text-xs text-muted">{salaryPlan ? `到手 ${planYuan(salaryPlan.income)}` : '未填写'}</span>
        </span>
        {salaryPlan ? (
          <span className="text-right">
            <span className="block text-[11px] text-muted">最终剩余</span>
            <span className={`block num text-lg font-semibold ${runPlan(salaryPlan).final < 0 ? 'text-expense' : ''}`}>{planYuan(runPlan(salaryPlan).final)}</span>
          </span>
        ) : null}
        <span className="text-muted">›</span>
      </Link>

      {/* 白条弹层：本期小结 + 分期明细 + 底栏记还款 + 核对待还（2026-12-01 用户看可点原型定的） */}
      <Sheet
        open={Boolean(creditTarget2)}
        onClose={() => setCreditTarget2(null)}
        title={creditTarget2 ? `${creditTarget2.name} · ${creditTitle(bal[creditTarget2.id] ?? balances(otxs, [creditTarget2])[creditTarget2.id] ?? 0)}` : ''}
        footer={
          creditTarget2 ? (
            <>
              {/* 选中的总金额常驻底栏，勾一下跟着变，翻到哪都看得见（用户：「应该显示选中的总金额」） */}
              <div className="flex items-baseline justify-between">
                <span className="text-xs text-muted">{editingRepay ? `编辑${mmdd(editingRepay.date)}的还款` : `已选${pickedCount}笔`}</span>
                <span className="num text-[22px] font-bold">{fmtYuan(pickedSum, { symbol: true })}</span>
              </div>
              <div className="flex items-center gap-2 mt-1.5">
                {editingRepay ? (
                  <button type="button" className="flex items-center gap-1.5 text-sm min-w-0 flex-1" onClick={() => setFromOpen(!fromOpen)}>
                    {editFrom ? <AccountIcon name={accMap.get(editFrom)?.name ?? ''} size={20} /> : null}
                    <span className="truncate">{editFrom ? (accMap.get(editFrom)?.name ?? '?') : '?'}</span>
                    <span className="text-muted text-xs shrink-0">→ {creditTarget2.name} ▾</span>
                  </button>
                ) : (
                  <button type="button" className="flex items-center gap-1.5 text-sm min-w-0 flex-1" onClick={() => setFromOpen(!fromOpen)}>
                    {fromAcc ? <AccountIcon name={fromAcc.name} size={20} /> : null}
                    <span className="truncate">{fromAcc?.name ?? '?'}</span>
                    <span className="text-muted text-xs shrink-0">→ {creditTarget2.name} ▾</span>
                  </button>
                )}
                <span className="text-lg">¥</span>
                <input
                  inputMode="decimal"
                  className="w-28 num text-lg font-semibold bg-bg rounded-xl px-3 py-1.5 text-right"
                  value={repayText}
                  onChange={(e) => setRepayInput(e.target.value)}
                />
              </div>
              {fromOpen ? (
                <ChipGroup
                  options={assets.map((a) => ({ id: a.id, label: a.name, node: <AccountIcon name={a.name} size={18} /> }))}
                  value={(editingRepay ? editFrom : fromAcc?.id) ?? ''}
                  onChange={(id) => {
                    if (editingRepay) setEditFrom(id)
                    else setRepayFrom(id)
                    setFromOpen(false)
                  }}
                  className="mt-2"
                />
              ) : null}
              {editingRepay ? (
                <input
                  className="w-full mt-2 bg-bg rounded-xl px-3 py-1.5 text-sm"
                  placeholder="备注（选填）"
                  value={editNote}
                  onChange={(e) => setEditNote(e.target.value)}
                />
              ) : null}
              {/* 金额和勾的对不上：问一句差额是什么。默认「勾上的全部算还清」，差额记一条校准（用户选的「甲」） */}
              {repayDelta !== 0 ? (
                <div className="mt-2 rounded-xl bg-bg px-3 py-2">
                  <div className="text-[12px] mb-1.5">
                    {repayDelta < 0 ? '少付' : '多付'}
                    <span className="num font-semibold">{fmtYuan(Math.abs(repayDelta), { symbol: true })}</span>，差额为：
                  </div>
                  <span className="inline-flex flex-wrap rounded-full bg-card p-0.5 mb-1.5">
                    {repayDelta < 0
                      ? (['free', 'later'] as const).map((k) => (
                          <button key={k} type="button" className={`px-2.5 py-1 rounded-full text-[12px] ${lessMode === k ? 'bg-ink text-white' : 'text-muted'}`} onClick={() => setLessMode(k)}>
                            {k === 'free' ? '优惠/抹零' : '下期再还'}
                          </button>
                        ))
                      : (['fee', 'ahead'] as const).map((k) => (
                          <button key={k} type="button" className={`px-2.5 py-1 rounded-full text-[12px] ${moreMode === k ? 'bg-ink text-white' : 'text-muted'}`} onClick={() => setMoreMode(k)}>
                            {k === 'fee' ? '利息/手续费' : '顶到下一期'}
                          </button>
                        ))}
                  </span>
                  {askDiffTo ? (
                    <div className="mb-1.5">
                      <div className="text-[11px] text-muted mb-1">计入哪一单（统计用）</div>
                      <div className="flex gap-1.5 overflow-x-auto no-scrollbar">
                        {[null, ...pickedOrders].map((o) => {
                          const on = (o?.id ?? null) === diffToEff
                          return (
                            <button key={o?.id ?? 'all'} type="button" className={`shrink-0 px-2.5 py-1 rounded-full text-[12px] max-w-[9rem] truncate ${on ? 'bg-ink text-white' : 'bg-card text-muted'}`} onClick={() => setDiffTo(o?.id ?? null)}>
                              {o ? (o.note || describeTx(o, accMap, catMap).title) : '按比例'}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ) : null}
                  {!coverAll && repayDelta < 0 ? <div className="text-[11px] text-muted">剩余{fmtYuan(-repayDelta, { symbol: true })}待还</div> : null}
                  {aheadExtra > 0 ? <div className="text-[11px] text-muted">超出{fmtYuan(aheadExtra, { symbol: true })}计入余额</div> : null}
                </div>
              ) : null}
              {/* 实时预告这笔钱会抵到哪几期：一笔都没勾、自己填了金额时才显示（勾了的话抵的就是勾的那几笔） */}
              {alloc && pickedSum === 0 ? <div className="text-[11px] text-brand-ink mt-1.5 num">{alloc}</div> : null}
              <button
                type="button"
                disabled={busy || (!editingRepay && !fromAcc) || !repayCents || repayCents <= 0}
                className="w-full rounded-2xl bg-brand text-on-brand py-3 font-semibold mt-2.5 disabled:opacity-40"
                onClick={repay}
              >
                {editingRepay ? '保存修改' : '记还款'}
              </button>
              {editingRepay ? (
                <div className="flex gap-2 mt-2">
                  <button type="button" disabled={busy} className="flex-1 rounded-2xl bg-expense-soft text-expense py-2.5 text-sm font-medium disabled:opacity-40" onClick={deleteRepay}>
                    删除还款
                  </button>
                  <button type="button" className="flex-1 rounded-2xl bg-bg text-muted py-2.5 text-sm font-medium" onClick={() => openCredit(creditTarget2)}>
                    取消
                  </button>
                </div>
              ) : null}
            </>
          ) : null
        }
      >
        {creditTarget2 ? (
          <>
            {bill && billRows.length ? (
              <>
                {/* 本期小结挪到最上面（用户：「总付款额在太下面了」）。「已还」是分配到本期这几行的钱 */}
                <div className="rounded-xl bg-bg px-3 py-2.5 mt-1 mb-3">
                  <div className="text-xs text-muted mb-1.5">{bill.dueDate ? `本期 · ${mmdd(bill.dueDate)} 到期` : '待扣款'}</div>
                  <div className="grid grid-cols-3 text-center">
                    <span>
                      <span className="block text-[11px] text-muted">该还</span>
                      <span className="block num font-semibold">{fmtYuan(bill.total, { symbol: true })}</span>
                    </span>
                    <span>
                      <span className="block text-[11px] text-muted">已还</span>
                      <span className="block num font-semibold text-income">{fmtYuan(bill.paid, { symbol: true })}</span>
                    </span>
                    <span>
                      <span className="block text-[11px] text-muted">还差</span>
                      <span className={`block num font-semibold ${bill.left > 0 ? 'text-expense' : 'text-muted'}`}>{fmtYuan(bill.left, { symbol: true })}</span>
                    </span>
                  </div>
                  {bill.overdueTotal > 0 ? (
                    <div className="text-[11px] text-expense num mt-1.5">其中{fmtYuan(bill.overdueTotal, { symbol: true })}已逾期</div>
                  ) : null}
                  {/* 多还的钱去哪了要交代清楚，否则「已还」比你实际打进去的少，看着像丢了 */}
                  {bill.prepaid > 0 ? (
                    <div className="text-[11px] text-income num mt-1.5">另有{fmtYuan(bill.prepaid, { symbol: true })}已提前还款，抵{mmdd(lastPrepaidDate(bill))}期</div>
                  ) : null}
                </div>
                {dueRows.length ? (
                  <>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-xs text-muted">待还</span>
                      {/* 全选只管本期还没还的那几行：往后的收着，想提前还自己展开去勾 */}
                      <button
                        type="button"
                        className="text-[11px] text-brand-ink px-1"
                        onClick={() => {
                          const keys = dueRows.map(keyOf)
                          const all = keys.every((k) => picked.has(k))
                          const next = new Set(picked)
                          for (const k of keys) all ? next.delete(k) : next.add(k)
                          setPicked(next)
                          setRepayInput(null)
                        }}
                      >
                        {dueRows.every((r) => picked.has(keyOf(r))) ? '全不选' : '全选'}
                      </button>
                    </div>
                    <div className="mb-3">{billSection(dueRows, bill.dueDate)}</div>
                  </>
                ) : null}
                {/* 已经付过的单划到这一栏（用户 2026-12-01：「选择已经付过了，就应该直接划到付过了一栏」），不能再勾、不能再点「已经付过了」，长按撤销 */}
                {paidRows.length ? (
                  <>
                    <button type="button" className="w-full flex items-center justify-between py-2.5 border-t border-line text-xs" onClick={() => setPaidOpen(!paidOpen)}>
                      <span className="text-income">
                        已经付过了 · {paidRows.length} 笔 · <span className="num">{fmtYuan(paidRows.reduce((s, r) => s + r.due.amount, 0), { symbol: true })}</span>
                      </span>
                      <span className="text-brand-ink">{paidOpen ? '▴' : '▾'}</span>
                    </button>
                    {paidOpen ? <div className="mb-3">{paidRows.map(paidLine)}</div> : null}
                  </>
                ) : null}
                {/* 往后几期收起来，点开才列（用户：「往后还多少应该收起来，可以展开」） */}
                {upRows.length ? (
                  <>
                    <button type="button" className="w-full flex items-center justify-between py-2.5 border-t border-line text-xs" onClick={() => setUpOpen(!upOpen)}>
                      <span className="text-muted">
                        往后还有 {upRows.length} 期 · <span className="num">{fmtYuan(upRows.reduce((s, r) => s + r.due.amount - r.paid, 0), { symbol: true })}</span>
                      </span>
                      <span className="text-brand-ink">{upOpen ? '▴' : '▾'}</span>
                    </button>
                    {upOpen ? <div className="mb-3">{billSection(upRows, null)}</div> : null}
                  </>
                ) : null}
              </>
            ) : null}

            {!editingRepay && recentRepays.length ? (
              <>
                {/* 最近还款也收起来，点开才列（用户 2026-12-04：「白条最近还款也可以收起来吧，太多了」） */}
                <button type="button" className="w-full flex items-center justify-between py-2.5 border-t border-line text-xs" onClick={() => setRepaysOpen(!repaysOpen)}>
                  <span className="text-muted">
                    最近还款 · {recentRepays.length}笔
                  </span>
                  <span className="text-brand-ink">{repaysOpen ? '▴' : '▾'}</span>
                </button>
                {repaysOpen ? <div className="mb-1">
                  {recentRepays.map((t) => {
                    const d = diffsOf(t.id, creditTarget2).reduce((s, x) => s + x.amount, 0)
                    return (
                      <button key={t.id} type="button" className="w-full text-left flex items-center gap-2.5 py-2 border-t border-line first:border-t-0" onClick={() => editRepay(t)}>
                        <span className="flex-1 min-w-0 text-sm num">
                          {Number(t.date.slice(5, 7))}/{Number(t.date.slice(8))}
                          <span className="text-muted"> · {t.account_id ? nameOf(t.account_id) : '?'}</span>
                        </span>
                        <span className="text-[11px] text-muted shrink-0 num">
                          {[t.settles?.length ? `结清${t.settles.length}单` : '', t.settle_parts?.length ? `勾${t.settle_parts.length}期` : '', d ? `差额${fmtYuan(Math.abs(d))}` : ''].filter(Boolean).join(' · ')}
                        </span>
                        <span className="num text-sm font-medium shrink-0">¥{fmtYuan(t.amount)}</span>
                        <span className="text-muted text-xs shrink-0">›</span>
                      </button>
                    )
                  })}
                </div> : null}
              </>
            ) : null}
            <button
              type="button"
              className="w-full rounded-2xl bg-brand-soft text-brand-ink py-3 font-medium mt-2"
              onClick={() => {
                const a = creditTarget2
                dropBack()
                setCreditTarget2(null)
                open(a)
              }}
            >
              核对待还
            </button>
            {/* 京东那条规矩的开关。只对有还款日的账户有意义——先用后付没有「周期」这回事。
                规则有个已知边界（逾期还款之后同周期再下单会多顺延一期），所以得能自己关掉，
                不用等我改代码。还款日本身没有界面，是直接在库里设的，这个开关比它更需要 */}
            {creditTarget2.repay_day !== null ? (
              <button
                type="button"
                disabled={busy}
                className="w-full flex items-start gap-3 text-left mt-4 pt-3 border-t border-line disabled:opacity-40"
                onClick={async () => {
                  const a = creditTarget2
                  const next = !a.defer_after_repay
                  setBusy(true)
                  const ok = await updateAccount(a.id, { defer_after_repay: next })
                  setBusy(false)
                  if (ok) {
                    setCreditTarget2({ ...a, defer_after_repay: next })
                    showToast(next ? '已开启：还款后的订单计入下一期' : '已关闭：还款后的订单计入下一期')
                  }
                }}
              >
                <span className="flex-1 min-w-0">
                  <span className="block text-sm">还款后的订单计入下一期</span>
                </span>
                <span
                  className={`w-11 h-6 rounded-full shrink-0 mt-0.5 flex items-center px-0.5 transition-colors ${creditTarget2.defer_after_repay ? 'bg-brand justify-end' : 'bg-line justify-start'}`}
                >
                  <span className="w-5 h-5 rounded-full bg-card shadow-sm" />
                </span>
              </button>
            ) : null}
          </>
        ) : null}
      </Sheet>

      {/* 长按一笔弹的菜单（挂在 body 上，叠在白条弹层上面） */}
      <Sheet open={Boolean(menuRow)} onClose={() => setMenuRow(null)} title={menuRow ? `${mmdd(menuRow.tx.date)} ${planTitle(menuRow.tx.category_id, menuRow.tx.note).title}` : ''}>
        {menuRow && creditTarget2 ? (
          <>
            <div className="text-[11px] text-muted num mb-2">
              ¥{fmtYuan(menuRow.tx.amount)}
              {menuRow.due.of > 1 ? ` · 第${menuRow.due.seq}/${menuRow.due.of}期 · ¥${fmtYuan(menuRow.due.amount)}` : ''}
              {creditTarget2.repay_day ? ` · ${mmdd(menuRow.due.date)}到期` : ''}
            </div>
            <div className="rounded-xl border border-line overflow-hidden mb-1">
              {payerOf(menuRow) ? (
                <button type="button" disabled={busy} className="w-full text-left px-3 py-3 border-b border-line last:border-b-0 disabled:opacity-40" onClick={() => undoPaid(menuRow)}>
                  <span className="block text-[15px]">
                    {editsInstead(repayById(payerOf(menuRow))) ? '编辑还款' : '撤销「已经付过了」'}
                  </span>
                  <span className="block text-[11px] text-muted">
                    {repayById(payerOf(menuRow))?.type !== 'transfer'
                      ? '此单恢复为待还'
                      : editsInstead(repayById(payerOf(menuRow)))
                        ? `${mmdd(repayById(payerOf(menuRow))?.date ?? today0)}的还款还勾了其他各期`
                        : `删除${mmdd(repayById(payerOf(menuRow))?.date ?? today0)}的还款，此单恢复为待还`}
                  </span>
                </button>
              ) : menuRow.paid < menuRow.due.amount ? (
                <button type="button" disabled={busy} className="w-full text-left px-3 py-3 border-b border-line last:border-b-0 disabled:opacity-40" onClick={() => markPaid(menuRow)}>
                  <span className="block text-[15px]">已经付过了</span>
                  <span className="block text-[11px] text-muted">不扣任何账户</span>
                </button>
              ) : null}
              {/* 已经付过的只给「撤销」 */}
              {creditTarget2.repay_day && !payerOf(menuRow) ? (
                <button
                  type="button"
                  disabled={busy}
                  className="w-full text-left px-3 py-3 border-b border-line last:border-b-0 disabled:opacity-40"
                  onClick={() => setDueShift(menuRow, menuRow.tx.due_shift === 1 ? 0 : 1)}
                >
                  <span className="block text-[15px]">{menuRow.tx.due_shift === 1 ? '算回本期' : '算下一期'}</span>
                  {menuRow.tx.due_shift !== 1 && menuRow.due.of > 1 ? <span className="block text-[11px] text-muted">各期顺延一个月</span> : null}
                </button>
              ) : null}
              {menuRow.afterRepay ? (
                <button type="button" disabled={busy} className="w-full text-left px-3 py-3 disabled:opacity-40" onClick={() => setDueShift(menuRow, 0)}>
                  <span className="block text-[15px]">就算本期</span>
                  <span className="block text-[11px] text-muted">不再提醒「可能算下期」</span>
                </button>
              ) : null}
            </div>
          </>
        ) : null}
      </Sheet>

      <Sheet
        open={Boolean(target)}
        onClose={() => setTarget(null)}
        title={target ? `${target.name} · ${facadeOnly ? '输入余额' : creditTarget ? '输入待还金额' : '输入实际余额'}` : ''}
      >
        {/* 里页面才有标签：外页面就是一个光秃秃的输入框，看起来和任何记账 App 一样正常。
            反过来这也是本人辨认自己在哪一边的记号——有没有下面那些对账信息。 */}
        {showFacadeField ? <div className="text-xs text-muted mb-1">实际余额</div> : null}
        <div className="flex items-center gap-2 mb-3">
          <span className="text-2xl">¥</span>
          <input
            autoFocus
            inputMode="decimal"
            className="flex-1 num text-2xl font-semibold bg-bg rounded-xl px-3 py-2"
            value={input}
            onChange={(e) => onRealInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && confirm()}
          />
        </div>
        {showFacadeField ? (
          <>
            <div className="text-xs text-muted mb-1">对外显示</div>
            <div className="flex items-center gap-2 mb-3">
              <span className="text-2xl text-muted">¥</span>
              <input
                inputMode="decimal"
                className="flex-1 num text-2xl font-semibold bg-bg rounded-xl px-3 py-2"
                value={facadeInput}
                onChange={(e) => setFacadeInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && confirm()}
              />
            </div>
            {target && hiddenSum[target.id] ? (
              // 只在里页面（这个框本身只有里页面有）、只在藏过记录的账户出现。纯展示，上面「对外显示」那格不看它
              <div className="-mt-1 mb-3 flex items-center justify-between rounded-xl bg-brand-soft px-3 py-2 text-xs text-brand-ink">
                <span>隐藏金额汇总 · {hiddenSum[target.id].count} 笔</span>
                <span className="num font-medium">{fmtYuan(hiddenSum[target.id].cents, { sign: true })}</span>
              </div>
            ) : null}
            {lf ? (
              // 外页面校准记录哪里都不列，只在这里露最近一条（日期 + 差额）给本人核对；迁移出来的那条不算
              <div className="-mt-1 mb-3 flex items-center justify-between px-1 text-xs text-muted">
                <span>外页面上次校准 {fmtDateZh(lf.date, false)}</span>
                <span className="num">{fmtYuan(lf.cents, { sign: true })}</span>
              </div>
            ) : null}
          </>
        ) : null}
        {!facadeOnly ? (
          // 真实校准那一行的备注。外页面只有白条会走到这里（白条不分里外，是真校准），一个备注框不算露馅
          <input
            className="w-full mb-3 bg-bg rounded-xl px-3 py-2 text-sm"
            placeholder="余额校准"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && confirm()}
          />
        ) : null}
        <div className={`text-sm flex-col gap-1 mb-4 ${facadeOnly ? 'hidden' : 'flex'}`}>
          <div className="flex justify-between">
            <span className="text-muted">{creditTarget ? '推算待还' : '推算余额'}</span>
            <span className="num">{fmtYuan(shown)}</span>
          </div>
          <div className="flex justify-between font-medium">
            <span className="text-muted">差额</span>
            <span className={`num ${delta === null ? '' : delta < 0 ? 'text-expense' : delta > 0 ? 'text-income' : ''}`}>
              {delta === null ? '—' : delta === 0 ? '无差异' : fmtYuan(delta, { sign: true })}
            </span>
          </div>
        </div>
        <button
          type="button"
          disabled={busy || (facadeOnly ? parseYuan(input) === null : delta === null)}
          className="w-full rounded-2xl bg-brand text-on-brand py-3 font-semibold disabled:opacity-40"
          onClick={confirm}
        >
          {facadeOnly ? '确认' : delta === 0 && !(target && facadeChanged(target)) ? '关闭' : '保存'}
        </button>
      </Sheet>
    </div>
  )
}
