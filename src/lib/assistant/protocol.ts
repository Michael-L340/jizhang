// 和 AI 之间的「协议」：AI 回的 JSON 一律当成不可信的输入，在这里逐个字段校验，只留白名单里的动作。纯函数。
// AI 每次回一个 JSON：要么 look（要查什么，App 查好再发给它，可以来回几轮），要么 reply + actions（回答、出卡片）。
// 2026-12-16 起（用户：「让 AI 有较大权限读取数据，不要限制它的思维」）；之前是固定两步，第二步看不到用户问了什么。

export interface DraftInput {
  kind: 'expense' | 'income' | 'transfer'
  offset: boolean
  parent: string
  child: string
  /** 元，原样留着，校验在 drafts.ts（parseAiYuan） */
  amount: unknown
  account: string
  toAccount: string
  installments: number
  date: string
  note: string
  /** 储值：'use' = 扣储值（「摊销」「抵扣」「扣卡」），'charge' = 充值、预存；空串 = 普通的 */
  prepaid?: 'use' | 'charge' | ''
  /** 扣储值时用户点名的那笔储值（原样抄），没点名空串 */
  card?: string
  /** 充值到账一共多少（元，原样留着；送的算在里面），没送 = null */
  face?: unknown
}

import { LIST_MAX, SUM_BY, type Look, type LookFilter, type SumBy } from './lookup'
import type { MeterInput } from './meterDraft'

export interface QueryInput {
  kind: 'expense' | 'income'
  parent: string
  child: string
  keyword: string
  from: string
  to: string
  chart: boolean
}

export type Action =
  | { op: 'new'; draft: DraftInput }
  | { op: 'replace'; id: string; draft: DraftInput }
  | { op: 'query'; q: QueryInput }
  | { op: 'oneoff'; from: string; to: string }
  | { op: 'ask'; options: string[] }
  | { op: 'meter'; m: MeterInput }

export interface Intent {
  reply: string
  actions: Action[]
  /** 回答里提到的几笔的代号（查明细时给它的 r1、r2…），最多 3 个 */
  refs: string[]
  /** 还要查的；非空 = 这一轮先不回答 */
  looks: Look[]
}

const str = (v: unknown, max = 40): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const isYmd = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s

/**
 * 宽松地从 AI 的回复里拿出一个 JSON 对象：整段是 JSON；或者 ```json 围起来的那段；或者第一个 { 到最后一个 }。
 * 空白、截断、不是对象 → null（调用方显示「没听明白」，不要从半截里捞东西）
 */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const t = text.trim()
  if (!t) return null
  const tries = [t]
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fence) tries.push(fence[1])
  const a = t.indexOf('{')
  const b = t.lastIndexOf('}')
  if (a >= 0 && b > a) tries.push(t.slice(a, b + 1))
  for (const s of tries) {
    try {
      const v = JSON.parse(s)
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
    } catch {
      /* 试下一种 */
    }
  }
  return null
}

function draftInput(o: Record<string, unknown>): DraftInput | null {
  const kind = o.kind === 'income' || o.kind === 'transfer' ? o.kind : o.kind === 'expense' ? 'expense' : null
  if (!kind) return null // 校准、未知类型：助手不做
  const inst = Math.round(Number(o.installments))
  return {
    kind,
    offset: kind !== 'transfer' && o.offset === true,
    parent: str(o.parent),
    child: str(o.child),
    amount: o.amount,
    account: str(o.account),
    toAccount: kind === 'transfer' ? str(o.to_account) : '',
    installments: Number.isFinite(inst) && inst >= 1 && inst <= 60 ? inst : 1,
    date: isYmd(str(o.date, 10)) ? str(o.date, 10) : '',
    note: str(o.note, 40),
    prepaid: kind !== 'transfer' && (o.prepaid === 'use' || o.prepaid === 'charge') ? o.prepaid : '',
    card: kind !== 'transfer' && o.prepaid === 'use' ? str(o.card) : '',
    face: kind !== 'transfer' && o.prepaid === 'charge' ? o.face : null,
  }
}

/** 用电（按天）：度数只留数字和小数点（AI 可能写成 9.17、"9.17度"、"1,234.5"），真正的校验在 powerDays.parseKwh */
function meterInput(o: Record<string, unknown>): MeterInput | null {
  const raw = typeof o.kwh === 'number' && Number.isFinite(o.kwh) ? String(o.kwh) : str(o.kwh, 20)
  const kwh = raw.replace(/[,，\s]/g, '').replace(/(千瓦时|kwh|度)$/i, '')
  if (!kwh) return null
  const date = str(o.date, 10)
  const id = str(o.id, 4)
  return { id: /^m\d{1,3}$/.test(id) ? id : '', meter: str(o.meter, 12), kwh, date: isYmd(date) ? date : '' }
}

function queryInput(o: Record<string, unknown>, todayYmd: string): QueryInput | null {
  let from = str(o.from, 10)
  let to = str(o.to, 10)
  if (!isYmd(from) || !isYmd(to)) return null
  if (from > to) [from, to] = [to, from]
  if (to > todayYmd) to = todayYmd
  if (from > to) from = to
  return { kind: o.kind === 'income' ? 'income' : 'expense', parent: str(o.parent), child: str(o.child), keyword: str(o.keyword, 20), from, to, chart: o.chart === true }
}

const LOOKS_MAX = 6
const yuanOrNull = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v.replace(/,/g, '')) : NaN
  return Number.isFinite(n) && n >= 0 ? n : null
}

function lookInput(o: Record<string, unknown>, todayYmd: string): Look | null {
  const range = queryInput(o, todayYmd)
  switch (o.do) {
    case 'calc':
      return str(o.expr, 200) ? { do: 'calc', expr: str(o.expr, 200) } : null
    case 'balance':
      return { do: 'balance', on: isYmd(str(o.on, 10)) ? str(o.on, 10) : '' }
    case 'credit':
      return { do: 'credit', account: str(o.account) }
    case 'prepaid':
      return { do: 'prepaid' }
    case 'power':
    case 'oneoff':
      return range ? { do: o.do, from: range.from, to: range.to } : null
    case 'sum':
    case 'list': {
      if (!range) return null
      const f: LookFilter = {
        kind: o.kind === 'income' || o.kind === 'transfer' ? o.kind : 'expense', from: range.from, to: range.to,
        cats: (Array.isArray(o.cats) ? o.cats : typeof o.cats === 'string' ? [o.cats] : []).map((x) => str(x)).filter(Boolean).slice(0, 12),
        keyword: str(o.keyword, 20), account: str(o.account), min: yuanOrNull(o.min), max: yuanOrNull(o.max),
      }
      if (o.do === 'sum') return { do: 'sum', by: (SUM_BY as readonly unknown[]).includes(o.by) ? (o.by as SumBy) : '', ...f }
      const n = Math.round(Number(o.limit))
      return { do: 'list', sort: o.sort === 'date' ? 'date' : 'amount', limit: n >= 1 ? Math.min(n, LIST_MAX) : 15, ...f }
    }
    default:
      return null
  }
}

/** AI 的一次回复。reply、actions、look 至少有一样；动作最多 8 个、一轮最多查 6 项，不认识的、字段不对的直接丢掉 */
export function parseIntent(text: string, todayYmd: string): Intent | null {
  const o = parseJsonObject(text)
  if (!o) return null
  const reply = str(o.reply, 1500)
  const actions: Action[] = []
  const list = Array.isArray(o.actions) ? o.actions.slice(0, 8) : []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const a = raw as Record<string, unknown>
    if (a.op === 'new' || a.op === 'replace') {
      const d = draftInput(a)
      if (!d) continue
      if (a.op === 'new') actions.push({ op: 'new', draft: d })
      else if (str(a.id)) actions.push({ op: 'replace', id: str(a.id), draft: d })
    } else if (a.op === 'query') {
      const q = queryInput(a, todayYmd)
      if (q) actions.push({ op: 'query', q })
    } else if (a.op === 'oneoff') {
      const q = queryInput({ ...a, kind: 'expense' }, todayYmd)
      if (q) actions.push({ op: 'oneoff', from: q.from, to: q.to })
    } else if (a.op === 'meter') {
      const m = meterInput(a)
      if (m) actions.push({ op: 'meter', m })
    } else if (a.op === 'ask' && Array.isArray(a.options)) {
      const options = a.options.map((x) => str(x, 30)).filter(Boolean).slice(0, 4)
      if (options.length) actions.push({ op: 'ask', options })
    }
  }
  const looks = (Array.isArray(o.look) ? o.look : []).slice(0, LOOKS_MAX).flatMap((x): Look[] => {
    const l = x && typeof x === 'object' ? lookInput(x as Record<string, unknown>, todayYmd) : null
    return l ? [l] : []
  })
  const refs = Array.isArray(o.refs) ? o.refs.map((x) => str(x, 5)).filter((x) => /^r\d{1,3}$/.test(x)).slice(0, 3) : []
  if (!reply && !actions.length && !looks.length) return null
  return { reply, actions, refs, looks }
}
