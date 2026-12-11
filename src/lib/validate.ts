// 导入文件的「落地前校验」。纯函数，不联网，node 里能直接跑。
//
// 为什么非要有这一层：「整库恢复」的顺序是 wipeAll() → importAll()，云端**先被清空**，
// 再按文件重建。文件里只要有一行数据库不接受，导入就会在半路抛错——而账本已经没了。
// 数据库自己的外键、唯一索引、check、触发器都只在写入那一刻才说话，那时已经晚了。
// 所以这里把 supabase/migrations/ 里的约束在内存里先跑一遍，一条不过就整份拒绝、一个字节都不往云端发。
//
// 每条规则都对应一句真实的 SQL。改了 supabase/migrations/ 就要回来同步，并跑 npm run test:db——
// 那里有一条测试专门证明「凡是这里放行的文件，都能真的写进 Postgres」。
//   accounts      unique(user_id,name)、kind check、sort smallint、id 是 uuid 列
//   categories    cat_root_uniq、cat_child_uniq、categories_depth_guard、kind check
//   transactions  tx_shape（0002 版）、tx_category_kind_guard、三个外键、numeric(12,2)、date
//   facade_adjusts（0010）account_id 外键、date、cents bigint、id 是 uuid 列
//   meter_readings（0011）read_at timestamptz、centi_kwh bigint check (>= 0)、id 是 uuid 列
//   meter_notes（0013）day date、note check (char_length between 1 and 100)、id 是 uuid 列
//   meter_days（0019）meter smallint check (between 1 and 99)、day date、centi_kwh integer check (between 0 and 1000000)、note 可空 check (char_length between 1 and 100)、id 是 uuid 列
//   prefs（0014）key check (char_length between 1 and 64)、value check (char_length <= 200)、updated_at timestamptz、id 是 uuid 列
//
// 报错必须是人话，还要指出第几条、哪个字段、什么问题：真出事那天，用户是一个人
// 举着手机看着这句话决定下一步怎么办的。只报第一个错，报一串没人看得完。
import type { Account, CatKind, Category, ChangeEntry, FacadeAdjust, MeterDay, MeterNote, MeterReading, Pref, Snapshot, Transaction, TxType } from '../types'
import { TX_TYPE_LABEL } from '../types'
import { categoryKindOf } from './compute'

const KIND_LABEL: Record<CatKind, string> = { expense: '支出', income: '收入' }
const TX_TYPES = ['expense', 'income', 'transfer', 'adjust']
const CAT_KINDS = ['expense', 'income']
const ACC_KINDS = ['bank', 'wallet', 'credit']

/** accounts.sort / categories.sort 都是 smallint */
const SORT_MIN = -32768
const SORT_MAX = 32767
/** transactions.amount 是 numeric(12,2)：小数点前最多 10 位，也就是 ±9,999,999,999.99 元 */
export const MAX_CENTS = 999_999_999_999

type Raw = Record<string, unknown>

function asRow(v: unknown): Raw | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : null
}

/** 三张表的 id 都是 uuid 列，'a1' 这种字符串进不去（Postgres 报 22P02） */
function isUuid(v: unknown): v is string {
  // 只认小写带横线这一种写法：大写 / 不带横线的在数据库里是同一个 uuid，但这里的查重和外键对照是按字符串比的，放进去会在整库恢复清空之后撞 21000
  return typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)
}

function daysIn(y: number, m: number): number {
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]
}

/** 正则通过不等于这一天存在：2025-02-30、2025-13-45、0000-00-00 全都能过日期正则 */
function isRealDate(s: string): boolean {
  const y = Number(s.slice(0, 4))
  const m = Number(s.slice(5, 7))
  const d = Number(s.slice(8, 10))
  if (y < 1 || m < 1 || m > 12 || d < 1) return false
  return d <= daysIn(y, m)
}

/** created_at 是 timestamptz not null，写进去的必须是数据库认得的时间 */
function isTimestamp(v: unknown): v is string {
  if (typeof v !== 'string') return false
  // 必须带时区（Z 或 ±HH:MM，小时不超过 14）：不带的话 JS 按手机时区解释、数据库按 UTC 解释，会差 8 小时；
  // ±16:00 以上 JS 能解析但 Postgres 拒收，整库恢复会在中途失败
  const m = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-](\d{2}):(\d{2}))$/.exec(v)
  if (!m) return false
  if (m[4] !== undefined && (Number(m[4]) > 14 || Number(m[5]) > 59)) return false
  return isRealDate(v.slice(0, 10)) && !Number.isNaN(Date.parse(v))
}

type Fail = (why: string) => never

const failer =
  (prefix: string): Fail =>
  (why) => {
    throw new Error(`${prefix}${why}`)
  }

/** sort 缺省按数据库默认值 0；给了就必须是 smallint 装得下的整数 */
function sortOf(v: unknown, fail: Fail): number {
  const n: unknown = v ?? 0
  if (typeof n !== 'number' || !Number.isInteger(n) || n < SORT_MIN || n > SORT_MAX) {
    fail(`的排序值不对（读到 ${JSON.stringify(v)}），只能是 ${SORT_MIN} 到 ${SORT_MAX} 之间的整数`)
  }
  return n
}

/** is_archived 缺省按数据库默认值 false */
function archivedOf(v: unknown, fail: Fail): boolean {
  const b: unknown = v ?? false
  if (typeof b !== 'boolean') fail(`的归档标记不是 true 或 false（读到 ${JSON.stringify(v)}）`)
  return b as boolean
}

/**
 * 0006：白条还款日。旧备份没有这一列，按「没有固定还款日」处理。
 * 允许到 31，短月由 date.ts 落到当月最后一天——这里不收窄，否则改了那边的规则
 * 这里会先把文件拒掉。
 */
function repayDayOf(v: unknown, fail: Fail): number | null {
  const n: unknown = v ?? null
  if (n === null) return null
  if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 31) {
    fail(`的还款日不对（读到 ${JSON.stringify(v)}），只能是 1 到 31 的整数或留空`)
  }
  return n as number
}

/**
 * 0006：这笔还款结清了哪几单。旧备份没有这一列，按 null 处理。
 * 空数组也收成 null——数据库里两者等价，但备份文件里留着空数组会让 diff 噪音变大。
 */
function settlesOf(v: unknown, fail: Fail): string[] | null {
  const a: unknown = v ?? null
  if (a === null) return null
  if (!Array.isArray(a)) fail(`的结清清单不是一组 id（读到 ${JSON.stringify(v)}）`)
  const arr = a as unknown[]
  for (const x of arr) {
    if (!isUuid(x)) fail(`的结清清单里有「${String(x)}」，不是合法的 UUID，数据库不接受`)
  }
  return arr.length ? (arr as string[]) : null
}

/**
 * 0016：还款勾了哪几单分期的第几期，每项「订单 id#期数」。旧备份没有这一列，按 null 处理；空数组也收成 null。
 */
function settlePartsOf(v: unknown, fail: Fail): string[] | null {
  const a: unknown = v ?? null
  if (a === null) return null
  if (!Array.isArray(a)) fail(`的分期勾选不是一组「订单 id#期数」（读到 ${JSON.stringify(v)}）`)
  const arr = a as unknown[]
  for (const x of arr) {
    const m = typeof x === 'string' ? /^(.+)#([1-9]\d{0,2})$/.exec(x) : null
    if (!m || !isUuid(m[1]) || Number(m[2]) < 1) fail(`的分期勾选里有「${String(x)}」，不是「订单 id#期数」`)
  }
  return arr.length ? (arr as string[]) : null
}

/** 可空文本列：缺失和 null 一样，都写 null */
function textOf(v: unknown, name: string, fail: Fail): string | null {
  const s: unknown = v ?? null
  if (s !== null && typeof s !== 'string') fail(`的${name}不是文字（读到 ${JSON.stringify(v)}）`)
  // 数据库的 text 装不下 NUL，整库恢复会在清空之后才报错
  if (typeof s === 'string' && s.includes('\u0000')) fail(`的${name}里有不能存的字符`)
  return s as string | null
}

/** 可空的外键列：缺失和 null 一样 */
function refOf(v: unknown, name: string, fail: Fail): string | null {
  const s: unknown = v ?? null
  if (s === null) return null
  if (!isUuid(s)) fail(`的${name}「${String(s)}」不是合法的 UUID，数据库不接受`)
  return s as string
}

// ── 逐行：把一行原始 JSON 收成本程序认识的形状，顺便查掉所有单行就能查的约束 ──
// 只挑数据库真有的那几列（等同 api.ts 里的 ACC_COLS / CAT_COLS / TX_COLS）：
// 多出来的键会让 PostgREST 报「column ... does not exist」，缺掉的键在批量 upsert 里会被写成 NULL。

function readAccount(v: unknown, i: number): Account {
  const fail: Fail = failer(`备份文件第 ${i + 1} 个账户`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string' || typeof r.name !== 'string') fail('缺少 id 或名称，文件可能已损坏')
  if (!isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  const kind: unknown = r.kind ?? 'bank'
  if (typeof kind !== 'string' || !ACC_KINDS.includes(kind)) fail(`的种类「${String(r.kind)}」不认识，只能是 bank、wallet 或 credit`)
  return {
    id: r.id as string,
    name: r.name as string,
    kind: kind as Account['kind'],
    sort: sortOf(r.sort, fail),
    is_archived: archivedOf(r.is_archived, fail),
    repay_day: repayDayOf(r.repay_day, fail),
    facade_offset: facadeOffsetOf(r.facade_offset, fail),
    defer_after_repay: deferOf(r.defer_after_repay, fail),
  }
}

/**
 * 0008：京东白条「本期还过款之后下的单归下一期」的开关。旧备份没有这一列，按 null 处理。
 * 和 facadeOffsetOf 一样，这个函数是显式构造 Account 的那一步——漏了它，
 * 备份文件里明明有这一列，导入之后却是空的，而且全程不报错。
 */
function deferOf(v: unknown, fail: Fail): boolean | null {
  if (v === undefined || v === null) return null
  if (typeof v !== 'boolean') fail(`的「还款后顺延」不对（读到 ${JSON.stringify(v)}），只能是 true、false 或留空`)
  return v as boolean
}

/** 0009：「外面不显示」。旧备份没有这一列，按 null 处理 */
function hiddenOf(v: unknown, fail: Fail): boolean | null {
  if (v === undefined || v === null) return null
  if (typeof v !== 'boolean') fail(`的「外面不显示」不对（读到 ${JSON.stringify(v)}），只能是 true、false 或留空`)
  return v as boolean
}

/** 0012：「抵消」。旧备份没有这一列，按 null 处理 */
/** 0015：白条订单「算本期 0 / 算下期 1」。旧备份没有这一列，按 null 处理 */
function dueShiftOf(v: unknown, fail: Fail): number | null {
  if (v === undefined || v === null) return null
  if (v !== 0 && v !== 1) fail(`的「算本期 / 算下期」不对（读到 ${JSON.stringify(v)}），只能是 0、1 或留空`)
  return v as number
}

/** 0018：储值的到账金额（整数分）。旧备份没有这一列，按 null 处理 */
function prepaidFaceOf(v: unknown, fail: Fail): number | null {
  if (v === undefined || v === null) return null
  // 储值校准的「校准成多少」可以是 0，所以这里只要求不是负的；收支那边「≥ 实付」在 checkTransactions 里查
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > MAX_CENTS) fail(`的储值金额不对（读到 ${JSON.stringify(v)}），只能是不小于 0 的整数分或留空`)
  return v as number
}

function prepaidClosedOf(v: unknown, fail: Fail): boolean | null {
  if (v === undefined || v === null) return null
  if (typeof v !== 'boolean') fail(`的「不再摊销」不对（读到 ${JSON.stringify(v)}），只能是 true、false 或留空`)
  return v as boolean
}

function offsetOf(v: unknown, fail: Fail): boolean | null {
  if (v === undefined || v === null) return null
  if (typeof v !== 'boolean') fail(`的「抵消」不对（读到 ${JSON.stringify(v)}），只能是 true、false 或留空`)
  return v as boolean
}

/**
 * 0007：里外页面的对外余额偏移量（整数「分」，可正可负）。旧备份没有这一列，按 null 处理。
 * 这个函数是显式构造 Account 的那一步——漏了它，备份文件里明明有这一列，
 * 导入时也会在发给数据库之前被悄悄丢掉，一点报错都没有。
 */
function facadeOffsetOf(v: unknown, fail: Fail): number | null {
  const n: unknown = v ?? null
  if (n === null) return null
  if (!Number.isInteger(n) || Math.abs(n as number) > 2147483647) fail(`的对外偏移量不对（读到 ${JSON.stringify(v)}），只能是整数「分」或留空`)
  return n as number
}

function readCategory(v: unknown, i: number): Category {
  const fail: Fail = failer(`备份文件第 ${i + 1} 个分类`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string' || typeof r.name !== 'string') fail('缺少 id 或名称，文件可能已损坏')
  if (!isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  const kind: unknown = r.kind
  if (typeof kind !== 'string' || !CAT_KINDS.includes(kind)) fail(`「${String(r.name)}」的类型「${String(kind)}」不认识，只能是 expense 或 income`)
  return {
    id: r.id as string,
    kind: kind as CatKind,
    parent_id: refOf(r.parent_id, '上级分类 id', fail),
    name: r.name as string,
    icon: textOf(r.icon, '图标', fail),
    sort: sortOf(r.sort, fail),
    is_archived: archivedOf(r.is_archived, fail),
    note: textOf(r.note, '说明', fail),
  }
}

function readTransaction(v: unknown, i: number): Transaction {
  const fail: Fail = failer(`备份文件第 ${i + 1} 条流水`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string') fail('缺少 id，文件可能已损坏')
  if (!isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  const date: unknown = r.date
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`的日期格式不对（读到 ${JSON.stringify(r.date)}），应该长得像 2026-09-04`)
  if (!isRealDate(date as string)) fail(`的日期是 ${String(date)}，这一天不存在`)
  const type: unknown = r.type
  if (typeof type !== 'string' || !TX_TYPES.includes(type)) fail(`的类型不认识（读到 ${JSON.stringify(r.type)}），只能是 expense / income / transfer / adjust`)
  const amount: unknown = r.amount
  if (!Number.isInteger(amount)) fail(`的金额不是整数分（读到 ${String(amount)}）。备份里 12.50 元要写成 1250`)
  if (Math.abs(amount as number) > MAX_CENTS) fail(`的金额 ${String(amount)} 分超出数据库能存的范围（最多 ±9,999,999,999.99 元）`)
  if (!isTimestamp(r.created_at)) fail(`的记录时间不是合法的时间（读到 ${JSON.stringify(r.created_at)}）`)
  // 0005：白条分期期数。旧备份没有这一列，按没有处理
  const inst: unknown = r.installments ?? null
  if (inst !== null && (!Number.isInteger(inst) || (inst as number) < 1 || (inst as number) > 60)) {
    fail(`的分期期数不对（读到 ${JSON.stringify(r.installments)}），只能是 1 到 60 的整数或留空`)
  }
  return {
    id: r.id as string,
    date: date as string,
    type: type as TxType,
    amount: amount as number,
    account_id: refOf(r.account_id, '账户 id', fail),
    to_account_id: refOf(r.to_account_id, '转入账户 id', fail),
    category_id: refOf(r.category_id, '分类 id', fail),
    note: textOf(r.note, '备注', fail),
    installments: inst as number | null,
    settles: settlesOf(r.settles, fail),
    hidden: hiddenOf(r.hidden, fail),
    is_offset: offsetOf(r.is_offset, fail),
    due_shift: dueShiftOf(r.due_shift, fail),
    settle_parts: settlePartsOf(r.settle_parts, fail),
    prepaid_face: prepaidFaceOf(r.prepaid_face, fail),
    prepaid_closed: prepaidClosedOf(r.prepaid_closed, fail),
    created_at: r.created_at as string,
  }
}

/**
 * 0010：外页面校准记录。cents 在库里就是整数「分」（bigint），文件里也是，不做换算。
 * 上限按 MAX_CENTS 收：bigint 装得下更大的数，但一条校准超过一百亿元只可能是文件坏了。
 */
function readFacadeAdjust(v: unknown, i: number): FacadeAdjust {
  const fail: Fail = failer(`备份文件第 ${i + 1} 条外页面校准`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string') fail('缺少 id，文件可能已损坏')
  if (!isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  const account_id = refOf(r.account_id, '账户 id', fail)
  if (account_id === null) fail('没有账户。外页面校准就是改某个账户在外页面显示的数，不能不指定账户')
  const date: unknown = r.date
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`的日期格式不对（读到 ${JSON.stringify(r.date)}），应该长得像 2026-09-27`)
  if (!isRealDate(date as string)) fail(`的日期是 ${String(date)}，这一天不存在`)
  const cents: unknown = r.cents
  if (!Number.isInteger(cents)) fail(`的金额不是整数分（读到 ${String(cents)}）`)
  if (Math.abs(cents as number) > MAX_CENTS) fail(`的金额 ${String(cents)} 分超出范围（最多 ±9,999,999,999.99 元）`)
  if (!isTimestamp(r.created_at)) fail(`的记录时间不是合法的时间（读到 ${JSON.stringify(r.created_at)}）`)
  return { id: r.id as string, account_id: account_id as string, date: date as string, cents: cents as number, created_at: r.created_at as string }
}

/**
 * 0011：电表读数。centi_kwh 是整数「0.01 度」（bigint），文件里也是，不做换算。
 * 上限按 Number.MAX_SAFE_INTEGER 收：再大 JSON 读进来就已经不是原来那个数了。
 */
function readMeterReading(v: unknown, i: number): MeterReading {
  const fail: Fail = failer(`备份文件第 ${i + 1} 条电表读数`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string') fail('缺少 id，文件可能已损坏')
  if (!isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  if (!isTimestamp(r.read_at)) fail(`的读数时间不是合法的时间（读到 ${JSON.stringify(r.read_at)}）`)
  const n: unknown = r.centi_kwh
  // centi_kwh check (>= 0)：电表读数是累计值，不会是负的
  if (!Number.isSafeInteger(n) || (n as number) < 0) fail(`的读数不对（读到 ${JSON.stringify(r.centi_kwh)}），只能是不小于 0 的整数「0.01 度」。电表上的 3393.4 要写成 339340`)
  if (!isTimestamp(r.created_at)) fail(`的记录时间不是合法的时间（读到 ${JSON.stringify(r.created_at)}）`)
  return { id: r.id as string, read_at: r.read_at as string, centi_kwh: n as number, created_at: r.created_at as string }
}

/** 0013：用电每日备注。note 对应 check (char_length(note) between 1 and 100)，按字符数（不是 UTF-16 码元）算 */
function readMeterNote(v: unknown, i: number): MeterNote {
  const fail: Fail = failer(`备份文件第 ${i + 1} 条用电备注`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string') fail('缺少 id，文件可能已损坏')
  if (!isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  const day: unknown = r.day
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(`的日期格式不对（读到 ${JSON.stringify(r.day)}），应该长得像 2026-10-07`)
  if (!isRealDate(day as string)) fail(`的日期是 ${String(day)}，这一天不存在`)
  const note: unknown = r.note
  if (typeof note !== 'string' || [...note].length < 1 || [...note].length > 100) fail('的备注要是 1 到 100 个字')
  if (!isTimestamp(r.created_at)) fail(`的记录时间不是合法的时间（读到 ${JSON.stringify(r.created_at)}）`)
  return { id: r.id as string, day: day as string, note: note as string, created_at: r.created_at as string }
}

/** 0019：用电每天用量。meter 1–99、centi_kwh 0–1000000（整数 0.01 度）、note 可空但不能是空串 */
function readMeterDay(v: unknown, i: number): MeterDay {
  const fail: Fail = failer(`备份文件第 ${i + 1} 条每日用电`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string') fail('缺少 id，文件可能已损坏')
  if (!isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  const meter: unknown = r.meter
  if (!Number.isInteger(meter) || (meter as number) < 1 || (meter as number) > 99) fail(`的电表编号不对（读到 ${JSON.stringify(r.meter)}），只能是 1 到 99 的整数`)
  const day: unknown = r.day
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(`的日期格式不对（读到 ${JSON.stringify(r.day)}），应该长得像 2026-12-09`)
  if (!isRealDate(day as string)) fail(`的日期是 ${String(day)}，这一天不存在`)
  const n: unknown = r.centi_kwh
  if (!Number.isInteger(n) || (n as number) < 0 || (n as number) > 1000000) fail(`的用电量不对（读到 ${JSON.stringify(r.centi_kwh)}），只能是 0 到 1000000 的整数「0.01 度」`)
  const note: unknown = r.note ?? null
  if (note !== null && (typeof note !== 'string' || [...note].length < 1 || [...note].length > 100)) fail('的备注要是 1 到 100 个字')
  if (!isTimestamp(r.created_at)) fail(`的记录时间不是合法的时间（读到 ${JSON.stringify(r.created_at)}）`)
  return { id: r.id as string, meter: meter as number, day: day as string, centi_kwh: n as number, note: note as string | null, created_at: r.created_at as string }
}

/**
 * 0014：设置 → 参数的一项。key 对应 check (char_length(key) between 1 and 64)、value 对应 check (char_length(value) <= 200)，
 * 都按字符数（不是 UTF-16 码元）算。value 可以是空串（电价「没填」）。认不认得这个 key 不管：
 * 新版本加的参数，老版本恢复时照样原样写回去，不能因为不认识就拒掉整份备份。
 */
function readPref(v: unknown, i: number): Pref {
  const fail: Fail = failer(`备份文件第 ${i + 1} 项参数`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string') fail('缺少 id，文件可能已损坏')
  if (!isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  const key: unknown = r.key
  if (typeof key !== 'string' || [...key].length < 1 || [...key].length > 64) fail('的名字要是 1 到 64 个字')
  const value: unknown = r.value
  if (typeof value !== 'string' || [...value].length > 200) fail('的值要是不超过 200 个字的文字')
  if (!isTimestamp(r.updated_at)) fail(`的修改时间不是合法的时间（读到 ${JSON.stringify(r.updated_at)}）`)
  return { id: r.id as string, key: key as string, value: value as string, updated_at: r.updated_at as string }
}

/**
 * 0017 修改和删除记录的一行。items 里「改之前的样子」不逐字段校验：恢复时那一条照样要过记一笔的校验和数据库约束，
 * 这里只守数据库那几条 check（kind 两种、items 是 1–50 项的数组、整段不超过 100000 字节）。
 */
function readChangeEntry(v: unknown, i: number): ChangeEntry {
  const fail: Fail = failer(`备份文件第 ${i + 1} 条修改记录`)
  const r = asRow(v)
  if (!r) fail('不是一条记录，文件可能已损坏')
  if (typeof r.id !== 'string' || !isUuid(r.id)) fail(`的 id「${String(r.id)}」不是合法的 UUID，数据库不接受`)
  if (!isTimestamp(r.at)) fail(`的时间不是合法的时间（读到 ${JSON.stringify(r.at)}）`)
  if (r.kind !== 'edit' && r.kind !== 'delete') fail(`的种类只能是 edit / delete（读到 ${JSON.stringify(r.kind)}）`)
  const items: unknown = r.items
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) fail('的内容要是 1 到 50 项')
  for (const it of items as unknown[]) {
    const x = asRow(it)
    if (!x || (x.table !== 'transactions' && x.table !== 'meter_readings') || typeof x.id !== 'string' || !isUuid(x.id)) fail('的内容格式不对，文件可能已损坏')
    if (x.before !== null && (typeof x.before !== 'object' || Array.isArray(x.before))) fail('的内容格式不对，文件可能已损坏')
  }
  if (new TextEncoder().encode(JSON.stringify(items)).length > 100000) fail('太大了，数据库不接受')
  return { id: r.id as string, at: r.at as string, kind: r.kind as ChangeEntry['kind'], items: items as ChangeEntry['items'] }
}

// ── 跨行：外键、唯一索引、触发器，这些都要看过整份文件才知道 ──

function checkAccounts(accounts: Account[]): void {
  const ids = new Set<string>()
  const names = new Set<string>()
  accounts.forEach((a, i) => {
    const fail: Fail = failer(`备份文件第 ${i + 1} 个账户`)
    if (ids.has(a.id)) fail(`的 id 和前面某个账户重复了（${a.id}）`)
    // accounts unique(user_id, name)：同名账户建不出第二个，归档了也算
    if (names.has(a.name)) fail(`「${a.name}」的名字和前面的账户重复了，数据库不允许两个同名账户`)
    ids.add(a.id)
    names.add(a.name)
  })
}

function checkCategories(categories: Category[]): void {
  const byId = new Map(categories.map((c) => [c.id, c]))
  const ids = new Set<string>()
  const roots = new Set<string>()
  const children = new Set<string>()
  categories.forEach((c, i) => {
    const fail: Fail = failer(`备份文件第 ${i + 1} 个分类`)
    if (ids.has(c.id)) fail(`的 id 和前面某个分类重复了（${c.id}）`)
    ids.add(c.id)
    if (c.parent_id === null) {
      // cat_root_uniq (user_id, kind, name) where parent_id is null
      const key = `${c.kind} ${c.name}`
      if (roots.has(key)) fail(`「${c.name}」和前面另一个${KIND_LABEL[c.kind]}一级分类重名了，数据库不允许`)
      roots.add(key)
      return
    }
    // categories_depth_guard：父分类要存在、父分类自己不能再有父、父子 kind 必须一致
    if (c.parent_id === c.id) fail(`「${c.name}」的上级分类填的是它自己`)
    const p = byId.get(c.parent_id)
    if (!p) fail(`「${c.name}」的上级分类在这个文件里找不到（id=${c.parent_id}）`)
    if (p.parent_id !== null) fail(`「${c.name}」的上级分类「${p.name}」自己还有上级，分类最多两级`)
    if (p.kind !== c.kind) fail(`「${c.name}」是${KIND_LABEL[c.kind]}分类，上级「${p.name}」却是${KIND_LABEL[p.kind]}分类，父子必须一致`)
    // cat_child_uniq (user_id, parent_id, name) where parent_id is not null
    const key = `${c.parent_id} ${c.name}`
    if (children.has(key)) fail(`「${c.name}」在同一个上级分类「${p.name}」下面重名了，数据库不允许`)
    children.add(key)
  })
}

function checkTransactions(tx: Transaction[], accounts: Account[], categories: Category[]): void {
  const accIds = new Set(accounts.map((a) => a.id))
  const catById = new Map(categories.map((c) => [c.id, c]))
  const ids = new Set<string>()
  tx.forEach((t, i) => {
    const fail: Fail = failer(`备份文件第 ${i + 1} 条流水`)
    const label = TX_TYPE_LABEL[t.type]
    if (ids.has(t.id)) fail(`的 id 和前面某一条流水重复了（${t.id}）`)
    ids.add(t.id)
    if (t.is_offset === true && t.type !== 'expense' && t.type !== 'income') fail(`是${label}，却勾了「抵消」。只有收入和支出能抵消`)
    // tx_prepaid_face（0018）：到账不能少于实付，只给收支
    // tx_prepaid_face（0018）：收支 = 到账金额，不能少于实付；不挂账户的校准 = 储值校准成多少
    if (t.prepaid_face != null && t.type === 'transfer') fail('是转账，却标了储值。只有收入和支出能标储值')
    if (t.prepaid_face != null && t.type === 'adjust' && t.account_id !== null) fail('是账户的余额校准，却带了储值金额')
    if (t.prepaid_face != null && t.type !== 'adjust' && t.prepaid_face < t.amount) fail(`的储值到账金额 ${t.prepaid_face} 分比实付 ${t.amount} 分还少`)

    // tx_shape（0002 版，0018 放宽了 adjust）：每种类型该填哪几个字段，是 check 约束逐字写死的
    if (t.type === 'expense' || t.type === 'income') {
      if (t.category_id === null) fail(`是${label}，但没有分类。${label}必须有分类`)
      if (t.to_account_id !== null) fail(`是${label}，却填了转入账户。只有转账才有转入账户`)
      if (t.amount <= 0) fail(`是${label}，金额却是 ${t.amount} 分。${label}的金额必须大于 0`)
    } else if (t.type === 'transfer') {
      if (t.category_id !== null) fail('是转账，却填了分类。转账不进收支统计，不能有分类')
      if (t.account_id === null) fail('是转账，但没有转出账户')
      if (t.to_account_id === null) fail('是转账，但没有转入账户')
      if (t.account_id === t.to_account_id) fail('是转账，转出和转入却是同一个账户')
      if (t.amount <= 0) fail(`是转账，金额却是 ${t.amount} 分，必须大于 0`)
    } else {
      // 0018：储值余额的校准不挂账户，挂在那笔储值上（settles）
      if (t.account_id === null && !t.settles?.length) fail('是余额校准，但没有账户。校准就是把某个账户改成实际余额，不能不指定账户')
      if (t.category_id !== null) fail('是余额校准，却填了分类')
      if (t.to_account_id !== null) fail('是余额校准，却填了转入账户')
    }

    // 三个外键。整库恢复是先清空再重建，云端不会有别的行兜着，引用的东西必须在同一个文件里
    if (t.account_id !== null && !accIds.has(t.account_id)) fail(`用的账户在这个文件里找不到（id=${t.account_id}），恢复时会被外键拒绝`)
    if (t.to_account_id !== null && !accIds.has(t.to_account_id)) fail(`转入的账户在这个文件里找不到（id=${t.to_account_id}），恢复时会被外键拒绝`)
    if (t.category_id !== null) {
      const c = catById.get(t.category_id)
      if (!c) fail(`用的分类在这个文件里找不到（id=${t.category_id}），恢复时会被外键拒绝`)
      // tx_category_kind_guard：分类的 kind 必须等于流水的 type；抵消的那笔反过来（0012）
      if (c.kind !== categoryKindOf(t)) fail(`是${label}，却记在「${c.name}」这个${KIND_LABEL[c.kind]}分类上，类型对不上`)
    }
  })
}

function checkFacadeAdjusts(rows: FacadeAdjust[], accounts: Account[]): void {
  const accIds = new Set(accounts.map((a) => a.id))
  const ids = new Set<string>()
  rows.forEach((f, i) => {
    const fail: Fail = failer(`备份文件第 ${i + 1} 条外页面校准`)
    if (ids.has(f.id)) fail(`的 id 和前面某一条重复了（${f.id}）`)
    ids.add(f.id)
    // 外键：整库恢复是先清空再重建，账户必须在同一个文件里
    if (!accIds.has(f.account_id)) fail(`用的账户在这个文件里找不到（id=${f.account_id}），恢复时会被外键拒绝`)
  })
}

/** 没有外键，只查 id 重复：批量 upsert 一次改不了同一行两遍（21000） */
function checkMeterReadings(rows: MeterReading[]): void {
  const ids = new Set<string>()
  rows.forEach((m, i) => {
    if (ids.has(m.id)) failer(`备份文件第 ${i + 1} 条电表读数`)(`的 id 和前面某一条重复了（${m.id}）`)
    ids.add(m.id)
  })
}

function checkMeterNotes(rows: MeterNote[]): void {
  const ids = new Set<string>()
  rows.forEach((m, i) => {
    if (ids.has(m.id)) failer(`备份文件第 ${i + 1} 条用电备注`)(`的 id 和前面某一条重复了（${m.id}）`)
    ids.add(m.id)
  })
}

function checkPrefs(rows: Pref[]): void {
  const ids = new Set<string>()
  rows.forEach((p, i) => {
    if (ids.has(p.id)) failer(`备份文件第 ${i + 1} 项参数`)(`的 id 和前面某一项重复了（${p.id}）`)
    ids.add(p.id)
  })
}

/**
 * 校验并归一化一份备份文件的七张表。任何一条不合法都抛错，抛错时调用方一个字节都还没往云端发。
 * 返回的对象只含数据库真有的那几列，字段齐全（缺的按数据库默认值补），可以直接交给 importAll。
 * facade_adjusts 缺失按空处理（0010 之前的文件）；要不要按老偏移量换算，是 csv.ts parseImport 的事。
 * meter_readings 缺失按空处理（0011 之前的文件），没有什么可换算的；meter_notes 同理（0013），prefs 同理（0014），meter_days 同理（0019）。
 */
export function validateImport(raw: { accounts: unknown[]; categories: unknown[]; transactions: unknown[]; facade_adjusts?: unknown[]; meter_readings?: unknown[]; meter_notes?: unknown[]; meter_days?: unknown[]; prefs?: unknown[]; change_log?: unknown[] }): Snapshot {
  const accounts = raw.accounts.map(readAccount)
  checkAccounts(accounts)
  const categories = raw.categories.map(readCategory)
  checkCategories(categories)
  const transactions = raw.transactions.map(readTransaction)
  checkTransactions(transactions, accounts, categories)
  const facade_adjusts = (raw.facade_adjusts ?? []).map(readFacadeAdjust)
  checkFacadeAdjusts(facade_adjusts, accounts)
  const meter_readings = (raw.meter_readings ?? []).map(readMeterReading)
  checkMeterReadings(meter_readings)
  const meter_notes = (raw.meter_notes ?? []).map(readMeterNote)
  checkMeterNotes(meter_notes)
  const meter_days = (raw.meter_days ?? []).map(readMeterDay)
  const mdIds = new Set<string>()
  meter_days.forEach((d, i) => {
    if (mdIds.has(d.id)) failer(`备份文件第 ${i + 1} 条每日用电`)(`的 id 和前面某一条重复了（${d.id}）`)
    mdIds.add(d.id)
  })
  const prefs = (raw.prefs ?? []).map(readPref)
  checkPrefs(prefs)
  const change_log = (raw.change_log ?? []).map(readChangeEntry)
  const clIds = new Set<string>()
  change_log.forEach((e, i) => {
    if (clIds.has(e.id)) failer(`备份文件第 ${i + 1} 条修改记录`)(`的 id 和前面某一条重复了（${e.id}）`)
    clIds.add(e.id)
  })
  return { accounts, categories, transactions, facade_adjusts, meter_readings, meter_notes, meter_days, prefs, change_log }
}
