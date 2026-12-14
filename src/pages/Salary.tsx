import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { HelpTip } from '../components/HelpTip'
import { Sheet } from '../components/Sheet'
import { nowIso } from '../lib/date'
import { categoryColor } from '../lib/palette'
import { parseYuan, yuanPlain } from '../lib/money'
import { prefRow, salaryPlanValue, SALARY_PREF } from '../lib/prefs'
import { cleanName, MAX_ITEMS, NAME_MAX, parsePlan, planShares, planYuan, runPlan, serializePlan, type PlanItem, type SalaryPlan } from '../lib/salaryPlan'
import { useStore } from '../lib/store'

type Part = 'first' | 'second'
/** 正在编辑哪一行：到手 / 某一段的第几项 / 某一段新加一项 */
type Editing = { kind: 'income' } | { kind: 'item'; part: Part; index: number } | { kind: 'new'; part: Part }

/**
 * 收入分配方案（账户页最底下点进来，用户 2026-12-14 看可点原型选的「乙」：清单 + 顶上一条分配横条）：到手 → 逐项扣减 → 剩余 → 再分配 → 最终剩余。
 * 只做计算，不记入账本；只存一份（参数表一行，lib/salaryPlan.ts）。每改一项点「完成」就存。
 * 和里外页面无关，两边一样。
 */
export function Salary() {
  const nav = useNavigate()
  const stored = useStore((s) => salaryPlanValue(s.prefs))
  const savePref = useStore((s) => s.savePref)
  const plan = useMemo(() => parsePlan(stored), [stored])
  const run = useMemo(() => runPlan(plan), [plan])
  const [editing, setEditing] = useState<Editing | null>(null)
  const full = plan.first.length + plan.second.length >= MAX_ITEMS

  const save = (p: SalaryPlan) => {
    const v = serializePlan(p)
    if (v !== serializePlan(plan)) void savePref(prefRow(SALARY_PREF.id, SALARY_PREF.key, v, nowIso()))
  }

  const section = (part: Part, title: string, lefts: number[], totalLabel: string, total: number) => (
    <div className="mb-3">
      <div className="text-[11px] text-muted px-1 mb-1.5 tracking-wide">{title}</div>
      <div className="card px-4">
        {plan[part].map((x, i) => (
          <button key={i} type="button" className="w-full flex items-center gap-3 py-3 border-b border-line text-left" onClick={() => setEditing({ kind: 'item', part, index: i })}>
            {<i className="w-2 h-2 rounded-full shrink-0" style={{ background: x.cents < 0 ? 'var(--color-income)' : colorOf(x.name) }} />}
            <span className="flex-1 min-w-0 truncate">{x.name || '未命名'}</span>
            <span className="text-right">
              <span className={`block num font-semibold ${x.cents < 0 ? 'text-income' : ''}`}>{x.cents < 0 ? `+${planYuan(-x.cents)}` : `−${planYuan(x.cents)}`}</span>
              <span className={`block num text-[11px] ${lefts[i] < 0 ? 'text-expense' : 'text-muted'}`}>剩 {planYuan(lefts[i])}</span>
            </span>
          </button>
        ))}
        {full ? null : (
          <button type="button" className="w-full text-left text-sm text-brand-ink py-3 border-b border-line" onClick={() => setEditing({ kind: 'new', part })}>
            ＋ 添加一项
          </button>
        )}
        <div className="flex items-center justify-between py-3">
          <span className="text-sm text-muted">{totalLabel}</span>
          <span className={`num text-lg font-bold ${total < 0 ? 'text-expense' : ''}`}>{planYuan(total)}</span>
        </div>
      </div>
    </div>
  )

  const shares = planShares(plan)
  // 扣除的每一项按它在横条里的次序配色，清单上的小圆点同色（加回的是收入绿）
  const colorOf = (name: string) => categoryColor(name, Math.max(0, shares.findIndex((x) => !x.rest && x.name === name)))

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
            <p>从到手金额开始逐项扣减，「加回」的项目计入剩余；「再分配」从第一段的剩余继续扣减。</p>
            <p>点任意一行编辑。只保存一份，多台设备同步；最多{MAX_ITEMS}项，名称不超过{NAME_MAX}个字。</p>
          </HelpTip>
        </span>
      </div>

      <div className="card p-4 mb-3">
        <div className="text-xs text-muted">最终剩余</div>
        <div className={`num text-3xl font-bold ${run.final < 0 ? 'text-expense' : ''}`}>¥{planYuan(run.final)}</div>
        <button type="button" className="mt-1 text-sm text-muted flex items-center gap-1" onClick={() => setEditing({ kind: 'income' })}>
          到手 <span className="num text-ink font-semibold">{plan.income ? `¥${planYuan(plan.income)}` : '未填写'}</span> <span className="text-brand-ink">›</span>
        </button>
        {plan.income ? (
          <>
            <div className="flex h-2.5 rounded-full overflow-hidden bg-line mt-3">
              {shares.map((s, i) => (
                <span key={i} style={{ width: `${s.ratio * 100}%`, background: s.rest ? 'var(--color-brand)' : colorOf(s.name) }} />
              ))}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2.5 text-[11px] text-muted">
              {shares.map((s, i) => (
                <span key={i} className="flex items-center gap-1.5">
                  <i className="w-2 h-2 rounded-full" style={{ background: s.rest ? 'var(--color-brand)' : colorOf(s.name) }} />
                  {s.name || '未命名'} {Math.round(s.ratio * 100)}%
                </span>
              ))}
            </div>
          </>
        ) : null}
      </div>

      {section('first', '分配', run.first, '剩余', run.mid)}
      {section('second', '再分配', run.second, '最终剩余', run.final)}

      <EditSheet editing={editing} plan={plan} onClose={() => setEditing(null)} onSave={save} />
    </div>
  )
}

function EditSheet({ editing, plan, onClose, onSave }: { editing: Editing | null; plan: SalaryPlan; onClose: () => void; onSave: (p: SalaryPlan) => void }) {
  // 换一行编辑就整个重建（key），表单不带上一行的残留
  const k = editing ? (editing.kind === 'income' ? 'income' : editing.kind === 'new' ? `new-${editing.part}` : `${editing.part}-${editing.index}`) : 'none'
  return (
    <Sheet open={Boolean(editing)} onClose={onClose} title={!editing ? '' : editing.kind === 'income' ? '到手' : editing.kind === 'new' ? '添加一项' : '编辑'}>
      {editing ? <EditForm key={k} editing={editing} plan={plan} onClose={onClose} onSave={onSave} /> : null}
    </Sheet>
  )
}

function EditForm({ editing, plan, onClose, onSave }: { editing: Editing; plan: SalaryPlan; onClose: () => void; onSave: (p: SalaryPlan) => void }) {
  const item: PlanItem | null = editing.kind === 'item' ? plan[editing.part][editing.index] ?? null : null
  const start = editing.kind === 'income' ? plan.income : item?.cents ?? 0
  const [name, setName] = useState(item?.name ?? '')
  // 手机的数字键盘没有负号：正负用「扣除 / 加回」两个胶囊选，框里只填大小
  const [back, setBack] = useState(start < 0)
  const [text, setText] = useState(start ? yuanPlain(Math.abs(start)) : '')
  const cents = text.trim() === '' ? 0 : parseYuan(text)
  const ok = cents !== null && cents >= 0 && (editing.kind === 'income' || cleanName(name) !== '')

  const done = () => {
    if (!ok) return
    const v = back ? -cents : cents
    if (editing.kind === 'income') onSave({ ...plan, income: cents })
    else {
      const x = { name: cleanName(name), cents: v }
      const list = editing.kind === 'new' ? [...plan[editing.part], x] : plan[editing.part].map((y, i) => (i === editing.index ? x : y))
      onSave({ ...plan, [editing.part]: list })
    }
    onClose()
  }
  const remove = () => {
    if (editing.kind !== 'item') return
    onSave({ ...plan, [editing.part]: plan[editing.part].filter((_, i) => i !== editing.index) })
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
      <div className="flex gap-2 mt-4">
        {editing.kind === 'item' ? (
          <button type="button" className="flex-1 rounded-xl py-3 border border-line text-expense" onClick={remove}>
            删除
          </button>
        ) : null}
        <button type="button" className="flex-[2] rounded-xl py-3 bg-brand text-on-brand font-semibold disabled:opacity-40" disabled={!ok} onClick={done}>
          完成
        </button>
      </div>
    </div>
  )
}
