import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { HelpTip } from '../components/HelpTip'
import { Sheet } from '../components/Sheet'
import { nowIso } from '../lib/date'
import { categoryColor } from '../lib/palette'
import { parseYuan, yuanPlain } from '../lib/money'
import { prefRow, salaryPlanValue, SALARY_PREF } from '../lib/prefs'
import { cleanName, GROUP_NAME_MAX, itemCount, MAX_GROUPS, MAX_ITEMS, NAME_MAX, parsePlan, planShares, planYuan, runPlan, serializePlan, type PlanItem, type SalaryPlan } from '../lib/salaryPlan'
import { useStore } from '../lib/store'

/** 正在编辑什么：到手 / 一级分配（改名、删除，或新建）/ 某组的第几项 / 某组新加一项 */
type Editing =
  | { kind: 'income' }
  | { kind: 'group'; g: number }
  | { kind: 'newGroup' }
  | { kind: 'item'; g: number; index: number }
  | { kind: 'new'; g: number }

/**
 * 收入分配方案（账户页最底下点进来，用户 2026-12-14 看可点原型选的「乙」：清单 + 顶上一条分配横条）。
 * 两级（用户 2026-12-14）：一级分配是用户自己建、自己起名的组（「分配」「再分配」），一开始一个都没有；
 * 二级是组里的项目（「日常」）。到手 → 第一组逐项扣减 → 剩余 → 下一组接着分 → 最终剩余。
 * 只做计算，不记入账本；只存一份（参数表一行，lib/salaryPlan.ts）。每改一处点「完成」就存。
 * 和里外页面无关，两边一样。
 */
export function Salary() {
  const nav = useNavigate()
  const stored = useStore((s) => salaryPlanValue(s.prefs))
  const savePref = useStore((s) => s.savePref)
  const plan = useMemo(() => parsePlan(stored), [stored])
  const run = useMemo(() => runPlan(plan), [plan])
  const [editing, setEditing] = useState<Editing | null>(null)
  /** 横条上点中的是第几段（planShares 的下标）；单子一改就收起，免得下标对到别的项上 */
  const [pick, setPick] = useState<number | null>(null)
  useEffect(() => setPick(null), [stored])
  const fullItems = itemCount(plan) >= MAX_ITEMS

  const save = (p: SalaryPlan) => {
    const v = serializePlan(p)
    if (v !== serializePlan(plan)) void savePref(prefRow(SALARY_PREF.id, SALARY_PREF.key, v, nowIso()))
  }

  const shares = planShares(plan)
  // 扣除的每一项按它在横条里的次序配色，清单上的小圆点同色（加回的是收入绿）
  const colorOf = (name: string) => categoryColor(name, Math.max(0, shares.findIndex((x) => !x.rest && x.name === name)))
  const last = plan.groups.length - 1

  return (
    <div className="px-4 pb-8">
      <div className="flex items-center justify-between pt-4 pb-3">
        <button type="button" className="text-brand-ink text-sm -ml-1 px-1 py-1 w-20 text-left" onClick={() => nav(-1)}>
          ‹ 账户
        </button>
        <span className="text-lg font-bold">收入分配方案</span>
        <span className="w-20 flex justify-end">
          <HelpTip title="收入分配方案">
            <p>只做计算，不记入账本。</p>
            <p>先填到手金额，再新建分配（如「分配」「再分配」），在每个分配里添加项目（如「日常」）。项目逐项扣减，「加回」的计入剩余；下一个分配从上一个的剩余继续扣减。</p>
            <p>点分配名称可改名或删除，点项目可编辑。只保存一份，多台设备同步；最多{MAX_GROUPS}个分配、{MAX_ITEMS}个项目。</p>
          </HelpTip>
        </span>
      </div>

      <div className="card p-4 mb-3" onClick={() => setPick(null)}>
        <div className="text-xs text-muted">最终剩余</div>
        <div className={`num text-3xl font-bold ${run.final < 0 ? 'text-expense' : ''}`}>¥{planYuan(run.final)}</div>
        <button type="button" className="mt-1 text-sm text-muted flex items-center gap-1" onClick={() => setEditing({ kind: 'income' })}>
          到手 <span className="num text-ink font-semibold">{plan.income ? `¥${planYuan(plan.income)}` : '未填写'}</span> <span className="text-brand-ink">›</span>
        </button>
        {plan.income && itemCount(plan) ? (
          <>
            {/* 点横条上的一段（或底下的图例），那一段正上方浮一个气泡写名称和金额（样子同统计页提示框），其余几段变淡；再点一下或点卡片别处收起（用户 2026-12-14 选的「气泡」） */}
            <div className="relative mt-3">
              <div className="flex h-2.5 rounded-full overflow-hidden bg-line">
                {shares.map((s, i) => (
                  <span key={i} className="transition-opacity" style={{ width: `${s.ratio * 100}%`, background: s.rest ? 'var(--color-brand)' : colorOf(s.name), opacity: pick === null || pick === i ? 1 : 0.3 }} />
                ))}
              </div>
              {/* 横条只有 10px 高，手指点不准：上下各多出 10px 的透明点击区 */}
              <div className="absolute inset-x-0 -top-2.5 -bottom-2.5 flex">
                {shares.map((s, i) => (
                  <button key={i} type="button" aria-label={s.name || '未命名'} style={{ width: `${s.ratio * 100}%` }} onClick={(e) => (e.stopPropagation(), setPick(pick === i ? null : i))} />
                ))}
              </div>
              {pick !== null && shares[pick] ? <Bubble share={shares[pick]} color={shares[pick].rest ? 'var(--color-brand)' : colorOf(shares[pick].name)} center={shares.slice(0, pick).reduce((n, x) => n + x.ratio, 0) + shares[pick].ratio / 2} /> : null}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2.5 text-[11px] text-muted">
              {shares.map((s, i) => (
                <button key={i} type="button" className={`flex items-center gap-1.5 ${pick === i ? 'text-ink font-semibold' : ''}`} onClick={(e) => (e.stopPropagation(), setPick(pick === i ? null : i))}>
                  <i className="w-2 h-2 rounded-full" style={{ background: s.rest ? 'var(--color-brand)' : colorOf(s.name) }} />
                  {s.name || '未命名'} {Math.round(s.ratio * 100)}%
                </button>
              ))}
            </div>
          </>
        ) : null}
      </div>

      {plan.groups.map((grp, g) => (
        <div key={g} className="mb-3">
          <button type="button" className="flex items-center gap-1 text-[11px] text-muted px-1 mb-1.5 tracking-wide" onClick={() => setEditing({ kind: 'group', g })}>
            {grp.name || '未命名'} <span className="text-brand-ink">›</span>
          </button>
          <div className="card px-4">
            {grp.items.map((x, i) => (
              <button key={i} type="button" className="w-full flex items-center gap-3 py-3 border-b border-line text-left" onClick={() => setEditing({ kind: 'item', g, index: i })}>
                <i className="w-2 h-2 rounded-full shrink-0" style={{ background: x.cents < 0 ? 'var(--color-income)' : colorOf(x.name) }} />
                <span className="flex-1 min-w-0 truncate">{x.name || '未命名'}</span>
                <span className="text-right">
                  <span className={`block num font-semibold ${x.cents < 0 ? 'text-income' : ''}`}>{x.cents < 0 ? `+${planYuan(-x.cents)}` : `−${planYuan(x.cents)}`}</span>
                  <span className={`block num text-[11px] ${run.lefts[g][i] < 0 ? 'text-expense' : 'text-muted'}`}>剩 {planYuan(run.lefts[g][i])}</span>
                </span>
              </button>
            ))}
            {fullItems ? null : (
              <button type="button" className="w-full text-left text-sm text-brand-ink py-3 border-b border-line" onClick={() => setEditing({ kind: 'new', g })}>
                ＋ 添加项目
              </button>
            )}
            <div className="flex items-center justify-between py-3">
              <span className="text-sm text-muted">{g === last ? '最终剩余' : '剩余'}</span>
              <span className={`num text-lg font-bold ${run.ends[g] < 0 ? 'text-expense' : ''}`}>{planYuan(run.ends[g])}</span>
            </div>
          </div>
        </div>
      ))}

      {plan.groups.length >= MAX_GROUPS ? null : (
        <button type="button" className="w-full rounded-2xl border border-dashed border-brand py-3.5 text-sm text-brand-ink" onClick={() => setEditing({ kind: 'newGroup' })}>
          ＋ 新建分配
        </button>
      )}

      <EditSheet editing={editing} plan={plan} onClose={() => setEditing(null)} onSave={save} />
    </div>
  )
}

/**
 * 横条上方的气泡。center = 那一段中点在整条里的位置（0–1）。
 * 气泡用 left = center、再往左挪自身宽度的 center 倍：靠左的段气泡往右伸、靠右的往左伸，永远不出卡片。
 */
function Bubble({ share, center, color }: { share: { name: string; cents: number }; center: number; color: string }) {
  const pct = `${Math.min(1, Math.max(0, center)) * 100}%`
  // 样子照统计页饼图的提示框（用户 2026-12-14 拿截图要的「类似这种」）：白底、那一段颜色的细边、圆点 + 名称 + 金额
  return (
    <div className="absolute pointer-events-none" style={{ bottom: '100%', marginBottom: 8, zIndex: 10, left: pct, transform: `translateX(-${pct})` }}>
      <div className="flex items-center gap-2 bg-card px-3 py-1.5 whitespace-nowrap text-sm" style={{ border: `1px solid ${color}`, borderRadius: 6, boxShadow: '0 2px 10px rgba(0,0,0,0.12)' }}>
        <i className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />
        <span className="text-muted">{share.name || '未命名'}</span>
        <span className="num font-semibold text-muted ml-2">¥{planYuan(share.cents)}</span>
      </div>
    </div>
  )
}

function titleOf(e: Editing): string {
  switch (e.kind) {
    case 'income':
      return '到手'
    case 'group':
      return '编辑分配'
    case 'newGroup':
      return '新建分配'
    case 'item':
      return '编辑项目'
    case 'new':
      return '添加项目'
  }
}

function EditSheet({ editing, plan, onClose, onSave }: { editing: Editing | null; plan: SalaryPlan; onClose: () => void; onSave: (p: SalaryPlan) => void }) {
  // 换一处编辑就整个重建（key），表单不带上一处的残留
  const k = editing ? JSON.stringify(editing) : 'none'
  return (
    <Sheet open={Boolean(editing)} onClose={onClose} title={editing ? titleOf(editing) : ''}>
      {editing ? (
        editing.kind === 'group' || editing.kind === 'newGroup' ? (
          <GroupForm key={k} editing={editing} plan={plan} onClose={onClose} onSave={onSave} />
        ) : (
          <EditForm key={k} editing={editing} plan={plan} onClose={onClose} onSave={onSave} />
        )
      ) : null}
    </Sheet>
  )
}

function Buttons({ onDelete, ok, onDone }: { onDelete?: () => void; ok: boolean; onDone: () => void }) {
  return (
    <div className="flex gap-2 mt-4">
      {onDelete ? (
        <button type="button" className="flex-1 rounded-xl py-3 border border-line text-expense" onClick={onDelete}>
          删除
        </button>
      ) : null}
      <button type="button" className="flex-[2] rounded-xl py-3 bg-brand text-on-brand font-semibold disabled:opacity-40" disabled={!ok} onClick={onDone}>
        完成
      </button>
    </div>
  )
}

/** 一级分配：改名 / 删除（连里面的项目一起删）/ 新建 */
function GroupForm({ editing, plan, onClose, onSave }: { editing: { kind: 'group'; g: number } | { kind: 'newGroup' }; plan: SalaryPlan; onClose: () => void; onSave: (p: SalaryPlan) => void }) {
  const grp = editing.kind === 'group' ? plan.groups[editing.g] : null
  const [name, setName] = useState(grp?.name ?? '')
  const [confirm, setConfirm] = useState(false)
  const ok = cleanName(name, GROUP_NAME_MAX) !== ''
  const done = () => {
    if (!ok) return
    const n = cleanName(name, GROUP_NAME_MAX)
    if (editing.kind === 'newGroup') onSave({ ...plan, groups: [...plan.groups, { name: n, items: [] }] })
    else onSave({ ...plan, groups: plan.groups.map((x, i) => (i === editing.g ? { ...x, name: n } : x)) })
    onClose()
  }
  const remove = () => {
    if (editing.kind !== 'group') return
    // 里面有项目的先问一句：删了项目一起没
    if (grp?.items.length && !confirm) return setConfirm(true)
    onSave({ ...plan, groups: plan.groups.filter((_, i) => i !== editing.g) })
    onClose()
  }
  return (
    <div className="pt-2">
      <input
        className="w-full rounded-xl border border-line px-3 py-2.5"
        placeholder="名称，如「分配」「再分配」"
        maxLength={GROUP_NAME_MAX}
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && done()}
      />
      {confirm ? <div className="text-xs text-expense mt-2">其中{grp?.items.length}个项目将一并删除，再点一次「删除」确认</div> : null}
      <Buttons onDelete={editing.kind === 'group' ? remove : undefined} ok={ok} onDone={done} />
    </div>
  )
}

/** 到手 / 二级项目 */
function EditForm({ editing, plan, onClose, onSave }: { editing: Exclude<Editing, { kind: 'group' } | { kind: 'newGroup' }>; plan: SalaryPlan; onClose: () => void; onSave: (p: SalaryPlan) => void }) {
  const item: PlanItem | null = editing.kind === 'item' ? plan.groups[editing.g]?.items[editing.index] ?? null : null
  const start = editing.kind === 'income' ? plan.income : item?.cents ?? 0
  const [name, setName] = useState(item?.name ?? '')
  // 手机的数字键盘没有负号：正负用「扣除 / 加回」两个胶囊选，框里只填大小
  const [back, setBack] = useState(start < 0)
  const [text, setText] = useState(start ? yuanPlain(Math.abs(start)) : '')
  const cents = text.trim() === '' ? 0 : parseYuan(text)
  const ok = cents !== null && cents >= 0 && (editing.kind === 'income' || cleanName(name) !== '')

  const setItems = (g: number, f: (xs: PlanItem[]) => PlanItem[]) => onSave({ ...plan, groups: plan.groups.map((x, i) => (i === g ? { ...x, items: f(x.items) } : x)) })
  const done = () => {
    if (!ok) return
    if (editing.kind === 'income') onSave({ ...plan, income: cents })
    else {
      const x = { name: cleanName(name), cents: back ? -cents : cents }
      if (editing.kind === 'new') setItems(editing.g, (xs) => [...xs, x])
      else setItems(editing.g, (xs) => xs.map((y, i) => (i === editing.index ? x : y)))
    }
    onClose()
  }
  const remove = () => {
    if (editing.kind !== 'item') return
    setItems(editing.g, (xs) => xs.filter((_, i) => i !== editing.index))
    onClose()
  }

  return (
    <div className="pt-2">
      {editing.kind === 'income' ? null : (
        <>
          <input className="w-full rounded-xl border border-line px-3 py-2.5 mb-3" placeholder="名称，如「日常」" maxLength={NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} />
          <div className="flex gap-2 mb-3">
            <button type="button" className={`chip ${back ? '' : 'on'}`} onClick={() => setBack(false)}>
              扣除
            </button>
            <button type="button" className={`chip ${back ? 'on' : ''}`} onClick={() => setBack(true)}>
              加回
            </button>
          </div>
        </>
      )}
      <input
        className={`num w-full rounded-xl border px-3 py-2.5 text-2xl font-bold text-right ${cents === null || (cents ?? 0) < 0 ? 'border-expense text-expense' : 'border-line'}`}
        inputMode="decimal"
        placeholder="0"
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && done()}
      />
      <Buttons onDelete={editing.kind === 'item' ? remove : undefined} ok={ok} onDone={done} />
    </div>
  )
}
