// 记一笔（新增 / 编辑同一页）。目标：普通一笔 = 输金额 → 保存 →（分类没选全时自动弹出分类面板）点二级 → 存好。
// 版式「甲 · 收据」（用户 2026-12-04 选的）：上面一张收据，下半屏默认键盘，点收据上的行换成那一行的面板。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AccountIcon } from '../components/AccountIcon'
import { CatIcon } from '../components/CatIcon'
import { ChipGroup } from '../components/ChipGroup'
import { DatePicker } from '../components/DatePicker'
import { Keypad } from '../components/Keypad'
import { OffsetPicker } from '../components/OffsetPicker'
import { PrepaidPicker } from '../components/PrepaidPicker'
import { TxDetails } from '../components/TxDetails'
import { Switch } from '../components/Switch'
import { categoryKindOf, childOrderByUse, deferOf, installmentPlan, offsetLinkOf, pickCategoryId, rootOrderByUse, splitAccounts } from '../lib/compute'
import { fmtDateRel, nowIso, today } from '../lib/date'
import { outerList } from '../lib/facade'
import { loadLocal, saveLocal } from '../lib/hooks'
import { newId } from '../lib/id'
import { guessIcon } from '../lib/icons'
import { fmtYuan, parseYuan } from '../lib/money'
import { offsetLinks } from '../lib/offsetLink'
import { useActiveAccounts, useStore } from '../lib/store'
import { useRepayOpts } from '../lib/hooks'
import { closeEdits, mergeEdits, prepaidBlocksDelete, prepaidCards, prepaidChoices, prepaidDateProblem, prepaidGuard, prepaidIdOf, unmergeEdits } from '../lib/prepaid'
import { editPathOf, panelRepayOf } from '../lib/repayLink'
import type { Transaction, TxType } from '../types'

const MEM_KEY = 'jz_entry_memory_v1'
const NO_ACCOUNT = '__none__'

/** 分期选项。'1' = 下个月一次还清；custom 时期数从输入框读 */
const INST_OPTS: { id: string; label: string }[] = [
  { id: '1', label: '一次还清' },
  { id: '3', label: '3 期' },
  { id: '6', label: '6 期' },
  { id: '12', label: '12 期' },
  { id: 'custom', label: '自定义' },
]
const INST_MAX = 60

interface Memory {
  type: 'expense' | 'income' | 'transfer'
  accountId: string | null
  parentId: string | null
  childByParent: Record<string, string>
  incomeCatId: string | null
  fromId: string | null
  toId: string | null
}

const DEFAULT_MEM: Memory = { type: 'expense', accountId: null, parentId: null, childByParent: {}, incomeCatId: null, fromId: null, toId: null }

function nextAmount(cur: string, key: string): string {
  if (key === '⌫') return cur.slice(0, -1)
  if (key === '.') return cur.includes('.') ? cur : cur === '' ? '0.' : cur + '.'
  const [int, dec] = cur.split('.')
  if (cur.includes('.')) return (dec ?? '').length + key.length <= 2 ? cur + key : cur
  if (key === '00') return int === '' || int === '0' ? cur : int.length + 2 <= 9 ? cur + key : cur
  if (int === '0') return key
  return int.length + 1 <= 9 ? cur + key : cur
}

type Panel = 'keys' | 'cat' | 'acc' | 'from' | 'to' | 'inst'

/** 下半屏面板里的一格：圆底图标 + 名字（分类用圆底，账户图标自己就是圆的） */
function Tile({ on, icon, label, onClick, bare }: { on: boolean; icon: ReactNode; label: string; onClick: () => void; bare?: boolean }) {
  return (
    <button type="button" onClick={onClick} className="flex flex-col items-center gap-1 py-1.5 min-w-0">
      <span className={`w-12 h-12 rounded-full flex items-center justify-center ${on ? 'ring-2 ring-brand' : ''} ${bare ? '' : on ? 'bg-brand-soft' : 'bg-card border border-line'}`}>{icon}</span>
      <span className={`text-[12px] leading-tight text-center w-full truncate ${on ? 'text-brand-ink font-medium' : ''}`}>{label}</span>
    </button>
  )
}

/** 收据上的一行：点了下半屏换成这一行的面板，再点一下回到键盘 */
function Row({ label, on, icon, value, right, onClick }: { label: string; on: boolean; icon?: ReactNode; value: ReactNode; right?: ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={`w-full flex items-center gap-3 px-3.5 py-3 border-t border-line text-left ${on ? 'bg-brand-soft' : ''}`}>
      <span className="text-sm text-muted w-10 shrink-0">{label}</span>
      {icon ? <span className="shrink-0 inline-flex">{icon}</span> : null}
      <span className="flex-1 min-w-0 truncate">{value}</span>
      {right}
      <span className="text-brand-ink text-xs shrink-0">{on ? '▴' : '›'}</span>
    </button>
  )
}

/** 编辑页「详情」里点到另一笔是同一个路由换 id：按 id 整个重建，表单不带上一笔的残留 */
export function Entry() {
  const [params] = useSearchParams()
  return <EntryForm key={`${params.get('id') ?? ''}|${params.get('copy') ?? ''}`} />
}

function EntryForm() {
  const nav = useNavigate()
  const [params] = useSearchParams()
  const editId = params.get('id')
  /** 「再记一笔」（流水行滑动手势）：照着这条填好，日期换成今天，存的时候是新的一笔 */
  const copyId = params.get('copy')

  const txs = useStore((s) => s.transactions)
  const cats = useStore((s) => s.categories)
  const accounts = useActiveAccounts()
  const { assets, credits } = useMemo(() => splitAccounts(accounts), [accounts])
  const addTx = useStore((s) => s.addTx)
  const editTx = useStore((s) => s.editTx)
  const removeTx = useStore((s) => s.removeTx)
  const txBatch = useStore((s) => s.txBatch)
  const addCategory = useStore((s) => s.addCategory)
  const showToast = useStore((s) => s.showToast)
  const mode = useStore((s) => s.mode)

  const editing = useMemo(() => (editId ? txs.find((t) => t.id === editId) ?? null : null), [txs, editId])
  // 回填的来源：编辑态是那条记录本身，「再记一笔」是被复制的那条
  const source = useMemo(() => editing ?? (copyId ? txs.find((t) => t.id === copyId) ?? null : null), [editing, copyId, txs])
  // 外页面下，藏起来的记录就当不存在：里页面开着它的编辑页切走 60 秒退回外页面、或按返回键回到 /add?id=，都不能看到它
  useEffect(() => {
    if (mode === 'outer' && source?.hidden) nav('/', { replace: true })
  }, [mode, source, nav])
  // 勾了单、挂着差额的白条还款（和它的差额校准）只在白条面板里改（lib/repayLink.ts，用户 2026-12-09 选的「甲」）：
  // 从搜索、首页或别的入口进到这里的，也转过去。「再记一笔」（copy）不转，记出来的是一笔新的普通转账
  const allAccounts = useStore((s) => s.accounts)
  const byRepay = useRepayOpts()
  useEffect(() => {
    if (editing && panelRepayOf(editing, txs, allAccounts)) nav(editPathOf(editing, txs, allAccounts), { replace: true })
  }, [editing, txs, allAccounts, nav])
  // 储值校准不能「再记一笔」：抄出来是一条不挂账户、也不挂储值的校准，云端会拒（审查抓到的）
  useEffect(() => {
    if (!editing && source && source.type === 'adjust' && source.account_id === null) {
      useStore.getState().showToast('储值校准不能再记一笔')
      nav(-1)
    }
  }, [editing, source, nav])
  const memRef = useRef<Memory>(loadLocal(MEM_KEY, DEFAULT_MEM))
  const mem = memRef.current

  const [type, setType] = useState<TxType>(mem.type)
  const [amount, setAmount] = useState('')
  const [neg, setNeg] = useState(false)
  // 分类每笔都从头选（用户 2026-09-06 定的折中：账户记着，分类不记）。
  // 记住上次分类省两下点击，但连着记两笔不同的时很容易忘了改，就把午饭记成了早餐。
  const [parentId, setParentId] = useState<string | null>(null)
  const [childId, setChildId] = useState<string | null>(null)
  const [incomeCatId, setIncomeCatId] = useState<string | null>(null)
  const [accountId, setAccountId] = useState<string | null>(mem.accountId === NO_ACCOUNT ? null : mem.accountId)
  const [accountTouched, setAccountTouched] = useState(mem.accountId === NO_ACCOUNT)
  const [fromId, setFromId] = useState<string | null>(mem.fromId)
  const [toId, setToId] = useState<string | null>(mem.toId)
  const [date, setDate] = useState(today())
  const [note, setNote] = useState('')
  // 「外面不显示」：只在里页面出现，外页面连开关都没有（那边不能有任何提示里外存在的东西）
  const [hidden, setHidden] = useState(false)
  // 0012「抵消」：勾上后分类从另一边选（收入挂支出分类、支出挂收入分类），见 compute.netFlow
  const [offset, setOffset] = useState(false)
  // 抵消抵的是哪一笔（2026-12-01，存在 settles 里，见 compute.offsetLinkOf）。null = 没指定，算在这笔自己那天
  const [linkId, setLinkId] = useState<string | null>(null)
  const [pickOpen, setPickOpen] = useState(false)
  // 储值（0018，lib/prepaid.ts）：这一笔本身是储值（到账金额可以比实付多，送的那部分），或者这一笔是从某笔储值里扣的
  const [ppOn, setPpOn] = useState(false)
  const [faceText, setFaceText] = useState('')
  const [ppUseOn, setPpUseOn] = useState(false)
  const [ppUseId, setPpUseId] = useState<string | null>(null)
  const [ppPickOpen, setPpPickOpen] = useState(false)
  // 右下角「⋯」：「抵消」「外面隐藏」两个开关收在这里（用户 2026-12-01 看原型定的）
  const [menuOpen, setMenuOpen] = useState(false)
  // 白条分期：只在「支出 + 账户是白条」时出现并生效
  const [inst, setInst] = useState('1')
  const [customInst, setCustomInst] = useState('')
  // 记一笔页「甲 · 收据」（用户 2026-12-04 看可点原型选的）：上面一张收据，下半屏默认是键盘，
  // 点收据上哪一行，键盘就换成那一行的面板，选完自动回到键盘
  const [panel, setPanel] = useState<Panel>('keys')
  // 按「保存」时分类还没选全：先打开分类面板，选好了接着存（不用再按一次保存）
  const [saveAfterPick, setSaveAfterPick] = useState(false)
  const [dateOpen, setDateOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)
  const loadedEdit = useRef<string | null>(null)
  // 编辑态要等回填完成，默认值兜底才允许动账户。新增时（editId 为空）直接放行。
  // 必须是 state 不能是 ref：ref 在回填那一帧就被同步改掉，同一帧的兜底 effect
  // 立刻读到新值，门等于没设。
  const [backfilled, setBackfilled] = useState(!editId && !copyId)
  // 用户有没有手动改过日期。没改过的，切回前台时要跟着滚到新的今天。
  const [dateTouched, setDateTouched] = useState(false)

  // 编辑态 / 再记一笔：把记录回填到表单（只做一次）。再记一笔的日期是今天、不带「外面隐藏」记号
  useEffect(() => {
    if (!source || loadedEdit.current === source.id) return
    loadedEdit.current = source.id
    const copying = !editing
    setType(source.type)
    // 储值校准：金额框填的是「校准成多少」（prepaid_face），不是差额
    const calTo = source.type === 'adjust' && source.account_id === null && source.prepaid_face != null ? source.prepaid_face : null
    setAmount(fmtYuan(Math.abs(calTo ?? source.amount)).replace(/,/g, '').replace(/\.00$/, ''))
    setNeg(calTo === null && source.amount < 0)
    setDate(copying ? today() : source.date)
    setNote(source.note ?? '')
    setHidden(!copying && Boolean(source.hidden))
    setOffset(source.is_offset === true)
    // 再记一笔不带「抵哪一笔」（和不带「外面隐藏」、不带白条结清一样）：抄一笔退款多半是另一笔的退款
    setLinkId(!copying && source.is_offset === true ? offsetLinkOf(source) : null)
    if (source.prepaid_face != null && source.type !== 'adjust') {
      setPpOn(true)
      setFaceText(source.prepaid_face !== source.amount ? fmtYuan(source.prepaid_face).replace(/,/g, '').replace(/\.00$/, '') : '')
    }
    const rid = prepaidIdOf(source, new Map(txs.map((t) => [t.id, t])))
    if (rid && source.type !== 'adjust') {
      setPpUseOn(true)
      setPpUseId(rid)
    }
    if (source.installments) {
      const n = String(source.installments)
      if (INST_OPTS.some((o) => o.id === n)) setInst(n)
      else {
        setInst('custom')
        setCustomInst(n)
      }
    }
    if (source.type === 'transfer') {
      setFromId(source.account_id)
      setToId(source.to_account_id)
    } else {
      setAccountId(source.account_id)
      setAccountTouched(true)
    }
    if (source.category_id) {
      const c = cats.find((x) => x.id === source.category_id)
      if (c?.kind === 'income') setIncomeCatId(c.id)
      else if (c) {
        setParentId(c.parent_id ?? c.id)
        setChildId(c.parent_id ? c.id : null)
      }
    }
    setBackfilled(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, editing, cats])

  const parents = useMemo(() => rootOrderByUse(txs, cats), [txs, cats])
  const children = useMemo(() => (parentId ? childOrderByUse(txs, cats, parentId) : []), [txs, cats, parentId])
  const incomeCats = useMemo(() => cats.filter((c) => c.kind === 'income' && !c.parent_id && !c.is_archived).sort((a, b) => a.sort - b.sort), [cats])

  // 默认值兜底：账户 / 大类 / 二级 没有记忆时取第一个。
  //
  // 编辑态必须等回填完成再跑。这两个 effect 在同一次提交里先后执行，回填先
  // setAccountId(这笔真正的账户)，但兜底读到的是本次渲染的旧闭包值（accountId 仍为 null），
  // 于是又排一次 setAccountId(accounts[0].id) 并且排在后面赢——在一台没存过账的新设备上
  // （新手机、新电脑，或同一部 iPhone 的 Safari 与主屏 App 之间，两者存储是隔离的），
  // 打开一笔微信的支出会显示成中国银行，哪怕只改个备注点更新，这笔钱就被挪走了。
  useEffect(() => {
    if (!backfilled) return
    if (!accountId && !accountTouched && assets.length) setAccountId(assets[0].id)
    if (!fromId && assets.length) setFromId(assets[0].id)
    if (!toId && assets.length > 1) setToId(assets[1].id)
  }, [backfilled, assets, accountId, accountTouched, fromId, toId])

  // 挂起过夜后回到前台，把没被手动改过的日期滚到新的今天。
  //
  // 保存后页面不跳走，所以「记一笔」几乎总是退出 App 时停留的那一页；iOS 主屏 App 是
  // 挂起不是关闭，第二天点图标回来 date 还是昨天，当天第一笔就记进了昨天。
  // 编辑态绝不能动：那里的日期是记录本身的日期，不是「今天」——切出去看眼微信再回来
  // 就把上周那条记录改成今天，比原来的问题严重得多。
  useEffect(() => {
    if (editId) return
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || dateTouched) return
      const t = today()
      setDate((d) => (d === t ? d : t))
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [editId, dateTouched])
  // 分类兜底：判断全在 compute.ts 的 pickCategoryId 里（纯函数，有单测覆盖）。
  // 以前这三处各写各的：大类和收入只判断「值为空」，二级才判断「值还在不在列表里」，
  // 于是归档掉一个大类之后，按钮一个都不高亮、下面还挂着它的二级、点保存照样存得进去。
  //
  // editing 传的是「有没有 ?id=」而不是 editing 这条记录本身：一进编辑态就立刻封死，
  // 不等记录找出来，也就不存在「回填前先被兜底改一次」的窗口（账户那条 backfilled
  // 门挡的正是这种时序）。编辑一条用了已归档分类的旧账，分类必须原样留着。
  const isEdit = Boolean(editId)
  useEffect(() => {
    // 大类默认选第一个（最近 30 天用得最多的那个，rootOrderByUse）：不记上次选的，
    // 但也别每次都空着让人多点一次。二级仍然要自己点，因为那才是真正要想的那一下。
    const next = pickCategoryId({ options: parents, current: parentId, editing: isEdit, fallbackFirst: true })
    if (next !== parentId) setParentId(next)
  }, [parents, parentId, isEdit])
  useEffect(() => {
    const next = pickCategoryId({ options: incomeCats, current: incomeCatId, editing: isEdit })
    if (next !== incomeCatId) setIncomeCatId(next)
  }, [incomeCats, incomeCatId, isEdit])
  useEffect(() => {
    const next = pickCategoryId({ options: children, current: childId, editing: isEdit })
    if (next !== childId) setChildId(next)
  }, [parentId, children, childId, isEdit])

  function pickParent(id: string) {
    if (id === parentId) return // 再点一次已选中的大类不该把二级重置掉
    setParentId(id)
    setAdding(false)
    setChildId(null) // 二级也要自己点：这一步正是「别把午饭记成早餐」的关键
  }

  async function submitNewCategory() {
    const name = newName.trim()
    if (!name) {
      setAdding(false)
      return
    }
    const created = catSide === 'income' ? await addCategory('income', null, name) : parentId ? await addCategory('expense', parentId, name) : null
    if (created) {
      if (catSide === 'income') setIncomeCatId(created.id)
      else setChildId(created.id)
    }
    setNewName('')
    setAdding(false)
  }

  // 负号只有校准才有：编辑一条负校准改成支出时，负号没处去掉，会一直报「请输入金额」
  // 分类选哪一边：普通收支看类型，勾了抵消看另一边。转账、校准是 null
  const catSide = categoryKindOf({ type, is_offset: offset })
  const cents = (parseYuan(amount) ?? 0) * (type === 'adjust' && neg ? -1 : 1)
  // 扣储值不挂账户：记住的账户是白条时也不出分期
  const onCredit = type === 'expense' && !ppUseOn && accountId !== null && credits.some((c) => c.id === accountId)
  const instN = inst === 'custom' ? Number(customInst) : Number(inst)
  const instOk = Number.isInteger(instN) && instN >= 1 && instN <= INST_MAX
  // 分期提示：每期多少、哪几个月。用一笔临时记录算，和保存后账户页看到的完全一致
  // 到期日按这个白条自己的还款日算（京东 17、花呗和美团 1），所以预览要先找到账户。
  // 开了「还款后顺延」的账户（京东）还要看这个周期有没有还过款——漏传的话预览说 9/17、
  // 存完账户页说 10/17，两个数对不上
  const creditAcc = accountId ? (credits.find((c) => c.id === accountId) ?? null) : null
  // 白条不参与里外：涉及白条账户的记录（白条消费、还款转账）不给「外面隐藏」开关，藏了面板会对不上
  // 按当前类型看字段：转账只看两头，其余只看 accountId。三个字段一起看的话，上一笔记在白条上的记忆（mem.accountId）
  // 会让一笔藏起来的银行转账被当成「涉及白条」，按钮不显示、一保存 hidden 就被清成 null，这笔悄悄回到外页面
  const involvesCredit = type === 'transfer' ? credits.some((c) => c.id === fromId || c.id === toId) : credits.some((c) => c.id === accountId)
  // 白条订单「算本期 / 算下期」（0015）：只有改的是同一个账户、同一天下的同一类支出才原样留着——
  // 改了日期或账户，「本期还过款之后才下的单」这个判断就变了，用户定的不再算数，清掉让它重新提醒
  const dueShift = editing && editing.type === 'expense' && type === 'expense' && editing.date === date && editing.account_id === accountId ? (editing.due_shift ?? null) : null
  const defer = creditAcc ? deferOf({ date, due_shift: dueShift }, creditAcc, txs, undefined) : false
  const plan = onCredit && cents > 0 && instOk ? installmentPlan({ date, amount: cents, installments: instN }, creditAcc?.repay_day ?? null, defer) : null

  // ---- 抵消抵哪一笔 ----
  // 候选和「已退」都只看当前模式那本账：外页面下藏起来的那笔不能出现，藏起来的退款也不能算进「已退」
  const vtxs = useMemo(() => outerList(txs, accounts, mode), [txs, accounts, mode])
  const catMap = useMemo(() => new Map(cats.map((c) => [c.id, c])), [cats])
  const accMap = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts])
  const linkSide: 'expense' | 'income' | null = offset && catSide ? catSide : null
  const linked = useMemo(
    () => (linkSide && linkId ? vtxs.find((t) => t.id === linkId && t.type === linkSide && t.is_offset !== true) ?? null : null),
    [linkSide, linkId, vtxs],
  )
  // 那一笔还剩多少能抵：减掉别的抵消已经抵掉的（编辑的正是其中一笔时，不算它自己）
  const linkLeft = useMemo(() => {
    if (!linked) return 0
    const taken = offsetLinks(vtxs).takenOf.get(linked.id) ?? 0
    const self = editing && editing.is_offset && offsetLinkOf(editing) === linked.id ? editing.amount : 0
    return linked.amount - (taken - self)
  }, [linked, vtxs, editing])
  // 「同一类」：选了二级就是它；只选了一级就是一级和它下面的二级；收入就是那一个
  // 已经选好了那一笔：分类那块收起来了，再点开时按那一笔的分类算「同一类」，不按藏在底下的旧选择
  const sameCat = linked?.category_id ?? (linkSide === 'income' ? incomeCatId : (childId ?? parentId))
  const sameIds = useMemo(() => {
    const c = sameCat ? catMap.get(sameCat) : undefined
    if (!c) return null
    if (c.kind === 'expense' && !c.parent_id) return new Set([c.id, ...cats.filter((x) => x.parent_id === c.id).map((x) => x.id)])
    return new Set([c.id])
  }, [sameCat, catMap, cats])
  const sameLabel = catMap.get(sameCat ?? '')?.name ?? ''
  const linkName = (t: Transaction) => {
    const c = t.category_id ? catMap.get(t.category_id) : undefined
    return t.note || c?.name || '未分类'
  }
  const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`
  // 金额左边那一行：现在选的是什么（抵消选好了就写抵的是哪一笔）
  const summary =
    type === 'transfer'
      ? [accMap.get(fromId ?? '')?.name, accMap.get(toId ?? '')?.name].filter(Boolean).join(' → ')
      : linked
        ? `抵 ${md(linked.date)} ${linkName(linked)}`
        : catSide === 'expense'
          ? [catMap.get(parentId ?? '')?.name, catMap.get(childId ?? '')?.name].filter(Boolean).join(' · ')
          : catSide === 'income'
            ? (catMap.get(incomeCatId ?? '')?.name ?? '')
            : ''
  const canOffset = type === 'expense' || type === 'income'
  // 储值校准不给（审查抓到的：编辑页漏了，滑动那条路拦着）
  const canHide = mode === 'inner' && !involvesCredit && !(editing && editing.type === 'adjust' && editing.account_id === null && editing.settles?.length)

  // ---- 储值（0018，lib/prepaid.ts）----
  // 储值、扣储值、抵消、外面隐藏四样互斥（用户 2026-12-10：「这种最好不要隐藏和抵扣同时可以打开」）；白条不能做储值
  const ppSide: 'expense' | 'income' | null = type === 'expense' || type === 'income' ? type : null
  const canPrepaid = ppSide !== null && !involvesCredit
  const ppCards = useMemo(() => prepaidCards(vtxs), [vtxs])
  /** 正在改的这笔本身是储值：它已经被扣过几次 */
  const ownCard = editing ? ppCards.get(editing.id) : undefined
  const ownPart = ownCard?.parts.find((p) => p.r.id === editing?.id)
  /** 这笔储值已经用掉的（真扣的 + 校准净减的，到账金额口径；校准多了可以是负的） */
  const ownUsed = ownPart ? ownPart.real + ownPart.cal : 0
  /** 扣过或校准过（扣它的那几笔、校准会没了来源） */
  const ownTouched = Boolean(editing && ownPart && prepaidBlocksDelete(vtxs, editing.id))
  const ppChoice = useMemo(() => (ppSide ? prepaidChoices(ppCards, ppSide, { selfId: editing?.id, keep: ppUseId }) : { open: [], closed: [] }), [ppCards, ppSide, editing, ppUseId])
  const ppCard = ppUseOn && ppUseId && ppSide ? ppCards.get(ppUseId) : undefined
  const ppUsable = ppCard && ppCard.r.type === ppSide ? ppCard : undefined
  const ppSelfUse = Boolean(editing && ppUsable?.uses.some((u) => u.tx.id === editing.id && !u.cal))
  const faceCents = faceText.trim() === '' ? null : parseYuan(faceText)
  /**
   * 这一笔扣储值存下去之后：计多少、超出余额多少、那组还剩多少。拿真算法把整本账跑一遍
   * （补记以前的日子、合并的两笔充值日期不同、前面有校准，只看「现在的余额」都会算错——2026-12-10 审查抓到的）
   */
  const ppSim = useMemo(() => {
    if (!ppUsable || cents <= 0) return null
    const id = editing?.id ?? '\u0000new'
    const draft: Transaction = { id, date, type: ppUsable.r.type, amount: cents, account_id: null, to_account_id: null, category_id: ppUsable.r.category_id, note: null, installments: null, settles: [ppUsable.r.id], hidden: null, is_offset: null, created_at: editing?.created_at ?? nowIso() }
    const c = prepaidCards([...vtxs.filter((t) => t.id !== id), draft]).get(ppUsable.r.id)
    const u = c?.uses.find((x) => x.tx.id === id)
    return u && c ? { counted: u.counted, over: u.over, left: c.left } : null
  }, [ppUsable, cents, date, editing, vtxs])
  const ppName = (r: Transaction) => linkName(r)
  // 储值余额的校准（不挂账户、挂在储值上）：账户、类型都不能改——选了账户就成了那个账户的校准，和储值脱钩（用户 2026-12-10 同意锁住）
  const ppCalOf = editing && editing.type === 'adjust' && editing.account_id === null ? prepaidIdOf(editing, new Map(txs.map((t) => [t.id, t]))) : null
  const ppCalCard = ppCalOf ? ppCards.get(ppCalOf) : undefined
  /** 改储值校准时：不算这一条，那组的余额是多少（存「记的时候差了多少」用，算法不看它） */
  /** 改储值校准：校准成的数没变就原样留着 amount；变了按真算法算那一刻差多少（只给旧版本、修改记录看） */
  const ppCalDiff = (to: number): number => {
    if (!editing || !ppCalOf) return 0
    if (to === editing.prepaid_face) return editing.amount
    const draft = { ...editing, date, prepaid_face: to }
    const u = prepaidCards([...vtxs.filter((t) => t.id !== editing.id), draft]).get(ppCalOf)?.uses.find((x) => x.tx.id === editing.id)
    return u ? 0 - u.delta : editing.amount
  }
  function offOthers() {
    setOffset(false)
    setLinkId(null)
    setHidden(false)
  }
  function togglePrepaid(on: boolean) {
    if (!on && ownTouched) {
      showToast('这笔储值已经扣过，不能取消。不用了请在扣储值的列表里长按它，选「不再摊销」')
      return
    }
    setPpOn(on)
    if (on) {
      offOthers()
      // 从扣储值换成储值：账户回到记住的那个（复查抓到存成「不指定」的充值）
      if (ppUseOn && accountId === null) setAccountId(mem.accountId === NO_ACCOUNT ? null : mem.accountId)
      setPpUseOn(false)
      setPpUseId(null)
    }
  }
  function togglePpUse(on: boolean) {
    if (on && ppOn && ownTouched) {
      showToast('这笔储值已经扣过，不能取消。不用了请在扣储值的列表里长按它，选「不再摊销」')
      return
    }
    setPpUseOn(on)
    setPpUseId(null)
    setPpPickOpen(on)
    // 关掉扣储值：账户回到记住的那个，别默认「不指定」（不然存成一笔没账户的原价支出）
    if (!on && accountId === null) setAccountId(mem.accountId === NO_ACCOUNT ? null : mem.accountId)
    if (on) {
      offOthers()
      setPpOn(false)
      setPanel('keys')
    }
  }
  function toggleOffset(on: boolean) {
    // 开抵消会关掉储值：扣过的储值不能关，先说清楚（不然到保存才报）
    if (on && ppOn && ownTouched) {
      showToast('这笔储值已经扣过，不能取消。不用了请在扣储值的列表里长按它，选「不再摊销」')
      return
    }
    setOffset(on)
    setLinkId(null)
    setAdding(false)
    if (on && (ppOn || ppUseOn)) {
      showToast(ppOn ? '已关闭摊销' : '已关闭扣储值')
      setPpOn(false)
      setPpUseOn(false)
      setPpUseId(null)
      if (ppUseOn && accountId === null) setAccountId(mem.accountId === NO_ACCOUNT ? null : mem.accountId)
    }
  }

  function catProblem(): string | null {
    if (catSide === 'expense' && !parentId) return '请选择用途'
    if (catSide === 'expense' && children.length > 0 && !childId) return '请选择二级分类'
    if (catSide === 'income' && !incomeCatId) return '请选择收入分类'
    return null
  }
  // 编辑一笔指定了抵哪一笔的抵消、那一笔这本账里看不见（外页面下藏着）：底下的分类选得不完整（比如那一笔的一级后来加了二级）
  // 就照原样存，不拦着——只改个备注不该被逼着重选分类
  const keepCat = !linked && linkSide !== null && linkId !== null && editing?.is_offset === true && offsetLinkOf(editing) === linkId

  /** 按页面上现在填的，这一笔存下去是什么样（保存和储值总闸共用） */
  function buildTx(): Transaction {
    // 原来是扣储值（储值校准不算，那种 settles 原样留着）
    const wasPpUse = editing !== null && editing.type !== 'adjust' && prepaidIdOf(editing, new Map(txs.map((t) => [t.id, t]))) !== null
    return {
      id: editing?.id ?? newId(),
      date,
      type,
      // 储值校准：金额框是「校准成多少」，存进 prepaid_face；amount 记那时差多少（旧版本、修改记录看它）
      amount: ppCalOf ? ppCalDiff(cents) : type === 'adjust' ? cents : Math.abs(cents),
      // 扣储值不挂账户：钱在充值那天已经从账户里出去了
      account_id: type === 'transfer' ? (fromId as string) : (ppUseOn && ppSide) || ppCalOf ? null : accountId,
      to_account_id: type === 'transfer' ? toId : null,
      // 指定了抵哪一笔：分类跟着那一笔（统计里也按它的分类算，见 compute.netBook）
      category_id: linked ? (linked.category_id ?? (catSide === 'expense' ? childId ?? parentId : incomeCatId)) : keepCat && catProblem() ? editing!.category_id : catSide === 'expense' ? childId ?? parentId : catSide === 'income' ? incomeCatId : null,
      note: note.trim() || null,
      // 白条「已经付过了」那种校准用这一列记第几期（compute.markOf），改它的金额、备注时原样留着
      installments: onCredit ? instN : type === 'adjust' && editing?.type === 'adjust' && editing.account_id === accountId ? (editing.installments ?? null) : null,
      // 结清关系在账户页那个面板里改，这一页不显示它。这里必须原样带回去——
      // 写 null 的话，从流水点开一笔还款只改了个金额，勾过的结清就被悄悄抹掉了
      // 抵消的话这一列存「抵的是哪一笔」（compute.offsetLinkOf）；原来是抵消、现在不是了，就清掉。
      // 存 linkId 不存 linked：那一笔在这本账里看不见时（外页面下它藏起来了、或者被删了）linked 是空的，
      // 只改了个备注就把指定关系抹掉不行。用户点 ✕、关抵消、换类型都会把 linkId 清成 null
      // 扣储值存扣的是哪一笔（lib/prepaid.prepaidIdOf）；原来是扣储值、现在关掉了就清掉
      // （抵消和扣储值互斥，开关里保证，见 toggleOffset / togglePpUse）
      settles: offset && catSide ? (linkId ? [linkId] : null) : ppUseOn && ppSide && ppUseId ? [ppUseId] : editing?.is_offset || wasPpUse || (editing?.prepaid_face != null && editing.type !== 'adjust' && !(ppOn && ppSide)) ? null : (editing?.settles ?? null),
      // canHide 而不是 !involvesCredit：里页面开了「外面隐藏」、切走 60 秒退回外页面再存，不能存成藏起来的
      // 储值、扣储值和这两样互斥（开关里保证）
      hidden: hidden && canHide ? true : null, is_offset: offset && catSide !== null ? true : null,
      // 储值：到账金额（没填 = 和实付一样）；「不再摊销」在扣储值的列表里长按改，这里原样带回去
      prepaid_face: ppCalOf ? cents : ppOn && ppSide ? (faceCents ?? cents) : null,
      prepaid_closed: ppOn && ppSide ? (editing?.prepaid_closed ?? null) : null,
      // 不带回去的话 api 写 null，用户在白条面板定的「算本期 / 算下期」就被抹了
      due_shift: dueShift,
      // 还款勾了哪几期分期（0016）同样在白条面板里改，这一页原样带回去，不然从流水改个金额就把勾选抹了
      settle_parts: editing?.settle_parts ?? null,
      created_at: editing?.created_at ?? nowIso(),
    }
  }

  function validate(): string | null {
    if (type !== 'adjust' && cents <= 0) return '请输入金额'
    if (!linked && !keepCat) {
      const p = catProblem()
      if (p) return p
    }
    if (type === 'transfer' && (!fromId || !toId)) return '请选择账户'
    if (type === 'transfer' && fromId === toId) return '转出和转入账户不能相同'
    if (onCredit && !instOk) return `分期期数应为1–${INST_MAX}的整数`
    if (onCredit && instOk && instN > cents) return '每期金额不能少于¥0.01'
    if (editing && ownTouched && (!ppOn || type !== editing.type)) return '这笔储值已经扣过，不能取消摊销或改类型'
    if (ppOn && ppSide) {
      if (involvesCredit) return '白条不能做摊销'
      if (faceText.trim() !== '' && (faceCents === null || faceCents <= 0)) return '请输入正确的到账金额'
      const face = faceCents ?? cents
      if (face < cents) return '到账不能比实付少'
      const p = editing ? prepaidDateProblem(vtxs, editing, date) : null
      if (p) return p
    }
    if (ppUseOn && ppSide) {
      if (!ppUsable) return '请选择扣哪一笔储值'
      if (date < ppUsable.r.date) return `扣储值的日子不能早于储值那天（${md(ppUsable.r.date)}）`
      if (ppSim && ppSim.over > 0) return `余额不够，还差¥${fmtYuan(ppSim.over)}`
    }
    if (ppCalOf && cents < 0) return '储值余额不能是负的'
    // 总闸：整本账跑一遍（改日期、改金额、改到账、改类型会不会让别的扣费超出余额）
    const g = prepaidGuard(txs, [...txs.filter((t) => t.id !== editing?.id), buildTx()])
    if (g) return g
    return null
  }

  async function save() {
    // 编辑期间这条被另一台设备删了：editing 会变 null，再保存就会生成新 id
    // 插入一条重复记录。必须挡住并告知，不能静默改变语义。
    if (editId && !editing) {
      showToast('此记录已被删除')
      nav(-1)
      return
    }
    // 分类没选全：不弹字，直接把分类面板打开，选好了接着存（见下面 saveAfterPick 那个 effect）
    if (cents > 0 && !linked && !keepCat && catProblem()) {
      setPanel('cat')
      setSaveAfterPick(true)
      return
    }
    const err = validate()
    if (err) {
      showToast(err)
      return
    }
    setBusy(true)
    const tx = buildTx()
    const ok = editing ? await editTx(tx) : await addTx(tx)
    setBusy(false)
    if (!ok) return

    if (type !== 'adjust') {
      const m: Memory = {
        type,
        // 扣储值不挂账户：别把「不指定」记成下一笔的默认（审查抓到的）
        accountId: ppUseOn && ppSide ? memRef.current.accountId : (accountId ?? NO_ACCOUNT),
        parentId: null,
        // 分类不再进记忆（折中方案），字段留着是为了旧数据能读进来不报错
        childByParent: {},
        incomeCatId: null,
        fromId,
        toId,
      }
      memRef.current = m
      saveLocal(MEM_KEY, m)
    }

    if (editing) {
      showToast('已更新')
      nav(-1)
      return
    }
    const catName =
      (offset && catSide && !linked ? '抵消 · ' : '') +
      (linked
        ? `抵 ${md(linked.date)} ${linkName(linked)}`
        : catSide === 'expense'
        ? [parents.find((p) => p.id === parentId)?.name, children.find((c) => c.id === childId)?.name].filter(Boolean).join('/')
        : catSide === 'income'
          ? incomeCats.find((c) => c.id === incomeCatId)?.name ?? ''
          : '转账')
    const accName = ppUseOn && ppUsable ? `扣${ppName(ppUsable.r)}储值` : (accounts.find((a) => a.id === (type === 'transfer' ? fromId : accountId))?.name ?? '未指定账户')
    showToast(`已记 ¥${fmtYuan(Math.abs(cents))} · ${catName} · ${accName}`, async () => {
      const removed = await removeTx(tx.id)
      if (removed) showToast(`已撤销 ¥${fmtYuan(Math.abs(cents))} · ${catName}`)
    })
    setAmount('')
    setNote('')
    setHidden(false) // 藏了一笔收入之后，下一笔不该默认也藏
    setDate(today())
    setDateTouched(false) // 不复位的话，记过一笔昨天的账之后这页就永久停止跟随日期了
    setInst('1') // 期数也复位：上一笔分 12 期，下一笔 30 元外卖不该跟着摊成 12 个月
    setCustomInst('')
    setLinkId(null)
    setPpOn(false)
    setFaceText('')
    setPpUseOn(false)
    setPpUseId(null)
    setPanel('keys')
  }

  // 面板选完回到键盘时，如果是按「保存」打开的，就接着存；分类还是没选全（点了「完成」）就算了
  useEffect(() => {
    if (!saveAfterPick || panel !== 'keys') return
    setSaveAfterPick(false)
    if (!catProblem()) void save()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveAfterPick, panel])

  async function del() {
    if (!editing) return
    const blocked = prepaidBlocksDelete(txs, editing.id)
    if (blocked) {
      showToast(blocked)
      return
    }
    if (!window.confirm('删除此记录？')) return
    const ok = await removeTx(editing.id)
    if (ok) {
      showToast('已删除')
      nav(-1)
    }
  }

  const fromAcc = fromId ? accMap.get(fromId) : undefined
  const toAcc = toId ? accMap.get(toId) : undefined
  // 图标和流水行同一个规则（TxRow）：自己挑的 → 按名称自动匹配 → 一级的图标。只用 c.icon 的话，没手动挑过的二级显示成一个字
  const iconOf = (c: { icon: string | null; name: string; parent_id: string | null }): string | null =>
    c.icon ?? guessIcon(c.name) ?? (c.parent_id ? (catMap.get(c.parent_id)?.icon ?? null) : null)
  const catPick = catSide === 'expense' ? (catMap.get(childId ?? '') ?? catMap.get(parentId ?? '')) : catSide === 'income' ? catMap.get(incomeCatId ?? '') : undefined
  const catIcon = catPick ? iconOf(catPick) : undefined
  const planText = plan
    ? `每期¥${fmtYuan(plan[0].amount)}` +
      (plan.length > 1 && plan[plan.length - 1].amount !== plan[0].amount ? `，最后一期¥${fmtYuan(plan[plan.length - 1].amount)}` : '') +
      ' · ' +
      (plan.length <= 3
        ? plan.map((x) => `${Number(x.date.slice(5, 7))}/${Number(x.date.slice(8))}`).join('、') + '到期'
        : `${Number(plan[0].date.slice(5, 7))}/${Number(plan[0].date.slice(8))}起，到${plan[plan.length - 1].ym.slice(0, 4)}年${Number(plan[plan.length - 1].ym.slice(5, 7))}月`)
    : ''
  const panelTitle =
    panel === 'cat'
      ? offset
        ? catSide === 'expense'
          ? '从哪类支出里扣'
          : '从哪类收入里扣'
        : saveAfterPick
          ? catSide === 'expense' && parentId
            ? '请选择二级分类'
            : '请选择分类'
          : '分类'
      : panel === 'acc'
        ? '账户'
        : panel === 'from'
          ? '转出'
          : panel === 'to'
            ? '转入'
            : '分期'
  function togglePanel(p: Panel) {
    setMenuOpen(false)
    setPanel(panel === p ? 'keys' : p)
  }
  function pickAccount(id: string | null) {
    if (panel === 'acc') {
      setAccountTouched(true)
      setAccountId(id)
    } else if (panel === 'from') {
      setFromId(id)
    } else setToId(id)
    setPanel('keys')
  }

  const typeOptions: { id: TxType; label: string }[] = ppCalOf ? [{ id: 'adjust', label: '校准' }] : [
    { id: 'expense', label: '支出' },
    { id: 'income', label: '收入' },
    { id: 'transfer', label: '转账' },
    ...(editing?.type === 'adjust' ? [{ id: 'adjust' as TxType, label: '校准' }] : []),
  ]
  const amountColor = type === 'expense' ? 'text-expense' : type === 'income' ? 'text-income' : type === 'transfer' ? 'text-transfer' : 'text-adjust'

  return (
    <div className="flex-1 min-h-0 flex flex-col safe-top">
      <div className="flex items-center justify-between px-2 h-12">
        <button type="button" className="px-3 py-2 text-brand-ink" onClick={() => nav(-1)}>
          {editing ? '返回' : '取消'}
        </button>
        <span className="font-semibold">{editing ? '编辑' : '记一笔'}</span>
        {editing ? (
          <button type="button" className="px-3 py-2 text-expense" onClick={del}>
            删除
          </button>
        ) : (
          <span className="w-14" />
        )}
      </div>

      <div className="app-main px-4">
        <div className="flex justify-center mb-3">
          <div className="inline-flex rounded-full bg-card border border-line p-0.5">
            {typeOptions.map((o) => (
              <button
                key={o.id}
                type="button"
                className={`px-4 py-1.5 rounded-full text-sm ${type === o.id ? 'bg-ink text-white' : 'text-muted'}`}
                onClick={() => {
                  setType(o.id)
                  // 换了类型，「抵消」的意思跟着反过来，别带过去
                  if (o.id !== type) {
                    setOffset(false)
                    setLinkId(null)
                  }
                  setAdding(false)
                  setPanel('keys')
                }}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>

        {/* 收据：金额、分类、账户、分期、备注一张卡。点哪一行，下半屏换成那一行的面板 */}
        <div className="rounded-2xl bg-card border border-line">
          <div className="flex items-end gap-2 px-3.5 pt-3 pb-2.5" onClick={() => setPanel('keys')}>
            <button
              type="button"
              className={`chip shrink-0 mb-1 ${date !== today() ? 'on' : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                setDateOpen(true)
              }}
            >
              {fmtDateRel(date)}
            </button>
            <span className="flex-1" />
            {type === 'adjust' && !ppCalOf ? (
              <button
                type="button"
                className="chip mb-1"
                onClick={(e) => {
                  e.stopPropagation()
                  setNeg(!neg)
                }}
              >
                {neg ? '−' : '+'}
              </button>
            ) : null}
            {/* 没输入时整个数字是灰的（占位），一输入就变成这一类型的颜色 */}
            <span className={`num text-4xl font-semibold ${amount === '' ? 'text-muted' : amountColor}`}>
              <span className="text-2xl mr-1">¥</span>
              {type === 'adjust' && neg ? '-' : ''}
              {amount || '0.00'}
            </span>
          </div>

          {type === 'transfer' ? (
            <>
              <Row label="转出" on={panel === 'from'} icon={fromAcc ? <AccountIcon name={fromAcc.name} size={22} /> : null} value={fromAcc?.name ?? <span className="text-muted">请选择</span>} onClick={() => togglePanel('from')} />
              <Row label="转入" on={panel === 'to'} icon={toAcc ? <AccountIcon name={toAcc.name} size={22} /> : null} value={toAcc?.name ?? <span className="text-muted">请选择</span>} onClick={() => togglePanel('to')} />
            </>
          ) : (
            <>
              {/* 开了「抵消」：多一行「抵哪一笔」，选好了分类那行收起来（分类跟着那一笔） */}
              {linkSide ? (
                <Row
                  label="抵"
                  on={false}
                  value={linked ? `${linkName(linked)} · ${md(linked.date)}` : <span className="text-muted">哪一笔{linkSide === 'expense' ? '支出' : '收入'} · 可不选</span>}
                  right={
                    linked ? (
                      <>
                        <span className={`num text-[15px] shrink-0 ${linked.type === 'expense' ? 'text-expense' : 'text-income'}`}>
                          {linked.type === 'expense' ? '-' : '+'}
                          {fmtYuan(linked.amount)}
                        </span>
                        <span
                          role="button"
                          className="text-muted text-lg px-1 shrink-0"
                          aria-label="不抵这一笔"
                          onClick={(e) => {
                            e.stopPropagation()
                            setLinkId(null)
                          }}
                        >
                          ✕
                        </span>
                      </>
                    ) : null
                  }
                  onClick={() => {
                    setPanel('keys')
                    setPickOpen(true)
                  }}
                />
              ) : null}
              {catSide && !linked ? (
                <Row
                  label={offset ? '扣自' : '分类'}
                  on={panel === 'cat'}
                  icon={catIcon ? <CatIcon icon={catIcon} size={22} /> : null}
                  value={catSide === 'expense' && parentId && children.length > 0 && !childId ? <>{catMap.get(parentId)?.name} · <span className="text-muted">请选择</span></> : summary || <span className="text-muted">请选择</span>}
                  onClick={() => togglePanel('cat')}
                />
              ) : null}
              {/* 扣储值：「扣自」代替账户那行（钱在充值那天已经从账户出去了） */}
              {ppCalOf ? (
                <div className="w-full flex items-center gap-3 px-3.5 py-3 border-t border-line">
                  <span className="text-sm text-muted w-10 shrink-0">储值</span>
                  <span className="flex-1 min-w-0 truncate">{ppCalCard ? `${ppName(ppCalCard.r)}储值` : '储值'}</span>
                </div>
              ) : ppUseOn && ppSide ? (
                <Row
                  label="扣自"
                  on={false}
                  value={ppUsable ? `${ppName(ppUsable.r)} · ${md(ppUsable.r.date)}` : <span className="text-muted">哪一笔储值</span>}
                  // 改的正是扣这一笔的那笔时不写余额（余额里已经扣过它了，写出来像是还没扣），扣后余多少看底下那行
                  right={ppUsable && !ppSelfUse ? <span className="num text-[15px] shrink-0 text-muted">余¥{fmtYuan(ppUsable.left)}</span> : null}
                  onClick={() => {
                    setPanel('keys')
                    setPpPickOpen(true)
                  }}
                />
              ) : (
                <Row
                  label="账户"
                  on={panel === 'acc'}
                  icon={accountId && accMap.get(accountId) ? <AccountIcon name={accMap.get(accountId)!.name} size={22} /> : null}
                  value={accountId ? (accMap.get(accountId)?.name ?? '') : '不指定'}
                  onClick={() => togglePanel('acc')}
                />
              )}
              {ppOn && ppSide ? (
                <label className="w-full flex items-center gap-3 px-3.5 py-2 border-t border-line">
                  <span className="text-sm text-muted w-10 shrink-0">到账</span>
                  <input
                    inputMode="decimal"
                    className="flex-1 min-w-0 bg-transparent py-1.5 outline-none num"
                    placeholder={`和${ppSide === 'income' ? '收到' : '实付'}一样${cents > 0 ? ` · ${fmtYuan(cents)}` : ''}`}
                    value={faceText}
                    onChange={(e) => setFaceText(e.target.value.replace(/[^\d.]/g, ''))}
                    onFocus={() => setPanel('keys')}
                  />
                </label>
              ) : null}
              {onCredit ? (
                <Row
                  label="分期"
                  on={panel === 'inst'}
                  value={
                    <>
                      {inst === 'custom' ? (instOk ? `${instN}期` : '自定义') : INST_OPTS.find((o) => o.id === inst)?.label}
                      {plan && plan.length > 1 ? <span className="text-muted num"> · 每期¥{fmtYuan(plan[0].amount)}</span> : null}
                    </>
                  }
                  onClick={() => togglePanel('inst')}
                />
              ) : null}
            </>
          )}

          <div className="flex items-center gap-2 px-3.5 py-2 border-t border-line">
            <span className="text-sm text-muted w-10 shrink-0">备注</span>
            <input className="flex-1 min-w-0 bg-transparent py-1.5 outline-none" placeholder={ppOn && ppSide ? '店名（选填）' : '选填'} value={note} onChange={(e) => setNote(e.target.value)} onFocus={() => setPanel('keys')} />
            {/* 「抵消」「外面隐藏」收进「⋯」；开着的在这里露一个亮着的胶囊，点它就关（用户 2026-12-01 看原型定的） */}
            {offset && canOffset ? (
              <button type="button" className="chip on shrink-0" onClick={() => toggleOffset(false)}>
                抵消
              </button>
            ) : null}
            {hidden && canHide ? (
              <button type="button" className="chip on shrink-0" onClick={() => setHidden(false)}>
                外面隐藏
              </button>
            ) : null}
            {ppOn && canPrepaid ? (
              <button type="button" className="chip on shrink-0" onClick={() => togglePrepaid(false)}>
                摊销
              </button>
            ) : null}
            {ppUseOn && ppSide ? (
              <button type="button" className="chip on shrink-0" onClick={() => togglePpUse(false)}>
                扣储值
              </button>
            ) : null}
            {canOffset || canHide ? (
              <span className="relative shrink-0">
                <button type="button" className="chip" style={{ padding: '8px 12px' }} aria-label="更多" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>
                  ⋯
                </button>
                {menuOpen ? (
                  <>
                    <div className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
                    <div className="absolute right-0 top-11 z-40 w-60 bg-card rounded-2xl shadow-lg border border-line px-3.5 py-1">
                      {canOffset ? (
                        <div className="flex items-center justify-between gap-3 py-2.5">
                          <span>
                            抵消<span className="text-xs text-muted"> · {type === 'income' ? '退款' : '垫付'}</span>
                          </span>
                          <Switch
                            on={offset}
                            label="抵消"
                            onChange={(v) => {
                              toggleOffset(v)
                              setMenuOpen(false)
                            }}
                          />
                        </div>
                      ) : null}
                      {canPrepaid ? (
                        <div className="flex items-center justify-between gap-3 py-2.5 border-t border-line">
                          <span>摊销</span>
                          <Switch
                            on={ppOn}
                            label="摊销"
                            onChange={(v) => {
                              togglePrepaid(v)
                              setMenuOpen(false)
                            }}
                          />
                        </div>
                      ) : null}
                      {ppSide ? (
                        <div className="flex items-center justify-between gap-3 py-2.5 border-t border-line">
                          <span>扣储值</span>
                          <Switch
                            on={ppUseOn}
                            label="扣储值"
                            onChange={(v) => {
                              togglePpUse(v)
                              setMenuOpen(false)
                            }}
                          />
                        </div>
                      ) : null}
                      {canHide ? (
                        <div className={`flex items-center justify-between gap-3 py-2.5 ${canOffset ? 'border-t border-line' : ''}`}>
                          <span>外面隐藏</span>
                          <Switch
                            on={hidden}
                            label="外面隐藏"
                            onChange={(v) => {
                              if (v && ppOn && ownTouched) {
                                showToast('这笔储值已经扣过，不能取消。不用了请在扣储值的列表里长按它，选「不再摊销」')
                                return
                              }
                              setHidden(v)
                              if (v && (ppOn || ppUseOn)) showToast(ppOn ? '已关闭摊销' : '已关闭扣储值')
                              if (v) {
                                if (ppUseOn && accountId === null) setAccountId(mem.accountId === NO_ACCOUNT ? null : mem.accountId)
                                setPpOn(false)
                                setPpUseOn(false)
                                setPpUseId(null)
                              }
                              setMenuOpen(false)
                            }}
                          />
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>

        {linked && linkLeft < linked.amount ? <div className="text-[12px] text-muted mt-1.5 px-1">此前已{linked.type === 'expense' ? '退' : '扣'}¥{fmtYuan(linked.amount - linkLeft)}</div> : null}
        {linked && cents > linkLeft ? <div className="text-[12px] text-expense mt-1 px-1">超出{linkLeft < linked.amount ? '剩余' : '此笔'}¥{fmtYuan(Math.max(0, linkLeft))}，请核对</div> : null}
        {plan ? <div className="text-[11px] text-muted mt-1.5 px-1 num">{planText}</div> : null}
        {ppOn && ppSide && faceCents !== null && faceCents > cents && cents > 0 ? (
          <div className="text-[12px] text-muted mt-1.5 px-1 num">以后每扣¥1，按¥{fmtYuan(Math.round((100 * cents) / faceCents))}计</div>
        ) : null}
        {ppOn && ownPart && ownCard ? (
          <div className="text-[12px] text-muted mt-1.5 px-1 num">
            已用¥{fmtYuan(Math.max(0, ownUsed))} · 余¥{fmtYuan(ownPart.left)} · 这天计¥{fmtYuan(ownPart.remain)}
            {ownCard.parts.length > 1 ? ` · 和${ownCard.parts.length - 1}笔合并` : ''}
          </div>
        ) : null}
        {ppSim ? (
          ppUsable && date < ppUsable.r.date ? (
            <div className="text-[12px] text-expense mt-1.5 px-1 num">扣储值的日子不能早于储值那天</div>
          ) : ppSim.over > 0 ? (
            <div className="text-[12px] text-expense mt-1.5 px-1 num">余额不够，还差¥{fmtYuan(ppSim.over)}</div>
          ) : (
            <div className="text-[12px] text-muted mt-1.5 px-1 num">
              {ppSim.counted !== cents ? `计¥${fmtYuan(ppSim.counted)} · ` : ''}扣后余¥{fmtYuan(ppSim.left)}
            </div>
          )
        ) : null}
        {editing ? (
          <TxDetails tx={editing} txs={vtxs} accounts={allAccounts} accMap={accMap} catMap={catMap} byRepay={byRepay} onOpen={(t) => nav(editPathOf(t, txs, allAccounts))} />
        ) : null}
        {ppSide ? (
          <PrepaidPicker
            open={ppPickOpen}
            onClose={() => setPpPickOpen(false)}
            open_={ppChoice.open}
            closed={ppChoice.closed}
            chosenId={ppUseId}
            nameOf={ppName}
            onPick={(c) => {
              setPpUseId(c.r.id)
              setPpPickOpen(false)
            }}
            onSetClosed={async (c, closed) => {
              const ok = await txBatch(closeEdits(c, closed).map((row) => ({ op: 'edit' as const, row })))
              if (ok) showToast(closed ? `${ppName(c.r)} · 不再摊销` : `${ppName(c.r)} · 已恢复摊销`)
            }}
            onMerge={async (target, others) => {
              const ok = await txBatch(mergeEdits(vtxs, target, others).map((row) => ({ op: 'edit' as const, row })))
              if (ok) showToast(`已合并 · 余¥${fmtYuan(target.left + others.reduce((s, c) => s + c.left, 0))}`)
            }}
            onUnmerge={async (c) => {
              const ok = await txBatch(unmergeEdits(c).map((row) => ({ op: 'edit' as const, row })))
              if (ok) showToast('已取消合并')
            }}
            onCalibrate={async (c, target) => {
              // 存「校准成多少」（prepaid_face，用户 2026-12-10 选的），amount 记那时差多少
              const cal: Transaction = { id: newId(), date: today(), type: 'adjust', amount: 0, account_id: null, to_account_id: null, category_id: null, note: null, installments: null, settles: [c.r.id], hidden: null, is_offset: null, prepaid_face: target, created_at: nowIso() }
              // 挂在组里最晚那笔上（哪笔都一样，算的时候按整组）
              cal.settles = [c.parts[c.parts.length - 1].r.id]
              // amount = 那一刻实际差多少（按真算法；今天之后才记的扣费不算进去）
              const u = prepaidCards([...vtxs, cal]).get(c.r.id)?.uses.find((x) => x.tx.id === cal.id)
              cal.amount = u ? 0 - u.delta : target - c.left
              if (await addTx(cal))
                showToast(`已校准 · 余¥${fmtYuan(target)}`, async () => {
                  if (await removeTx(cal.id)) showToast('已撤销')
                })
            }}
          />
        ) : null}

        <DatePicker
          open={dateOpen}
          value={date}
          onPick={(d) => {
            // 点的是今天就不算「手动改过」：挂起过夜后日期还要能跟着走到新的今天
            setDateTouched(d !== today())
            setDate(d)
          }}
          onClose={() => setDateOpen(false)}
        />
        {linkSide ? (
          <OffsetPicker
            open={pickOpen}
            onClose={() => setPickOpen(false)}
            list={vtxs}
            side={linkSide}
            sameIds={sameIds}
            sameLabel={sameLabel}
            chosenId={linkId}
            selfId={editing?.id}
            accounts={accMap}
            categories={catMap}
            onPick={(t) => {
              setLinkId(t.id)
              setPickOpen(false)
            }}
          />
        ) : null}
      </div>

      {/* 下半屏：键盘和各面板同一个高度（Toast 的抬升距离按键盘高度算），换来换去收据不跳 */}
      <div className="shrink-0 bg-bg" style={{ height: 'calc(264px + env(safe-area-inset-bottom))' }}>
        {panel === 'keys' ? (
          <Keypad onInput={(k) => setAmount((a) => nextAmount(a, k))} onSave={save} saveLabel={editing ? '更新' : '保存'} disabled={busy} />
        ) : (
          <div className="h-full flex flex-col border-t border-line">
            <div className="flex items-center justify-between px-4 h-10 shrink-0">
              <span className="text-sm text-muted">{panelTitle}</span>
              <button type="button" className="text-sm text-brand-ink px-2 py-1" onClick={() => setPanel('keys')}>
                完成
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto pb-[calc(env(safe-area-inset-bottom)+8px)]">
              {panel === 'cat' && catSide === 'expense' ? (
                <>
                  <div className="flex gap-1.5 overflow-x-auto no-scrollbar px-3 pb-2">
                    {parents.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          pickParent(p.id)
                          // 没有二级的大类点了就算选好
                          if (childOrderByUse(txs, cats, p.id).length === 0) setPanel('keys')
                        }}
                        className={`shrink-0 inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-sm ${parentId === p.id ? 'bg-ink text-white' : 'bg-card border border-line'}`}
                      >
                        <CatIcon icon={p.icon} size={16} />
                        {p.name}
                      </button>
                    ))}
                  </div>
                  <div className="grid grid-cols-5 gap-1 px-3">
                    {children.map((c) => (
                      <Tile
                        key={c.id}
                        on={childId === c.id}
                        icon={<CatIcon icon={iconOf(c)} size={30} className="text-[26px] leading-none" fallback={c.name.slice(0, 1)} />}
                        label={c.name}
                        onClick={() => {
                          setChildId(c.id)
                          setAdding(false)
                          setPanel('keys')
                        }}
                      />
                    ))}
                  </div>
                  <div className="px-3 pt-1.5">
                    <AddChip adding={adding} value={newName} onChange={setNewName} onOpen={() => setAdding(true)} onSubmit={submitNewCategory} onCancel={() => setAdding(false)} />
                  </div>
                </>
              ) : null}
              {panel === 'cat' && catSide === 'income' ? (
                <>
                  <div className="grid grid-cols-5 gap-1 px-3">
                    {incomeCats.map((c) => (
                      <Tile
                        key={c.id}
                        on={incomeCatId === c.id}
                        icon={<CatIcon icon={iconOf(c)} size={30} className="text-[26px] leading-none" fallback={c.name.slice(0, 1)} />}
                        label={c.name}
                        onClick={() => {
                          setIncomeCatId(c.id)
                          setAdding(false)
                          setPanel('keys')
                        }}
                      />
                    ))}
                  </div>
                  <div className="px-3 pt-1.5">
                    <AddChip adding={adding} value={newName} onChange={setNewName} onOpen={() => setAdding(true)} onSubmit={submitNewCategory} onCancel={() => setAdding(false)} />
                  </div>
                </>
              ) : null}
              {panel === 'acc' || panel === 'from' || panel === 'to' ? (
                <div className="grid grid-cols-5 gap-1 px-3">
                  {[...assets, ...credits]
                    .filter((a) => panel !== 'to' || a.id !== fromId)
                    .map((a) => (
                      <Tile key={a.id} bare on={(panel === 'acc' ? accountId : panel === 'from' ? fromId : toId) === a.id} icon={<AccountIcon name={a.name} size={44} />} label={a.name} onClick={() => pickAccount(a.id)} />
                    ))}
                  {panel === 'acc' ? <Tile on={accountId === null} icon={<span className="text-muted text-sm">无</span>} label="不指定" onClick={() => pickAccount(null)} /> : null}
                </div>
              ) : null}
              {panel === 'inst' ? (
                <div className="px-4">
                  {creditAcc?.repay_day ? <div className="text-xs text-muted mb-2">每月{creditAcc.repay_day}日还款</div> : null}
                  <ChipGroup
                    options={INST_OPTS}
                    value={inst}
                    onChange={(v) => {
                      setInst(v)
                      if (v !== 'custom') setPanel('keys')
                    }}
                  />
                  {inst === 'custom' ? (
                    <input
                      inputMode="numeric"
                      autoFocus
                      className="mt-2 w-28 bg-card border border-line rounded-xl px-3 py-2 text-sm num"
                      placeholder={`期数 2–${INST_MAX}`}
                      value={customInst}
                      onChange={(e) => setCustomInst(e.target.value.replace(/\D/g, ''))}
                    />
                  ) : null}
                  {plan ? <div className="text-[11px] text-muted mt-2 num">{planText}</div> : null}
                </div>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function AddChip(props: { adding: boolean; value: string; onChange: (v: string) => void; onOpen: () => void; onSubmit: () => void; onCancel: () => void }) {
  if (!props.adding) {
    return (
      <button type="button" className="chip border-dashed text-muted" onClick={props.onOpen}>
        ＋ 新增
      </button>
    )
  }
  return (
    <span className="inline-flex items-center gap-1">
      <input
        autoFocus
        className="chip w-28"
        placeholder="分类名"
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') props.onSubmit()
          if (e.key === 'Escape') props.onCancel()
        }}
      />
      <button type="button" className="chip on" onClick={props.onSubmit}>
        确定
      </button>
      <button type="button" className="chip" onClick={props.onCancel}>
        取消
      </button>
    </span>
  )
}
