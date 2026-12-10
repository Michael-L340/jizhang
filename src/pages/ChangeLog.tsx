import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AssistantButton } from '../components/AssistantButton'
import { HelpTip } from '../components/HelpTip'
import { TxRow } from '../components/TxRow'
import { currentOf, SHOW, txChanges, visibleEntries } from '../lib/changeLog'
import { fmtIsoZh } from '../lib/date'
import { useAccountMap, useCategoryMap } from '../lib/hooks'
import { fmtReading } from '../lib/meter'
import { fmtYuan } from '../lib/money'
import { useStore } from '../lib/store'
import type { ChangeEntry, MeterReading, Transaction } from '../types'

/**
 * 设置 → 修改和删除记录（0017，用户 2026-12-10：「修改也计入，修改+删除，二十个」）。
 * 最近二十次修改 / 删除，新的在前；「恢复」= 删掉的放回去，「改回」= 改过的改回去，提示条上能撤销。
 * 已经回到原样的（撤销过的）不列。外页面下，涉及藏起来的记录、真实校准的整行不列（lib/changeLog.ts 的 visibleEntries）。
 */
export function ChangeLog() {
  const nav = useNavigate()
  const log = useStore((s) => s.change_log)
  const txs = useStore((s) => s.transactions)
  const readings = useStore((s) => s.meter_readings)
  const accounts = useStore((s) => s.accounts)
  const mode = useStore((s) => s.mode)
  const restoreChange = useStore((s) => s.restoreChange)
  const accMap = useAccountMap()
  const catMap = useCategoryMap()
  const [busy, setBusy] = useState<string | null>(null)

  const cur = useMemo(() => currentOf(txs, readings), [txs, readings])
  const rows = useMemo(() => visibleEntries(log, cur, accounts, mode), [log, cur, accounts, mode])

  const names = useMemo(
    () => ({
      account: (id: string | null) => (id ? accMap.get(id)?.name ?? '已删除的账户' : '无'),
      category: (id: string | null) => {
        const c = id ? catMap.get(id) : undefined
        if (!c) return '未分类'
        const p = c.parent_id ? catMap.get(c.parent_id) : undefined
        return p ? `${p.name} · ${c.name}` : c.name
      },
      yuan: (cents: number) => fmtYuan(cents),
      date: (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`,
    }),
    [accMap, catMap],
  )

  async function restore(e: ChangeEntry) {
    if (busy) return
    setBusy(e.id)
    try {
      await restoreChange(e.id)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="px-4 pb-8">
      <div className="flex items-center justify-between pt-4 pb-3">
        <button type="button" className="text-brand-ink text-sm -ml-1 px-1 py-1 w-20 text-left" onClick={() => nav(-1)}>
          ‹ 设置
        </button>
        <span className="text-lg font-bold">修改记录</span>
        <span className="w-20 flex justify-end">
          <AssistantButton />
        </span>
      </div>

      <div className="flex items-center gap-1.5 text-[11px] text-muted px-1 mb-1.5 tracking-wide">
        最近{SHOW}次
        <HelpTip title="修改记录">
          <p>保留最近{SHOW}次修改和删除，两台手机共用。</p>
          <p>「恢复」把删除的记录放回原处；「改回」把修改过的记录改回修改前。恢复后可在提示条上撤销。</p>
        </HelpTip>
      </div>

      {rows.length === 0 ? (
        <div className="card px-4 py-10 text-center text-sm text-muted">暂无记录</div>
      ) : (
        <div className="space-y-2.5">
          {rows.map((e) => {
            const shown = e.items.filter((it) => it.before || cur.tx.get(it.id) || cur.mr.get(it.id))
            return (
              <div key={e.id} className="card overflow-hidden">
                <div className="flex items-center justify-between px-4 pt-2.5 pb-1">
                  <span className="text-[12px] text-muted num">
                    {fmtIsoZh(e.at)} · {e.kind === 'delete' ? '删除' : '修改'}
                    {shown.length > 1 ? ` · ${shown.length}条` : ''}
                  </span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    className="text-[13px] px-3 py-1 rounded-full border border-brand text-brand-ink disabled:opacity-40"
                    onClick={() => void restore(e)}
                  >
                    {busy === e.id ? '处理中' : e.kind === 'delete' ? '恢复' : '改回'}
                  </button>
                </div>
                {shown.map((it) => {
                  if (it.table === 'meter_readings') {
                    const r = (it.before ?? cur.mr.get(it.id)) as MeterReading
                    return (
                      <div key={it.id} className="px-4 py-3 flex items-center gap-3 border-t border-line">
                        <span className="w-9 h-9 rounded-full bg-brand-soft flex items-center justify-center shrink-0">⚡</span>
                        <span className="flex-1 min-w-0">
                          <span className="block text-sm">电表读数</span>
                          <span className="block text-[11px] text-muted num">{fmtIsoZh(r.read_at)}</span>
                        </span>
                        <span className="num text-sm font-medium">{fmtReading(r.centi_kwh)}度</span>
                      </div>
                    )
                  }
                  const now = cur.tx.get(it.id) ?? null
                  const before = it.before as Transaction | null
                  // 删除的：列改之前的样子；修改的：列现在的样子，底下写改了什么
                  const row = before && !now ? before : (now ?? before)!
                  const changes = before && now ? txChanges(before, now, names, mode) : []
                  return (
                    <div key={it.id} className="border-t border-line">
                      <TxRow tx={row} accounts={accMap} categories={catMap} showDate={names.date(row.date)} noEntered />
                      {!before ? (
                        <div className="px-4 pb-2.5 -mt-1 text-[11px] text-muted">本次新增，改回时删除</div>
                      ) : changes.length ? (
                        <div className="px-4 pb-2.5 -mt-1 space-y-0.5">
                          {changes.map((c) => (
                            <div key={c.label} className="text-[11px] text-muted num">
                              {c.label}：<span className="line-through">{c.from}</span> → <span className="text-ink">{c.to}</span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
