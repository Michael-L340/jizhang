// 扣储值：选扣哪一笔（用户 2026-12-10 看可点原型定的）。
// 列表本身就是储值的「入口」：在这里看每笔余额；长按一行 →「不再抵扣」/「恢复抵扣」/「校准余额」。
// 不另做储值页（用户：「我不是如果要抵扣，需要选择抵扣哪一个，就在那里不就可以看到全部吗」）。
import { useRef, useState } from 'react'
import { Sheet } from './Sheet'
import { fmtYuan, parseYuan } from '../lib/money'
import { type PrepaidCard } from '../lib/prepaid'
import type { Transaction } from '../types'

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`

interface Props {
  open: boolean
  onClose: () => void
  open_: PrepaidCard[]
  closed: PrepaidCard[]
  chosenId: string | null
  nameOf: (r: Transaction) => string
  onPick: (c: PrepaidCard) => void
  onSetClosed: (c: PrepaidCard, closed: boolean) => void
  /** 校准：target = 平台显示的余额 */
  onCalibrate: (c: PrepaidCard, target: number) => void
  /** 合并：others 并进 target 那组 */
  onMerge: (target: PrepaidCard, others: PrepaidCard[]) => void
  onUnmerge: (c: PrepaidCard) => void
}

export function PrepaidPicker({ open, onClose, open_, closed, chosenId, nameOf, onPick, onSetClosed, onCalibrate, onMerge, onUnmerge }: Props) {
  const [showClosed, setShowClosed] = useState(false)
  const [menu, setMenu] = useState<PrepaidCard | null>(null)
  const [cal, setCal] = useState<PrepaidCard | null>(null)
  const [calText, setCalText] = useState('')
  const [merge, setMerge] = useState<PrepaidCard | null>(null)
  const [picked, setPicked] = useState<Set<PrepaidCard>>(new Set())
  const others = merge ? [...open_, ...closed].filter((c) => c !== merge) : []
  const press = useRef<{ timer: number | null; x: number; y: number; fired: boolean }>({ timer: null, x: 0, y: 0, fired: false })

  function pressStart(e: React.PointerEvent, c: PrepaidCard) {
    const p = press.current
    if (p.timer) window.clearTimeout(p.timer)
    p.fired = false
    p.x = e.clientX
    p.y = e.clientY
    p.timer = window.setTimeout(() => {
      p.timer = null
      p.fired = true
      navigator.vibrate?.(10)
      setMenu(c)
    }, 450)
  }
  function pressEnd() {
    const p = press.current
    if (p.timer) window.clearTimeout(p.timer)
    p.timer = null
  }
  function pressMove(e: React.PointerEvent) {
    const p = press.current
    if (p.timer && (Math.abs(e.clientX - p.x) > 8 || Math.abs(e.clientY - p.y) > 8)) pressEnd()
  }

  const row = (c: PrepaidCard, dim: boolean) => (
    <button
      key={c.r.id}
      type="button"
      className={`w-full flex items-center gap-3 px-4 py-3 text-left select-none [-webkit-touch-callout:none] ${chosenId && c.parts.some((p) => p.r.id === chosenId) ? 'bg-brand-soft' : ''} ${dim ? 'opacity-60' : ''}`}
      onPointerDown={(e) => pressStart(e, c)}
      onPointerMove={pressMove}
      onPointerUp={pressEnd}
      onPointerLeave={pressEnd}
      onPointerCancel={pressEnd}
      onContextMenu={(e) => e.preventDefault()}
      onClick={() => {
        // 松手那一下不算点击
        if (press.current.fired) {
          press.current.fired = false
          return
        }
        if (dim) setMenu(c)
        else onPick(c)
      }}
    >
      <span className="flex-1 min-w-0">
        <span className="block truncate">
          {nameOf(c.r)}
          <span className="text-muted text-sm"> · {md(c.r.date)}</span>
        </span>
        <span className="block text-xs text-muted num">
          {c.parts.length > 1 ? `${c.parts.length}笔合并 · ` : ''}
          {c.r.type === 'income' ? '收' : '付'}¥{fmtYuan(c.paid)}
          {c.face !== c.paid ? ` · 到账¥${fmtYuan(c.face)}` : ''}
        </span>
      </span>
      <span className="num text-[15px] shrink-0">余¥{fmtYuan(c.left)}</span>
    </button>
  )

  // 校准的预告：按真算法算这一下会让那一天的收支变多少
  const calV = calText.trim() === '' ? null : parseYuan(calText)
  let calMsg: { text: string; bad: boolean } | null = null
  let calOk = false
  if (cal && calText.trim() !== '') {
    if (calV === null || calV < 0) calMsg = { text: '请输入正确的金额', bad: true }
    else if (calV === cal.left) calMsg = { text: '和现在一样', bad: false }
    else {
      // 校准只改余额，不算收支（用户 2026-12-10）
      const diff = calV < cal.left ? `少了¥${fmtYuan(cal.left - calV)}` : `多了¥${fmtYuan(calV - cal.left)}`
      calMsg = { text: `${diff}，只改余额，统计不变`, bad: false }
      calOk = true
    }
  }

  return (
    <>
      <Sheet open={open && !menu && !cal && !merge} onClose={onClose} title="扣哪一笔储值">
        <div className="card divide-y divide-line overflow-hidden">
          {open_.length ? open_.map((c) => row(c, false)) : <div className="px-4 py-6 text-center text-muted text-sm">暂无储值</div>}
        </div>
        {closed.length ? (
          <>
            <button type="button" className="text-xs text-muted px-1 pt-3 pb-1" onClick={() => setShowClosed(!showClosed)}>
              不再抵扣 · {closed.length}笔 {showClosed ? '▴' : '▾'}
            </button>
            {showClosed ? <div className="card divide-y divide-line overflow-hidden">{closed.map((c) => row(c, true))}</div> : null}
          </>
        ) : null}
        <div className="text-[11px] text-muted text-center pt-3">长按管理</div>
      </Sheet>

      <Sheet open={menu !== null} onClose={() => setMenu(null)} title={menu ? `${nameOf(menu.r)} · 余¥${fmtYuan(menu.left)}` : ''}>
        {menu ? (
          <div className="space-y-2">
            <button
              type="button"
              className="w-full card py-3.5"
              onClick={() => {
                onSetClosed(menu, !menu.closed)
                setMenu(null)
              }}
            >
              {menu.closed ? '恢复抵扣' : '不再抵扣'}
            </button>
            {menu.closed ? null : (
              <button
                type="button"
                className="w-full card py-3.5"
                onClick={() => {
                  setCal(menu)
                  setCalText('')
                  setMenu(null)
                }}
              >
                校准余额
              </button>
            )}
            {open_.length + closed.length > 1 ? (
              <button
                type="button"
                className="w-full card py-3.5"
                onClick={() => {
                  setMerge(menu)
                  setPicked(new Set())
                  setMenu(null)
                }}
              >
                合并
              </button>
            ) : null}
            {menu.parts.length > 1 ? (
              <button
                type="button"
                className="w-full card py-3.5"
                onClick={() => {
                  onUnmerge(menu)
                  setMenu(null)
                }}
              >
                取消合并
              </button>
            ) : null}
          </div>
        ) : null}
      </Sheet>

      <Sheet
        open={cal !== null}
        onClose={() => setCal(null)}
        title={cal ? `校准 · ${nameOf(cal.r)}` : ''}
        footer={
          <button
            type="button"
            disabled={!calOk}
            className="w-full rounded-2xl bg-brand text-on-brand font-semibold py-3.5 disabled:opacity-40"
            onClick={() => {
              if (!cal || calV === null) return
              onCalibrate(cal, calV)
              setCal(null)
            }}
          >
            校准
          </button>
        }
      >
        {cal ? (
          <>
            <div className="text-center text-sm text-muted num mb-2">现在余¥{fmtYuan(cal.left)}</div>
            <div className="card flex items-center px-4 py-3 gap-2">
              <span className="text-sm text-muted shrink-0">实际余额</span>
              <input
                autoFocus
                inputMode="decimal"
                className="flex-1 min-w-0 text-right num text-xl outline-none bg-transparent"
                placeholder="0.00"
                value={calText}
                onChange={(e) => setCalText(e.target.value)}
              />
            </div>
            <div className={`text-[12px] num min-h-[18px] px-1 mt-2 ${calMsg?.bad ? 'text-expense' : 'text-brand-ink'}`}>{calMsg?.text ?? ''}</div>
          </>
        ) : null}
      </Sheet>

      <Sheet
        open={merge !== null}
        onClose={() => setMerge(null)}
        title={merge ? `和${nameOf(merge.r)}合并` : ''}
        footer={
          <button
            type="button"
            disabled={!picked.size}
            className="w-full rounded-2xl bg-brand text-on-brand font-semibold py-3.5 disabled:opacity-40"
            onClick={() => {
              if (!merge) return
              onMerge(merge, [...picked])
              setMerge(null)
            }}
          >
            合并{picked.size ? ` · 余¥${fmtYuan((merge?.left ?? 0) + [...picked].reduce((s, c) => s + c.left, 0))}` : ''}
          </button>
        }
      >
        <div className="card divide-y divide-line overflow-hidden">
          {others.map((c) => (
            <button
              key={c.r.id}
              type="button"
              className="w-full flex items-center gap-3 px-4 py-3 text-left"
              onClick={() => {
                const n = new Set(picked)
                if (n.has(c)) n.delete(c)
                else n.add(c)
                setPicked(n)
              }}
            >
              <span className={`w-5 h-5 rounded-full border shrink-0 flex items-center justify-center text-[12px] ${picked.has(c) ? 'bg-brand border-brand text-on-brand' : 'border-line'}`}>{picked.has(c) ? '✓' : ''}</span>
              <span className="flex-1 min-w-0 truncate">
                {nameOf(c.r)}
                <span className="text-muted text-sm"> · {md(c.r.date)}</span>
                {c.closed ? <span className="text-muted text-xs"> · 不再抵扣</span> : null}
              </span>
              <span className="num text-[15px] shrink-0">余¥{fmtYuan(c.left)}</span>
            </button>
          ))}
        </div>
        <div className="text-[11px] text-muted text-center pt-3">合并后先扣充值早的</div>
      </Sheet>
    </>
  )
}
