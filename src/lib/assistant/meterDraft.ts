// 用电卡片（2026-12-11 起按天记，原来是电表读数）：「A室昨天用了9.17度」→ 一张卡片：哪块表、哪天、几度。
// 和记账卡片一样先确认再存。规矩照用电页「这天用了几度」弹层（pages/Power.tsx 的 EntrySheet）：
// 一块表一天一行，id 由「表 + 日期」推出（powerDays.dayIdFor），同一天再记 = 改成新的数；
// 没说日期 = 昨天（南网 App 第二天才出数）；日期不能晚于今天；比日均多 DOUBT_TIMES 倍提醒是不是填成了电表读数。纯函数。
import type { DraftStatus } from './drafts'
import { addDays } from '../date'
import { fmtKwh } from '../meter'
import { DOUBT_TIMES, dayIdFor, dayMap, monthStat, parseKwh, type MeterSpec } from '../powerDays'
import type { MeterDay } from '../../types'

export interface MeterInput {
  /** 改一张还没确认的用电卡片时，AI 填它的代号（m3）；新的就是空串 */
  id: string
  /** 电表名，AI 原样抄用户说的（「A室」）；没说是空串 */
  meter: string
  /** 几度，原样留着，校验在 makeMeterDraft（powerDays.parseKwh） */
  kwh: string
  /** YYYY-MM-DD 或空串 */
  date: string
}

export interface MeterDraft {
  /** 对话里的代号（m1、m2…），AI 改卡片时用它指名；和记账卡片的 d1、d2 共用一个计数 */
  key: string
  /** 哪块表（MeterSpec.no）；表名对不上、多块表又没说哪块 = null，卡片上让用户点选 */
  meter: number | null
  /** 哪天，YYYY-MM-DD */
  day: string
  /** 整数 0.01 度；度数不对是 null */
  centi: number | null
  status: DraftStatus
}

const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '')

/**
 * 用户说的表名 → 哪块表。名字一样（不分全角半角、大小写、空格）就是它；
 * 不一样时，只有一块表的名字和它互相包含（「A」「A室电表」→「A室」）才算；
 * 没说表名：只有一块表就是它，多块表 = null（让用户选）
 */
export function resolveMeter(name: string, meters: readonly MeterSpec[]): number | null {
  const n = norm(name)
  if (!n) return meters.length === 1 ? meters[0].no : null
  const exact = meters.filter((m) => norm(m.name) === n)
  if (exact.length === 1) return exact[0].no
  const loose = meters.filter((m) => {
    const k = norm(m.name)
    return k.includes(n) || n.includes(k)
  })
  return loose.length === 1 ? loose[0].no : null
}

export function makeMeterDraft(input: MeterInput, meters: readonly MeterSpec[], key: string, todayYmd: string): MeterDraft {
  return { key, meter: resolveMeter(input.meter, meters), day: input.date || addDays(todayYmd, -1), centi: parseKwh(input.kwh), status: 'pending' }
}

/** 存进去的那一行的 id：由表和日期推出（建卡时就定了；用户在卡片上换表、换日子，跟着换成那一天那一行） */
export const meterDayId = (m: Pick<MeterDraft, 'meter' | 'day'>): string | null => (m.meter === null ? null : dayIdFor(m.meter, m.day))

/** 能不能存；不能就说为什么（显示在卡片上，「记上」灰着） */
export function meterProblem(m: Pick<MeterDraft, 'meter' | 'day' | 'centi'>, meters: readonly MeterSpec[], todayYmd: string): string | null {
  if (m.meter === null || !meters.some((x) => x.no === m.meter)) return '请选择电表'
  if (m.centi === null) return '度数有误，请修改'
  if (m.day > todayYmd) return '日期不能晚于今天'
  return null
}

/** 这块表这天已经记过的那一行（没有 = null） */
export function meterExisting(m: Pick<MeterDraft, 'meter' | 'day'>, rows: readonly MeterDay[]): MeterDay | null {
  const id = meterDayId(m)
  return id === null ? null : rows.find((r) => r.id === id) ?? null
}

/**
 * 比这块表近 avgDays 天日均多 DOUBT_TIMES 倍：多半是把电表读数填进来了。有就返回提醒的话（照样能存，按钮改「照样记上」，
 * 「这几笔都记上」不带它）。日均不算这一天自己已经记的数：原来那个数可能就是填错的读数。
 */
export function meterDoubt(m: Pick<MeterDraft, 'meter' | 'day' | 'centi'>, rows: readonly MeterDay[], meters: readonly MeterSpec[], todayYmd: string, avgDays: number): string {
  const spec = meters.find((x) => x.no === m.meter)
  if (!spec || m.centi === null) return ''
  const map = dayMap(rows, spec.no)
  map.delete(m.day)
  const avg = monthStat(map, spec.pricing, todayYmd, avgDays).avg
  return avg !== null && avg > 0 && m.centi > avg * DOUBT_TIMES ? `比日均（${fmtKwh(avg)}度）多了好几倍，是不是填成了电表读数？` : ''
}

/** 点「记上」写进去的那一行：这天已经记过的，留着原来的录入时间和备注，只换度数 */
export function meterDayRow(m: MeterDraft, rows: readonly MeterDay[], nowIso: string): MeterDay | null {
  const id = meterDayId(m)
  if (id === null || m.meter === null || m.centi === null) return null
  const had = rows.find((r) => r.id === id)
  return { id, meter: m.meter, day: m.day, centi_kwh: m.centi, note: had?.note ?? null, created_at: had?.created_at ?? nowIso }
}
