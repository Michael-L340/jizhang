// 设置 → 生活 → 用电记录（2026-12-11 改成按天记，用户看可点原型后：「直接开始做吧」）。
// 每块表每天记一个数 = 当天用了几度（南网 App 上的日用电量，第二天才出）；不记电表读数，所以按钟点的两张图去掉了。
// 几块表：合计 / 每块表各看各的；电费每块表按自己的计价方式算（深圳居民阶梯各算各的），再加起来。
// 漏记的日子就当没有：不提示、不列空行（用户：「如果我忘记记了那就忘记了，不要提示」）。
// 原来的电表读数（meter_readings）和每日备注（meter_notes）不再显示，云端原样留着。和里外页面无关，两边一样。
import { lazy, Suspense, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AssistantButton } from '../components/AssistantButton'
import { HelpTip } from '../components/HelpTip'
import { Sheet } from '../components/Sheet'
import { addDays, daysBetween, fmtDateZh, nowIso, today as todayOf } from '../lib/date'
import { usePersistedState } from '../lib/hooks'
import { bucketAverage, fmtKwh, NOTE_MAX, peakWeekdays, spreadOf, WEEKDAY_NAMES, weekdayLead, type UsageUnit } from '../lib/meter'
import { weekdayOption } from '../lib/meterChart'
import { fmtYuan } from '../lib/money'
import { usageWindowLabel, weeksWindowLabel } from '../lib/paramsView'
import { dayCol, meterColor, monthCol, usageOption, weekCol, type UsageCol } from '../lib/powerChart'
import { dayBuckets, dayCost, dayIdFor, dayMap, daysRange, dayWeekdays, DOUBT_TIMES, fmtKwh2, lastDay, METER_MAX, METER_NAME_MAX, monthStat, nextEntryDay, nextMeterNo, parseKwh, serializeMeters, type MeterSpec } from '../lib/powerDays'
import { capsOf, isSummer, SZ_RESIDENT, tierOf } from '../lib/powerTier'
import { METERS_PREF, metersOf, numPref, prefRow } from '../lib/prefs'
import { useStore } from '../lib/store'
import type { MeterDay } from '../types'

const Chart = lazy(() => import('../components/Chart'))

type Meter = MeterSpec & { color: string }

const LIST_FIRST = 10
const TIER_NAME = ['', '第一档', '第二档', '第三档'] as const
/** 进下一档每度加多少元（深圳：二档比一档贵 0.05、三档比二档贵 0.25） */
const TIER_UP = ['', '0.05', '0.25'] as const
const NOTE_SUGGESTIONS = ['没开空调', '开了空调', '不在家', '洗衣服', '热水器开着']

const yuan = (cents: number | null) => (cents === null ? '' : `¥${fmtYuan(cents)}`)
/** 「昨天」「前天」「12月8日 周二」 */
function dayName(d: string, today: string) {
  const back = daysBetween(d, today)
  return back === 0 ? '今天' : back === 1 ? '昨天' : back === 2 ? '前天' : fmtDateZh(d)
}
const sumOf = (vs: (number | null)[]) => (vs.every((v) => v === null) ? null : vs.reduce((a: number, v) => a + (v ?? 0), 0))

function useMeters(): Meter[] {
  const prefs = useStore((s) => s.prefs)
  return useMemo(() => metersOf(prefs).map((m, i) => ({ ...m, color: meterColor(i) })), [prefs])
}

export function Power() {
  const nav = useNavigate()
  const all = useStore((s) => s.meter_days)
  const meters = useMeters()
  const [viewRaw, setView] = usePersistedState<string>('jz_power_view', 'all')
  const meter = meters.find((m) => String(m.no) === viewRaw) ?? null
  const view = meter ? viewRaw : 'all'
  const [entry, setEntry] = useState<{ meter: number; day: string } | null>(null)
  const [setupOpen, setSetupOpen] = useState(false)
  const [lastMeterRaw, setLastMeter] = usePersistedState<string>('jz_power_lastMeter', '')
  const today = todayOf()
  const maps = useMemo(() => new Map(meters.map((m) => [m.no, dayMap(all, m.no)])), [meters, all])
  const mapOf = (no: number) => maps.get(no) ?? new Map<string, number>()
  const open = (no: number, day: string) => setEntry({ meter: no, day })

  return (
    <div className="px-4 pb-8">
      <div className="flex items-center justify-between pt-4 pb-1">
        <button type="button" className="text-brand-ink text-sm -ml-1 px-1 py-1 w-28 text-left" onClick={() => nav(-1)}>
          ‹ 设置
        </button>
        <span className="text-lg font-bold">用电记录</span>
        <span className="w-28 flex justify-end gap-1.5">
          <AssistantButton iconOnly />
          <button
            type="button"
            className="chip on"
            style={{ padding: '6px 12px', fontSize: 13 }}
            onClick={() => {
              // 看着哪块表就记哪块；看合计时记上次记的那块
              const no = meter?.no ?? meters.find((m) => String(m.no) === lastMeterRaw)?.no ?? meters[0].no
              open(no, nextEntryDay(mapOf(no), today))
            }}
          >
            记一笔
          </button>
        </span>
      </div>

      <div className="flex items-center justify-center gap-2 mt-1 mb-1.5">
        {meters.length > 1 ? (
          <div className="inline-flex rounded-full bg-card border border-line p-0.5">
            {[{ key: 'all', name: '合计' }, ...meters.map((m) => ({ key: String(m.no), name: m.name }))].map((m) => (
              <button key={m.key} type="button" className={`px-3.5 py-1 rounded-full text-[13px] ${view === m.key ? 'bg-ink text-white' : 'text-muted'}`} onClick={() => setView(m.key)}>
                {m.name}
              </button>
            ))}
          </div>
        ) : null}
        <SetupButton onClick={() => setSetupOpen(true)} />
      </div>
      {all.length ? (
        <div className="text-center text-xs text-muted mb-3">
          {(meter ? [meter] : meters)
            .map((m) => {
              const d = lastDay(mapOf(m.no))
              const who = meter || meters.length === 1 ? '' : m.name
              return d ? `${who}记到${dayName(d, today)}` : `${who}暂无记录`
            })
            .join(' · ')}
        </div>
      ) : (
        <div className="mb-3" />
      )}

      {meter ? <MeterView key={meter.no} meter={meter} map={mapOf(meter.no)} rows={all} today={today} onOpen={(d) => open(meter.no, d)} /> : <TotalView meters={meters} maps={maps} rows={all} today={today} onOpen={open} />}

      {entry ? (
        <EntrySheet
          key={`${entry.meter}:${entry.day}`}
          meters={meters}
          rows={all}
          maps={maps}
          initial={entry}
          today={today}
          onClose={() => setEntry(null)}
          onSaved={(no) => {
            setLastMeter(String(no))
            setEntry(null)
          }}
        />
      ) : null}
      {setupOpen ? <SetupSheet meters={meters} rows={all} onClose={() => setSetupOpen(false)} /> : null}
    </div>
  )
}

function SetupButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" aria-label="电表和计价" className="w-8 h-8 rounded-full border border-line bg-card flex items-center justify-center text-muted" onClick={onClick}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" />
        <circle cx="16" cy="6" r="2" />
        <circle cx="10" cy="12" r="2" />
        <circle cx="18" cy="18" r="2" />
      </svg>
    </button>
  )
}

/** 本月阶梯那根条：0 → 一档上限 → 二档上限 → 再往后一截；深色 = 已用，浅色 = 到月底预计 */
function TierBar({ used, projected, month, color }: { used: number; projected: number | null; month: number; color: string }) {
  const [c1, c2] = capsOf(month).map((x) => x * 100)
  const max = Math.max(c2 * 1.2, (projected ?? 0) * 1.05, used * 1.05)
  const pct = (x: number) => `${(Math.min(x, max) / max) * 100}%`
  return (
    <div className="mt-1.5">
      <div className="relative h-2.5 rounded-full bg-bg overflow-hidden">
        {projected !== null && projected > used ? <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: pct(projected), background: color, opacity: 0.25 }} /> : null}
        <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: pct(used), background: color }} />
        <div className="absolute inset-y-0 w-px bg-card" style={{ left: pct(c1) }} />
        <div className="absolute inset-y-0 w-px bg-card" style={{ left: pct(c2) }} />
      </div>
      <div className="relative h-4 text-[10px] text-muted num">
        <span className="absolute left-0">0</span>
        <span className="absolute -translate-x-1/2" style={{ left: pct(c1) }}>
          {c1 / 100}
        </span>
        <span className="absolute -translate-x-1/2" style={{ left: pct(c2) }}>
          {c2 / 100}
        </span>
      </div>
    </div>
  )
}

/** 「第一档 · 再用 50.00 度进第二档（每度加 0.05 元）」 */
function tierLine(used: number, month: number) {
  const t = tierOf(used, month)
  if (t.toNext === null) return `${TIER_NAME[3]}（每度 ¥${(SZ_RESIDENT.prices[2] / 100).toFixed(3)}）`
  return `${TIER_NAME[t.tier]} · 再用 ${fmtKwh2(t.toNext)} 度进${TIER_NAME[t.tier + 1]}（每度加 ${TIER_UP[t.tier as 1 | 2]} 元）`
}

/** 预计到月底会到第几档 */
function projLine(projected: number | null, used: number, month: number, cost: number | null, tiered: boolean) {
  if (projected === null) return '暂无日均，无法预计'
  // 固定单价没有档位，不提「会进第几档」
  const a = tierOf(used, month).tier
  const b = tiered ? tierOf(projected, month).tier : a
  return `到月底约 ${fmtKwh(projected)} 度${cost !== null ? ` · ¥${fmtYuan(cost)}` : ''}${b > a ? ` · 会进${TIER_NAME[b]}` : ''}`
}

function UnitPills({ unit, setUnit }: { unit: UsageUnit; setUnit: (u: UsageUnit) => void }) {
  return (
    <div className="inline-flex rounded-full bg-card border border-line p-0.5">
      {(['day', 'week', 'month'] as const).map((u) => (
        <button key={u} type="button" className={`px-2.5 py-0.5 rounded-full text-xs ${unit === u ? 'bg-ink text-white' : 'text-muted'}`} onClick={() => setUnit(u)}>
          {u === 'day' ? '日' : u === 'week' ? '周' : '月'}
        </button>
      ))}
    </div>
  )
}

function useUnit(): [UsageUnit, (u: UsageUnit) => void] {
  const [raw, set] = usePersistedState<UsageUnit>('jz_power_usageUnit', 'day')
  return [raw === 'week' || raw === 'month' ? raw : 'day', set]
}

function DayCard({ label, used, cost, line }: { label: string; used: number | null; cost: number | null; line: string }) {
  return (
    <div className="card px-4 py-3 col-span-2">
      <div className="text-xs text-muted">{label}</div>
      <div className="num text-[34px] font-semibold leading-tight">
        {used === null ? '—' : fmtKwh2(used)}
        {used === null ? null : <span className="text-sm font-normal text-muted"> 度</span>}
        {cost !== null ? <span className="text-base font-normal text-muted"> · 约 ¥{fmtYuan(cost)}</span> : null}
      </div>
      {line ? <div className="text-xs text-muted num">{line}</div> : null}
    </div>
  )
}

function MonthCards({ used, cost, projected, projCost, month }: { used: number; cost: number | null; projected: number | null; projCost: number | null; month: number }) {
  return (
    <>
      <div className="card px-4 py-3">
        <div className="text-xs text-muted">{month}月已用</div>
        <div className="num text-[22px] font-semibold">
          {fmtKwh2(used)}
          <span className="text-xs font-normal text-muted"> 度</span>
        </div>
        <div className="text-xs text-muted num">{cost !== null ? `≈ ¥${fmtYuan(cost)}` : ' '}</div>
      </div>
      <div className="card px-4 py-3">
        <div className="text-xs text-muted">本月预计</div>
        <div className="num text-[22px] font-semibold">
          {projected === null ? '—' : fmtKwh(projected)}
          {projected === null ? null : <span className="text-xs font-normal text-muted"> 度</span>}
        </div>
        <div className="text-xs text-muted num">{projected === null ? '暂无日均' : projCost !== null ? `≈ ¥${fmtYuan(projCost)}` : ' '}</div>
      </div>
    </>
  )
}

const PRICE_HELP = (
  <HelpTip title="电费怎么算">
    <p>每块表各算各的：一块表一个月用了多少度，按深圳居民阶梯分段算钱，几块表再加起来。</p>
    <p>非夏季（11–4月）：200度以内每度0.663元，201–400度每度0.713元，400度以上每度0.963元。夏季（5–10月）分界是260度和600度。</p>
    <p>按自然月（1号到月底）估，供电局按抄表日算，和账单会差一点。「本月预计」= 已用 + 日均 × 最后记的那天之后到月底的天数。</p>
  </HelpTip>
)

const USAGE_HELP = (
  <HelpTip title="每天用了多少度">
    <p>空着的是那天没记。浅色的是还没记全的那一周、那个月。</p>
    <p>「日」里点一下柱子看数，再点一下改那天的数和备注。</p>
  </HelpTip>
)

function Empty() {
  return (
    <div className="text-center text-muted text-sm py-16 leading-relaxed">
      暂无记录。
      <br />
      点右上角「记一笔」，填这块表这一天用了几度。
    </div>
  )
}

/** 一格（一天 / 一周 / 一个月）里每块表的数 */
function colsOf(meters: Meter[], maps: ReadonlyMap<number, Map<string, number>>, rows: readonly MeterDay[], unit: UsageUnit, today: string, usageDays: number, usageSegs: number): UsageCol[] {
  const noteOf = (no: number, day: string) => rows.find((r) => r.meter === no && r.day === day)?.note ?? null
  const mapOf = (no: number) => maps.get(no) ?? new Map<string, number>()
  if (unit === 'day') {
    const start = addDays(today, -(usageDays - 1))
    const lists = meters.map((m) => daysRange(mapOf(m.no), start, today))
    return lists[0].map((d, i) => ({
      ...dayCol(d.date),
      parts: meters.map((m, k) => {
        const x = lists[k][i]
        return { used: x.coveredHours === 0 ? null : x.used, full: true, cost: dayCost(mapOf(m.no), m.pricing, d.date), note: noteOf(m.no, d.date) }
      }),
    }))
  }
  const lists = meters.map((m) => dayBuckets(mapOf(m.no), unit, today, usageSegs))
  const keys = [...new Set(lists.flatMap((l) => l.map((b) => b.from)))].sort()
  return keys.map((k) => {
    const bs = lists.map((l) => l.find((b) => b.from === k))
    const any = bs.find(Boolean)!
    return {
      ...(unit === 'week' ? weekCol(any.from, any.to) : monthCol(any.from)),
      parts: bs.map((b, i) => {
        const days = b?.days ?? []
        const map = mapOf(meters[i].no)
        const cost = days.length ? sumOf(days.map((d) => dayCost(map, meters[i].pricing, d))) : null
        const notes = days.map((d) => noteOf(meters[i].no, d)).filter(Boolean)
        return { used: b && b.coveredHours > 0 ? b.used : null, full: !!b && b.coveredHours >= b.spanHours, cost, note: notes.length ? notes.join('；') : null }
      }),
    }
  })
}

// ───────────────────────── 合计 ─────────────────────────

function TotalView({ meters, maps, rows, today, onOpen }: { meters: Meter[]; maps: ReadonlyMap<number, Map<string, number>>; rows: readonly MeterDay[]; today: string; onOpen: (no: number, day: string) => void }) {
  const prefs = useStore((s) => s.prefs)
  const avgDays = numPref(prefs, 'power.avgDays')
  const usageDays = numPref(prefs, 'power.usageDays')
  const usageSegs = numPref(prefs, 'power.usageSegs')
  const [unit, setUnit] = useUnit()
  const stats = useMemo(() => meters.map((m) => ({ m, map: maps.get(m.no) ?? new Map<string, number>(), s: monthStat(maps.get(m.no) ?? new Map(), m.pricing, today, avgDays) })), [meters, maps, today, avgDays])
  const cols = useMemo(() => colsOf(meters, maps, rows, unit, today, usageDays, usageSegs), [meters, maps, rows, unit, today, usageDays, usageSegs])
  const avg = unit === 'day' && stats.some((x) => x.s.avg !== null) ? sumOf(stats.map((x) => x.s.avg)) : null
  const opt = useMemo(() => usageOption(cols, meters, avg, meters.length > 1 ? `近${avgDays}天日均合计` : `近${avgDays}天日均`, unit === 'day' ? '再点一下改这天' : ''), [cols, meters, avg, avgDays, unit])

  const days = stats.map((x) => lastDay(x.map)).filter((d): d is string => d !== null)
  if (!days.length) return <Empty />
  // 第一张卡看最近有人记的那天；有的表那天还没记就写「没记」
  const day = days.sort().pop()!
  const vals = stats.map((x) => ({ x, v: x.map.get(day) ?? null, c: dayCost(x.map, x.m.pricing, day) }))
  const many = meters.length > 1
  const totalCost = sumOf(stats.map((x) => x.s.cost))
  // 没有日均的表（刚加、还没记）按已用算，不让合计整个空掉；没填电价的表不算钱
  const totalProj = stats.some((x) => x.s.projected !== null) ? sumOf(stats.map((x) => x.s.projCost ?? x.s.cost)) : null
  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <DayCard
          label={dayName(day, today)}
          used={sumOf(vals.map((v) => v.v))}
          cost={sumOf(vals.map((v) => v.c))}
          line={many ? vals.map((v) => `${v.x.m.name} ${v.v === null ? '没记' : `${fmtKwh2(v.v)} 度`}`).join(' · ') : stats[0].s.avg === null ? '' : `近${stats[0].s.avgDays}天日均 ${fmtKwh(stats[0].s.avg)} 度`}
        />
        <MonthCards
          used={stats.reduce((a, x) => a + x.s.used, 0)}
          cost={totalCost}
          projected={stats.every((x) => x.s.projected === null) ? null : sumOf(stats.map((x) => x.s.projected ?? x.s.used))}
          projCost={totalProj}
          month={stats[0].s.month}
        />
      </div>

      <div className="card p-4 mt-3">
        <div className="flex items-center justify-between">
          <span className="font-semibold">本月电费</span>
          <span className="flex items-center gap-2 text-[11px] text-muted">
            {isSummer(stats[0].s.month) ? '夏季（5–10月）' : '非夏季（11–4月）'}
            {PRICE_HELP}
          </span>
        </div>
        {stats.map((x) => (
          <div key={x.m.no} className="py-2.5 border-b border-line last:border-0">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[14px]">
                {many ? <span style={{ color: x.m.color }}>● </span> : null}
                {x.m.name}
                <span className="text-[12px] text-muted num"> 已用 {fmtKwh2(x.s.used)} 度</span>
              </span>
              <span className="num text-[15px] font-semibold">{yuan(x.s.cost) || <span className="text-xs text-muted font-normal">未填电价</span>}</span>
            </div>
            {x.m.pricing.kind === 'sz' ? (
              <>
                <div className="text-[11.5px] text-muted mt-0.5">{tierLine(x.s.used, x.s.month)}</div>
                <TierBar used={x.s.used} projected={x.s.projected} month={x.s.month} color={x.m.color} />
              </>
            ) : (
              <div className="text-[11.5px] text-muted mt-0.5">固定单价{x.m.pricing.price ? ` ¥${x.m.pricing.price}/度` : ''}</div>
            )}
            <div className="text-[11.5px] text-muted num">{projLine(x.s.projected, x.s.used, x.s.month, x.s.projCost, x.m.pricing.kind === 'sz')}</div>
          </div>
        ))}
        {many ? (
          <div className="flex items-baseline justify-between pt-2.5 border-t border-line">
            <span className="text-[14px] font-semibold">合计</span>
            <span className="num text-right">
              <span className="text-[17px] font-semibold">{yuan(totalCost) || '—'}</span>
              {totalProj !== null ? <span className="block text-[11.5px] text-muted">到月底约 {yuan(totalProj)}</span> : null}
            </span>
          </div>
        ) : null}
      </div>

      <div className="card p-4 mt-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">每天用了多少度</span>
          <UnitPills unit={unit} setUnit={setUnit} />
        </div>
        <div className="flex items-center gap-3 text-[11px] text-muted mt-1 mb-1">
          {usageWindowLabel(unit, usageDays, usageSegs)}
          {many
            ? meters.map((m) => (
                <span key={m.no}>
                  <span style={{ color: m.color }}>■</span> {m.name}
                </span>
              ))
            : USAGE_HELP}
        </div>
        <Suspense fallback={<div style={{ height: 180 }} />}>
          <Chart option={opt} height={180} onAxisClick={unit === 'day' && !many ? (i) => cols[i] && onOpen(meters[0].no, cols[i].key) : undefined} />
        </Suspense>
      </div>

      <DayList meters={meters} maps={maps} rows={rows} today={today} onOpen={onOpen} />
    </>
  )
}

/** 最近的记录：一行 = 一块表记了的一天（只列记了的：漏记了就当没有） */
function DayList({ meters, maps, rows, today, onOpen, one }: { meters: Meter[]; maps: ReadonlyMap<number, Map<string, number>>; rows: readonly MeterDay[]; today: string; onOpen: (no: number, day: string) => void; one?: boolean }) {
  const [showAll, setShowAll] = useState(false)
  const list = useMemo(() => {
    const out: { m: Meter; day: string; v: number; c: number | null; note: string | null }[] = []
    for (const m of meters) {
      const map = maps.get(m.no) ?? new Map<string, number>()
      for (const [d, v] of map) out.push({ m, day: d, v, c: dayCost(map, m.pricing, d), note: rows.find((r) => r.meter === m.no && r.day === d)?.note ?? null })
    }
    return out.sort((a, b) => (a.day === b.day ? meters.indexOf(a.m) - meters.indexOf(b.m) : a.day < b.day ? 1 : -1))
  }, [meters, maps, rows])
  const many = !one && meters.length > 1
  const shown = showAll ? list : list.slice(0, LIST_FIRST * (many ? 2 : 1))
  return (
    <div className="card px-4 pt-3 pb-1 mt-3">
      <div className="flex items-baseline justify-between mb-1">
        <span className="font-semibold">最近的记录</span>
        <span className="text-[11px] text-muted">点一下编辑</span>
      </div>
      {shown.map((r) => (
        <button key={`${r.m.no}:${r.day}`} type="button" className="w-full flex justify-between items-center gap-2 py-2.5 border-t border-line first-of-type:border-0 text-left" onClick={() => onOpen(r.m.no, r.day)}>
          <span className="num text-[14px] min-w-0">
            {many ? (
              <span className="text-[11px] px-1.5 py-px rounded mr-1.5" style={{ color: r.m.color, background: `${r.m.color}1a` }}>
                {r.m.name}
              </span>
            ) : null}
            {dayName(r.day, today)}
            {daysBetween(r.day, today) <= 2 ? <span className="text-muted text-[12px]"> {fmtDateZh(r.day)}</span> : null}
            {r.note ? <span className="block text-[11.5px] text-muted truncate">{r.note}</span> : null}
          </span>
          <span className="text-right num shrink-0">
            <span className="text-[15px]" style={{ color: 'var(--color-balance)' }}>{fmtKwh2(r.v)} 度</span>
            {r.c !== null ? <span className="text-[12px] text-muted"> · ¥{fmtYuan(r.c)}</span> : null}
          </span>
        </button>
      ))}
      {list.length > shown.length || showAll ? (
        <button type="button" className="w-full text-center text-xs text-brand-ink py-2.5 border-t border-line" onClick={() => setShowAll(!showAll)}>
          {showAll ? '收起' : `查看全部 ${list.length} 条`}
        </button>
      ) : null}
    </div>
  )
}

// ───────────────────────── 单块表 ─────────────────────────

function MeterView({ meter, map, rows, today, onOpen }: { meter: Meter; map: Map<string, number>; rows: readonly MeterDay[]; today: string; onOpen: (day: string) => void }) {
  const prefs = useStore((s) => s.prefs)
  const avgDays = numPref(prefs, 'power.avgDays')
  const weekdayWeeks = numPref(prefs, 'power.weekdayWeeks')
  const usageDays = numPref(prefs, 'power.usageDays')
  const usageSegs = numPref(prefs, 'power.usageSegs')
  const [unit, setUnit] = useUnit()
  const st = useMemo(() => monthStat(map, meter.pricing, today, avgDays), [map, meter.pricing, today, avgDays])
  const one = useMemo(() => [meter], [meter])
  const maps = useMemo(() => new Map([[meter.no, map]]), [meter.no, map])
  const cols = useMemo(() => colsOf(one, maps, rows, unit, today, usageDays, usageSegs), [one, maps, rows, unit, today, usageDays, usageSegs])
  const bucketAvg = useMemo(() => (unit === 'day' ? null : bucketAverage(dayBuckets(map, unit, today, usageSegs))), [map, unit, today, usageSegs])
  const avg = unit === 'day' ? st.avg : bucketAvg
  const avgName = unit === 'day' ? `近${st.avgDays}天日均` : unit === 'week' ? '周均' : '月均'
  const opt = useMemo(() => usageOption(cols, one, avg, avgName, unit === 'day' ? '再点一下改这天' : ''), [cols, one, avg, avgName, unit])
  const wdays = useMemo(() => dayWeekdays(map, today, weekdayWeeks), [map, today, weekdayWeeks])
  const topDays = useMemo(() => peakWeekdays(wdays), [wdays])
  const wdAny = wdays.some((x) => x.perDay !== null)
  const wdFull = wdays.every((x) => x.perDay !== null)
  const wdLead = weekdayLead(wdays, topDays)
  const wdTopAvg = topDays.length ? wdays.filter((x) => topDays.includes(x.dow)).reduce((n, x) => n + (x.perDay ?? 0), 0) / topDays.length : null
  const wdSpread = spreadOf(wdays.map((x) => x.perDay))
  const wdMinDays = Math.min(...wdays.filter((x) => x.perDay !== null).map((x) => x.days))
  const day = lastDay(map)
  if (!day) return <Empty />
  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <DayCard label={dayName(day, today)} used={map.get(day) ?? null} cost={dayCost(map, meter.pricing, day)} line={st.avg === null ? '' : `近${st.avgDays}天日均 ${fmtKwh(st.avg)} 度`} />
        <MonthCards used={st.used} cost={st.cost} projected={st.projected} projCost={st.projCost} month={st.month} />
      </div>

      {meter.pricing.kind === 'sz' ? (
        <div className="card px-4 py-3 mt-3">
          <div className="flex items-baseline justify-between">
            <span className="font-semibold">本月阶梯</span>
            <span className="flex items-center gap-2 text-[11px] text-muted">
              {isSummer(st.month) ? '夏季（5–10月）' : '非夏季（11–4月）'}
              {PRICE_HELP}
            </span>
          </div>
          <div className="text-[12.5px] mt-1">{tierLine(st.used, st.month)}</div>
          <TierBar used={st.used} projected={st.projected} month={st.month} color={meter.color} />
          <div className="text-[11.5px] text-muted num">{projLine(st.projected, st.used, st.month, st.projCost, true)}</div>
        </div>
      ) : null}

      <div className="card p-4 mt-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold">每天用了多少度</span>
          <UnitPills unit={unit} setUnit={setUnit} />
        </div>
        <div className="flex items-center gap-2 text-[11px] text-muted mt-1 mb-1">
          {usageWindowLabel(unit, usageDays, usageSegs)}
          {USAGE_HELP}
        </div>
        <Suspense fallback={<div style={{ height: 180 }} />}>
          <Chart option={opt} height={180} onAxisClick={unit === 'day' ? (i) => cols[i] && onOpen(cols[i].key) : undefined} />
        </Suspense>
      </div>

      <div className="card p-4 mt-3">
        <div className="flex items-baseline justify-between mb-1">
          <span className="font-semibold">一周里哪天最费电</span>
          <span className="text-[11px] text-muted">{weeksWindowLabel(weekdayWeeks)} · 平均每天几度</span>
        </div>
        {wdAny ? (
          <Suspense fallback={<div style={{ height: 170 }} />}>
            <Chart option={weekdayOption(wdays)} height={170} />
          </Suspense>
        ) : (
          <div className="text-sm text-muted py-8 text-center">暂无数据</div>
        )}
        <div className="text-[11px] text-muted leading-relaxed mt-1">
          {topDays.length && wdTopAvg !== null
            ? `${topDays.map((x) => WEEKDAY_NAMES[x - 1]).join('、')}最费电（深色那${topDays.length > 1 ? '几' : ''}根）：平均每天 ${fmtKwh(wdTopAvg)} 度${wdLead === null ? '' : `，比其他天多 ${Math.round(wdLead * 100)}%`}。`
            : wdFull
              ? wdSpread !== null && wdSpread > 1.2
                ? '高低有差别，但没有哪天特别突出。'
                : '一周七天差不多，没有哪天特别费电。'
              : ''}
          {!wdFull && wdAny ? '还没记满一周，先看个大概。' : wdAny && wdMinDays < 3 ? `每个星期几才 ${wdMinDays} 天，先看个大概。` : ''}
        </div>
      </div>

      <DayList meters={one} maps={maps} rows={rows} today={today} onOpen={(_no, d) => onOpen(d)} one />
    </>
  )
}

// ───────────────────────── 记一笔 / 改一天 ─────────────────────────

/** 选哪块表、哪一天（默认上次记到的后一天），填这天用了几度，备注选填。同一块表同一天再记 = 改 */
function EntrySheet({
  meters,
  rows,
  maps,
  initial,
  today,
  onClose,
  onSaved,
}: {
  meters: Meter[]
  rows: readonly MeterDay[]
  maps: ReadonlyMap<number, Map<string, number>>
  initial: { meter: number; day: string }
  today: string
  onClose: () => void
  onSaved: (no: number) => void
}) {
  const saveMeterDay = useStore((s) => s.saveMeterDay)
  const removeMeterDay = useStore((s) => s.removeMeterDay)
  const prefs = useStore((s) => s.prefs)
  const avgDays = numPref(prefs, 'power.avgDays')
  const rowOf = (no: number, d: string) => rows.find((r) => r.id === dayIdFor(no, d)) ?? null
  const [no, setNo] = useState(initial.meter)
  const [day, setDay] = useState(initial.day)
  const had = rowOf(no, day)
  const [text, setText] = useState(had ? String(had.centi_kwh / 100) : '')
  const [note, setNote] = useState(had?.note ?? '')
  const [busy, setBusy] = useState(false)
  // 换了表或日子：框里换成那天已经记的数
  const pick = (m: number, d: string) => {
    setNo(m)
    setDay(d)
    const r = rowOf(m, d)
    setText(r ? String(r.centi_kwh / 100) : '')
    setNote(r?.note ?? '')
  }
  const meter = meters.find((m) => m.no === no) ?? meters[0]
  const map = maps.get(no) ?? new Map<string, number>()
  const t = text.trim()
  const centi = parseKwh(t)
  const avg = monthStat(map, meter.pricing, today, avgDays).avg
  const doubt = centi !== null && avg !== null && avg > 0 && centi > avg * DOUBT_TIMES
  // 记上之后：这一天多少钱、这个月累计到第几档
  const after = new Map(map)
  if (centi !== null) after.set(day, centi)
  const cost = centi === null ? null : dayCost(after, meter.pricing, day)
  const month = Number(day.slice(5, 7))
  const monthUsed = [...after].filter(([d]) => d.slice(0, 7) === day.slice(0, 7)).reduce((a, [, v]) => a + v, 0)
  const v = note.trim()
  const tooLong = [...v].length > NOTE_MAX
  const ok = centi !== null && !tooLong && !busy

  async function save() {
    if (centi === null || !ok) return
    setBusy(true)
    try {
      const done = await saveMeterDay({ id: dayIdFor(no, day), meter: no, day, centi_kwh: centi, note: v || null, created_at: had?.created_at ?? nowIso() })
      if (done) onSaved(no)
    } finally {
      setBusy(false)
    }
  }
  async function remove() {
    if (!had || busy || !window.confirm(`删除${meters.length > 1 ? meter.name : ''}${fmtDateZh(day)}的记录？`)) return
    setBusy(true)
    try {
      if (await removeMeterDay(had.id)) onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    // 保存中点外面关不掉：网慢时关掉重记，会以为没存上（和原来记读数那个弹层一样，用户 2026-10-25）
    <Sheet open onClose={busy ? () => {} : onClose} title={`${meters.length > 1 ? meter.name : '这天'}用了几度`}>
      {meters.length > 1 ? (
        <div className="flex justify-center gap-1.5 mt-1">
          {meters.map((m) => (
            <button key={m.no} type="button" className={`chip ${no === m.no ? 'on' : ''}`} style={{ padding: '4px 14px', fontSize: 13 }} onClick={() => pick(m.no, day)}>
              {m.name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex items-center justify-center gap-1.5 mt-3">
        {[2, 1, 0].map((n) => {
          const d = addDays(today, -n)
          return (
            <button key={n} type="button" className={`chip ${day === d ? 'on' : ''}`} style={{ padding: '4px 12px', fontSize: 13 }} onClick={() => pick(no, d)}>
              {dayName(d, today)}
            </button>
          )
        })}
        <input type="date" aria-label="选择日期" className="bg-bg rounded-lg px-2 py-1 text-[13px] num" value={day} max={today} onChange={(e) => e.target.value && e.target.value <= today && pick(no, e.target.value)} />
      </div>
      <div className="flex items-baseline justify-center gap-1.5 mt-4">
        <input autoFocus inputMode="decimal" aria-label="用了几度" className="num text-[34px] font-semibold text-center bg-transparent outline-none w-40 border-b border-line" placeholder="0" value={text} onChange={(e) => setText(e.target.value)} />
        <span className="text-sm text-muted">度</span>
      </div>
      <div className="mt-3 rounded-xl px-3 py-2.5 text-[12.5px] leading-relaxed min-h-[52px] bg-bg">
        {centi === null ? (
          <span className="text-muted">{t ? '请输入数字，最多两位小数' : had ? '' : '填南网App上这一天的用电量'}</span>
        ) : (
          <>
            <b className="text-[14px]" style={{ color: 'var(--color-balance)' }}>这天约 {yuan(cost) || '—'}</b>
            <span className="text-muted">
              {' '}
              · 记上后{month}月共 {fmtKwh2(monthUsed)} 度{meter.pricing.kind === 'sz' ? `，${TIER_NAME[tierOf(monthUsed, month).tier]}` : ''}
            </span>
            {doubt ? (
              <>
                <br />
                <span className="text-expense">比日均（{fmtKwh(avg!)} 度）多了好几倍，是不是填成了电表读数？</span>
              </>
            ) : null}
          </>
        )}
        {had ? (
          <>
            {centi !== null ? <br /> : null}
            <span className="text-muted">
              这天已记 {fmtKwh2(had.centi_kwh)} 度{centi !== null && centi !== had.centi_kwh ? '，保存后改成新的数' : ''}
            </span>
          </>
        ) : null}
      </div>
      <input className="w-full mt-3 px-3 py-2 rounded-xl border border-line bg-bg text-[14px] outline-none" placeholder="备注（选填）" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="flex flex-wrap gap-1.5 mt-2">
        {NOTE_SUGGESTIONS.map((s) => (
          <button key={s} type="button" className="chip text-xs" style={{ padding: '3px 9px' }} onClick={() => setNote(s)}>
            {s}
          </button>
        ))}
      </div>
      {tooLong ? <div className="text-xs text-expense mt-2">备注最多{NOTE_MAX}个字</div> : null}
      <div className="flex gap-2 mt-4">
        {had ? (
          <button type="button" disabled={busy} className="flex-1 chip text-center text-expense" onClick={() => void remove()}>
            删除
          </button>
        ) : null}
        <button type="button" disabled={!ok} className={`flex-[2] py-3 rounded-xl font-semibold ${ok ? 'bg-brand text-on-brand' : 'bg-bg text-muted'}`} onClick={() => void save()}>
          {busy ? '保存中…' : doubt ? '照样保存' : '保存'}
        </button>
      </div>
    </Sheet>
  )
}

// ───────────────────────── 电表和计价 ─────────────────────────

/** 电表名字、计价方式；加表、删表（记过的表不能删：那几天的记录还在）。存在参数 power.meters 里 */
function SetupSheet({ meters, rows, onClose }: { meters: Meter[]; rows: readonly MeterDay[]; onClose: () => void }) {
  const savePref = useStore((s) => s.savePref)
  const [draft, setDraft] = useState<Meter[]>(meters)
  const [priceText, setPriceText] = useState<Record<number, string>>(() => Object.fromEntries(meters.map((m) => [m.no, m.pricing.kind === 'flat' && m.pricing.price ? String(m.pricing.price) : ''])))
  const [busy, setBusy] = useState(false)
  const set = (no: number, patch: Partial<Meter>) => setDraft((d) => d.map((m) => (m.no === no ? { ...m, ...patch } : m)))
  const count = (no: number) => rows.filter((r) => r.meter === no).length
  const priceOf = (no: number): number | null | undefined => {
    const t = (priceText[no] ?? '').trim()
    if (!t) return null
    const v = Number(t)
    return /^\d{1,2}(\.\d{1,4})?$/.test(t) && v > 0 ? v : undefined
  }
  const names = draft.map((m) => m.name.trim())
  const valid = names.every((n) => n && [...n].length <= METER_NAME_MAX) && new Set(names).size === names.length && draft.every((m) => m.pricing.kind === 'sz' || priceOf(m.no) !== undefined)

  async function save() {
    if (!valid || busy) return
    setBusy(true)
    try {
      const out = draft.map((m) => ({ no: m.no, name: m.name.trim(), pricing: m.pricing.kind === 'sz' ? m.pricing : { kind: 'flat' as const, price: priceOf(m.no) ?? null } }))
      if (await savePref(prefRow(METERS_PREF.id, METERS_PREF.key, serializeMeters(out), nowIso()))) onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet
      open
      onClose={busy ? () => {} : onClose}
      title="电表和计价"
      footer={
        <button type="button" disabled={!valid || busy} className={`w-full py-3 rounded-xl font-semibold ${valid && !busy ? 'bg-brand text-on-brand' : 'bg-bg text-muted'}`} onClick={() => void save()}>
          {busy ? '保存中…' : '保存'}
        </button>
      }
    >
      {draft.map((m, i) => (
        <div key={m.no} className="py-3 border-b border-line">
          <div className="flex items-center gap-2">
            <span style={{ color: meterColor(i) }}>●</span>
            <input className="flex-1 min-w-0 rounded-lg border border-line px-2.5 py-1.5 text-[15px]" maxLength={METER_NAME_MAX} value={m.name} onChange={(e) => set(m.no, { name: e.target.value })} aria-label="电表名称" />
            {draft.length > 1 && count(m.no) === 0 ? (
              <button type="button" className="text-xs text-expense px-1" onClick={() => setDraft((d) => d.filter((x) => x.no !== m.no))}>
                删除
              </button>
            ) : (
              <span className="text-[11px] text-muted num shrink-0">已记{count(m.no)}天</span>
            )}
          </div>
          <div className="flex items-center justify-between mt-2.5">
            <span className="text-[13px] text-muted">计价</span>
            <div className="inline-flex rounded-full bg-card border border-line p-0.5">
              {(
                [
                  ['sz', '深圳居民阶梯'],
                  ['flat', '固定单价'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`px-3 py-0.5 rounded-full text-xs ${m.pricing.kind === k ? 'bg-ink text-white' : 'text-muted'}`}
                  onClick={() => set(m.no, { pricing: k === 'sz' ? { kind: 'sz' } : { kind: 'flat', price: null } })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {m.pricing.kind === 'flat' ? (
            <div className="flex items-center justify-end gap-1.5 mt-2 text-[13px]">
              {priceOf(m.no) === undefined ? <span className="text-[11px] text-expense mr-auto">电价格式有误</span> : null}
              <span className="text-muted">每度</span>
              <input inputMode="decimal" aria-label="每度几元" className="w-20 rounded-lg border border-line px-2 py-1 text-right num" placeholder="选填" value={priceText[m.no] ?? ''} onChange={(e) => setPriceText((p) => ({ ...p, [m.no]: e.target.value }))} />
              <span className="text-muted">元</span>
            </div>
          ) : (
            <div className="mt-2 rounded-xl bg-bg px-3 py-2 text-[11.5px] text-muted leading-relaxed num">
              <div className="grid grid-cols-[3.5em_1fr_1fr_4.5em] gap-x-2">
                <span />
                <span>11–4月</span>
                <span>5–10月</span>
                <span className="text-right">每度</span>
                <span>第一档</span>
                <span>0–200度</span>
                <span>0–260度</span>
                <span className="text-right">¥0.663</span>
                <span>第二档</span>
                <span>201–400度</span>
                <span>261–600度</span>
                <span className="text-right">¥0.713</span>
                <span>第三档</span>
                <span>400度以上</span>
                <span>600度以上</span>
                <span className="text-right">¥0.963</span>
              </div>
            </div>
          )}
        </div>
      ))}
      {new Set(names).size !== names.length ? <div className="text-xs text-expense mt-2">电表名称不能重复</div> : null}
      {draft.length < METER_MAX ? (
        <button
          type="button"
          className="w-full text-center text-sm text-brand-ink py-3"
          onClick={() =>
            setDraft((d) => {
              const nextNo = nextMeterNo(d, rows.map((r) => r.meter))
              return [...d, { no: nextNo, name: `电表${d.length + 1}`, pricing: { kind: 'sz' }, color: meterColor(d.length) }]
            })
          }
        >
          ＋ 添加电表
        </button>
      ) : null}
    </Sheet>
  )
}
