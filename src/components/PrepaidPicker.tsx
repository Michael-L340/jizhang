// 扣储值：选扣哪一笔（用户 2026-12-10 看可点原型定的）。
// 列表本身就是储值的「入口」：在这里看每笔余额；长按一行 →「不再抵扣」/「恢复抵扣」/「校准余额」。
// 不另做储值页（用户：「我不是如果要抵扣，需要选择抵扣哪一个，就在那里不就可以看到全部吗」）。
import { useRef, useState } from 'react'
import { Sheet } from './Sheet'
import { fmtYuan, parseYuan } from '../lib/money'
import { prepaidCards, type PrepaidCard } from '../lib/prepaid'
import { nowIso, today } from '../lib/date'
import type { Transaction } from '../types'

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`

interface Props {
  open: boolean
  onClose: () => void
  open_: PrepaidCard[]
  closed: PrepaidCard[]
  chosenId: string | null
  nameOf: (r: Transaction) => string
  /** 整本账（校准的预告要拿它算） */
  book: readonly Transaction[]
  onPick: (c: PrepaidCard) => void
  onSetClosed: (c: PrepaidCard, closed: boolean) => void
  /** 校准：记一条不挂账户的 adjust，amount = 新余额 − 现在的余额 */
  onCalibrate: (c: PrepaidCard, amount: number) => void
}

export function PrepaidPicker({ open, onClose, open_, closed, chosenId, nameOf, book, onPick, onSetClosed, onCalibrate }: Props) {
  const [showClosed, setShowClosed] = useState(false)
  const [menu, setMenu] = useState<PrepaidCard | null>(null)
  const [cal, setCal] = useState<PrepaidCard | null>(null)
  const [calText, setCalText] = useState('')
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
      className={`w-full flex items-center gap-3 px-4 py-3 text-left select-none [-webkit-touch-callout:none] ${chosenId === c.r.id ? 'bg-brand-soft' : ''} ${dim ? 'opacity-60' : ''}`}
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
    else if (calV > cal.face) calMsg = { text: `比到账¥${fmtYuan(cal.face)}还多。店家又送了钱的话，请改那笔储值的到账金额`, bad: true }
    else if (calV === cal.left) calMsg = { text: '和现在一样', bad: false }
    else {
      const draft = { id: '\u0000cal', date: today(), type: 'adjust', amount: calV - cal.left, account_id: null, to_account_id: null, category_id: null, note: null, installments: null, settles: [cal.r.id], hidden: null, is_offset: null, created_at: nowIso() } as Transaction
      const u = prepaidCards([...book, draft]).get(cal.r.id)?.uses.find((x) => x.tx.id === draft.id)
      const side = cal.r.type === 'income' ? '收入' : '支出'
      const diff = calV < cal.left ? `少了¥${fmtYuan(cal.left - calV)}` : `多了¥${fmtYuan(calV - cal.left)}`
      calMsg = { text: u ? `${diff}，今天${side}${u.counted >= 0 ? '加' : '减'}¥${fmtYuan(Math.abs(u.counted))}` : diff, bad: false }
      calOk = true
    }
  }

  return (
    <>
      <Sheet open={open && !menu && !cal} onClose={onClose} title="扣哪一笔储值">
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
              onCalibrate(cal, calV - cal.left)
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
    </>
  )
}
