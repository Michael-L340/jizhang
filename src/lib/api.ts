// ★ 全项目唯一接触 Supabase 的文件。换数据库只改这里。
// 对外只暴露业务函数；金额在这里完成 分 ↔ numeric 的转换。
import type { Account, Category, CatKind, ChangeEntry, FacadeAdjust, MeterDay, MeterNote, MeterReading, Pref, Snapshot, Transaction, TxType } from '../types'
import type { BackupStatus } from './backup'
import { centsFromDb, centsToDb } from './money'
import { supabase } from './supabase'

interface TxRow {
  id: string
  date: string
  type: TxType
  amount: number | string
  account_id: string | null
  to_account_id: string | null
  category_id: string | null
  note: string | null
  installments: number | null
  settles: string[] | null
  hidden: boolean | null
  is_offset: boolean | null
  due_shift: number | null
  settle_parts: string[] | null
  prepaid_face: number | string | null
  prepaid_closed: boolean | null
  created_at: string
}

const TX_COLS = 'id,date,type,amount,account_id,to_account_id,category_id,note,installments,settles,hidden,is_offset,due_shift,settle_parts,prepaid_face,prepaid_closed,created_at'
const ACC_COLS = 'id,name,kind,sort,is_archived,repay_day,facade_offset,defer_after_repay'
const CAT_COLS = 'id,kind,parent_id,name,icon,sort,is_archived,note'
/** 0010：外页面校准记录。cents 在库里就是整数「分」（bigint），不过元↔分换算 */
const FA_COLS = 'id,account_id,date,cents,created_at'

interface FaRow {
  id: string
  account_id: string
  date: string
  cents: number | string
  created_at: string
}

/** bigint 走 JSON 一般是数字，但别赌：统一收成 number */
function rowToFa(r: FaRow): FacadeAdjust {
  return { id: r.id, account_id: r.account_id, date: r.date, cents: Number(r.cents), created_at: r.created_at }
}

/** 0011：电表读数。centi_kwh 在库里就是整数「0.01 度」（bigint），不过任何换算 */
const MR_COLS = 'id,read_at,centi_kwh,created_at'

interface MrRow {
  id: string
  read_at: string
  centi_kwh: number | string
  created_at: string
}

/** 和 rowToFa 一样：bigint 统一收成 number，不然相减就成了字符串拼接 */
function rowToMr(r: MrRow): MeterReading {
  return { id: r.id, read_at: r.read_at, centi_kwh: Number(r.centi_kwh), created_at: r.created_at }
}

/** 0013：用电每日备注。day 是 date 列，PostgREST 给回来就是 YYYY-MM-DD，原样收 */
const MN_COLS = 'id,day,note,created_at'

/** 0019：用电每天用量。meter 是 smallint、centi_kwh 是 integer，PostgREST 给回来就是数；note 可空 */
const MD_COLS = 'id,meter,day,centi_kwh,note,created_at'
function rowToMd(r: MeterDay): MeterDay {
  return { id: r.id, meter: Number(r.meter), day: r.day, centi_kwh: Number(r.centi_kwh), note: r.note ?? null, created_at: r.created_at }
}

/** 0014：设置 → 参数，一项一行。value 是文字，原样收（每一项自己解析，见 prefs.ts） */
const PF_COLS = 'id,key,value,updated_at'
const CL_COLS = 'id,at,kind,items'

function rowToTx(r: TxRow): Transaction {
  return { ...r, amount: centsFromDb(r.amount), note: r.note ?? null, account_id: r.account_id ?? null, to_account_id: r.to_account_id ?? null, category_id: r.category_id ?? null, installments: r.installments ?? null, settles: r.settles ?? null, hidden: r.hidden ?? null, is_offset: r.is_offset ?? null, due_shift: r.due_shift ?? null, settle_parts: r.settle_parts ?? null, prepaid_face: r.prepaid_face == null ? null : centsFromDb(r.prepaid_face), prepaid_closed: r.prepaid_closed ?? null }
}

function txToRow(t: Transaction): TxRow {
  return {
    id: t.id,
    date: t.date,
    type: t.type,
    amount: centsToDb(t.amount),
    account_id: t.account_id,
    to_account_id: t.to_account_id,
    category_id: t.category_id,
    note: t.note,
    installments: t.installments,
    settles: t.settles,
    hidden: t.hidden,
    is_offset: t.is_offset ?? null,
    due_shift: t.due_shift ?? null,
    settle_parts: t.settle_parts ?? null,
    prepaid_face: t.prepaid_face == null ? null : centsToDb(t.prepaid_face),
    prepaid_closed: t.prepaid_closed ?? null,
    created_at: t.created_at,
  }
}

/**
 * 唯一索引冲突：同名的账户或分类已经存在（Postgres 23505）。
 * store.ts 靠它把「连点两次确定，第二次被数据库挡下」认成「已经建好了」而不是失败。
 */
export function isDuplicateName(e: unknown): boolean {
  const msg = (e as { message?: string })?.message ?? String(e)
  return (e as { code?: string })?.code === '23505' || /duplicate key/i.test(msg)
}

/**
 * 「这次失败是数据被服务器拒了」，而不是「没网 / 网太慢 / 登录过期」。
 *
 * 待上传队列靠它分流，两边错了各有各的坏处，所以默认值要选对：
 *   把网络问题误判成永久失败 → 用户刚记的账被扔掉，等于离线记账白做；
 *   把永久失败误判成网络问题 → 那条永远传不上去的记录卡在队列里一直重试。
 * 后者用户看得见（首页一直显示「N 笔待上传」），前者是当场丢数据，
 * 所以**默认可重传**，只有明确认出是数据被拒才返回 true。
 *
 * 认的是 Postgres 的错误码前缀：
 *   22xxx 数据本身不合法（格式对不上列的类型、数值越界），例如 22P02
 *   23xxx 完整性约束（非空 / 外键 / 唯一 / check）
 *   42xxx 列或表对不上（少跑了一条 migration）
 * 这三类重传一万次也是同样的结果，留在队列里只会永远重试、永远清不掉。
 * 唯独不认 PGRST301 这类鉴权错误——那是登录过期，重新登录后能传上去。
 */
export function isPermanentError(e: unknown): boolean {
  const code = (e as { code?: string })?.code
  // 42501 = 权限不够。登录过期后 supabase-js 拿 anon key 发请求，RLS 一挡就是它——这是「没登上」不是「数据被拒」，
  // 当成永久失败的话，待传队列会把离线记的账整条删掉（2026-10-08 审出来的）
  if (code === '42501') return false
  if (typeof code === 'string' && /^(22|23|42)/.test(code)) return true
  const msg = (e as { message?: string })?.message ?? String(e)
  return /violates (check|foreign key|not-null|unique) constraint|duplicate key|does not exist|invalid input syntax/i.test(msg)
}

/** 把各种错误翻译成能给用户看的中文 */
export function friendlyError(e: unknown): string {
  const msg = (e as { message?: string })?.message ?? String(e)
  const code = (e as { code?: string })?.code
  if (/Invalid login credentials/i.test(msg)) return '邮箱或密码错误'
  if (/Email not confirmed/i.test(msg)) return '邮箱未确认，请联系管理员'
  if (/Failed to fetch|NetworkError|Load failed|network/i.test(msg)) return '网络不通，请稍后再试'
  // 同步超时走的是 AbortError，message 是英文的 "The operation was aborted."，
  // 不翻译的话首次打开就超时时用户会看到一句英文报错
  if ((e as { name?: string })?.name === 'AbortError' || /abort/i.test(msg)) return '网络太慢，同步超时'
  if (isDuplicateName(e)) return '已有同名的账户或分类'
  if (code === '23514' || /violates check constraint/i.test(msg)) return '数据不合法（类型与字段不匹配）'
  if (/New password should be different/i.test(msg)) return '新密码不能和旧密码相同'
  if (/Password should be at least/i.test(msg)) return '密码太短，至少 6 位'
  // supabase 真实报的是 `Invalid Refresh Token: Refresh Token Not Found`（带空格）和
  // `Auth session missing!`，只认下划线那种写法的话，这两句会原样甩英文给用户。
  // 放久了再打开撞的正是它们：JWT 一小时到期，而 supabase-js 提前 90 秒就当它过期
  if (/JWT|session|refresh[ _]token|401/i.test(msg)) return '登录已过期，请重新登录'
  return msg || '未知错误'
}

// ---------- 读取 ----------

/**
 * 拉全量快照。signal 用于超时中止：supabase-js 默认的 fetch 没有超时，
 * iOS 在后台冻结页面时飞在路上的请求可能永远不 settle，不中止的话
 * store 里那把「正在同步」的锁就再也放不开了。每一处查询都要挂 signal，
 * 尤其是分页循环里那个——最容易卡住的恰恰是它。
 */
/**
 * 先确认手上有登录态再发请求。supabase-js 在 session 没了（刷新失败、过期）时**不报错**，
 * 而是拿 anon key 把请求发出去：读回来「零行、无错误」，删除被 RLS 过滤成 0 行也当成功，
 * 待传队列的插入则吃到 42501。这里把它变成一个明确的错误，走「登录已过期」那条路（会重试、不会删队列）。
 */
async function assertSession(): Promise<void> {
  const { data } = await supabase.auth.getSession()
  if (!data.session) throw new Error('Auth session missing!')
}

export async function fetchAll(signal?: AbortSignal): Promise<Snapshot> {
  await assertSession()
  const withSignal = <T extends { abortSignal: (s: AbortSignal) => T }>(q: T): T => (signal ? q.abortSignal(signal) : q)
  const [a, c] = await Promise.all([
    withSignal(supabase.from('accounts').select(ACC_COLS).order('sort')),
    withSignal(supabase.from('categories').select(CAT_COLS).order('sort')),
  ])
  if (a.error) throw a.error
  if (c.error) throw c.error
  const transactions: Transaction[] = []
  const PAGE = 1000
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await withSignal(
      supabase
        .from('transactions')
        .select(TX_COLS)
        .order('date', { ascending: false })
        .order('created_at', { ascending: false })
        // (date, created_at) 不唯一：导入的数据可能造出同值，跨页边界会重复或漏行。
        // 主键做 tiebreaker 构成全序，分页才稳定。
        .order('id', { ascending: false })
        .range(from, from + PAGE - 1),
    )
    if (error) throw error
    transactions.push(...(data as TxRow[]).map(rowToTx))
    if (data.length < PAGE) break
  }
  // 外页面校准记录一般就几条，但分页写法照抄流水那段：将来多了也不会静默截断
  // 按 id 翻页（上一页最后一个 id 之后再取一页），不用 offset：两页之间有增删时 offset 会重一条或漏一条
  const facade_adjusts: FacadeAdjust[] = []
  for (let after = ''; ; ) {
    // 第一页不加 gt：id 是 uuid，`id > ''` 会被数据库拒（invalid input syntax for type uuid，v1.3.28 线上就是这么挂的）
    const q = supabase.from('facade_adjusts').select(FA_COLS).order('id').limit(PAGE)
    const { data, error } = await withSignal(after ? q.gt('id', after) : q)
    if (error) throw error
    facade_adjusts.push(...(data as FaRow[]).map(rowToFa))
    if (data.length < PAGE) break
    after = (data[data.length - 1] as FaRow).id
  }
  // 电表读数一天几条，一年上千条，一定要分页（PostgREST 默认一次最多给 1000 行）。
  // 按 id 升序：备份脚本也按 id 升序排这一节，App 导出的 JSON 才能和它逐字节一致
  const meter_readings: MeterReading[] = []
  for (let after = ''; ; ) {
    // 第一页不加 gt：id 是 uuid，`id > ''` 会被数据库拒（invalid input syntax for type uuid，v1.3.28 线上就是这么挂的）
    const q = supabase.from('meter_readings').select(MR_COLS).order('id').limit(PAGE)
    const { data, error } = await withSignal(after ? q.gt('id', after) : q)
    if (error) throw error
    meter_readings.push(...(data as MrRow[]).map(rowToMr))
    if (data.length < PAGE) break
    after = (data[data.length - 1] as MrRow).id
  }
  // 每日备注一年最多 366 条，照样按 id 翻页
  const meter_notes: MeterNote[] = []
  for (let after = ''; ; ) {
    // 第一页不加 gt：id 是 uuid，`id > ''` 会被数据库拒（v1.3.28）
    const q = supabase.from('meter_notes').select(MN_COLS).order('id').limit(PAGE)
    const { data, error } = await withSignal(after ? q.gt('id', after) : q)
    if (error) throw error
    meter_notes.push(...(data as MeterNote[]))
    if (data.length < PAGE) break
    after = (data[data.length - 1] as MeterNote).id
  }
  // 每天用量：一块表一年 366 行，按 id 翻页
  const meter_days: MeterDay[] = []
  for (let after = ''; ; ) {
    // 第一页不加 gt：id 是 uuid，`id > ''` 会被数据库拒（v1.3.28）
    const q = supabase.from('meter_days').select(MD_COLS).order('id').limit(PAGE)
    const { data, error } = await withSignal(after ? q.gt('id', after) : q)
    if (error) throw error
    meter_days.push(...(data as MeterDay[]).map(rowToMd))
    if (data.length < PAGE) break
    after = (data[data.length - 1] as MeterDay).id
  }
  // 参数就几行，但照样按 id 翻页：将来多了也不会静默截断
  const prefs: Pref[] = []
  for (let after = ''; ; ) {
    // 第一页不加 gt：id 是 uuid，`id > ''` 会被数据库拒（v1.3.28）
    const q = supabase.from('prefs').select(PF_COLS).order('id').limit(PAGE)
    const { data, error } = await withSignal(after ? q.gt('id', after) : q)
    if (error) throw error
    prefs.push(...(data as Pref[]))
    if (data.length < PAGE) break
    after = (data[data.length - 1] as Pref).id
  }
  // 0017 修改和删除记录：最多几十行，照样按 id 翻页
  const change_log: ChangeEntry[] = []
  for (let after = ''; ; ) {
    const q = supabase.from('change_log').select(CL_COLS).order('id').limit(PAGE)
    const { data, error } = await withSignal(after ? q.gt('id', after) : q)
    if (error) throw error
    change_log.push(...(data as ChangeEntry[]))
    if (data.length < PAGE) break
    after = (data[data.length - 1] as ChangeEntry).id
  }
  // 拉的过程中登录态掉了的话，后半截是拿 anon key 拉的、是空的：整份都不能要
  await assertSession()
  return { accounts: a.data as Account[], categories: c.data as Category[], transactions, facade_adjusts, meter_readings, meter_notes, meter_days, prefs, change_log }
}

// ---------- 流水 ----------

export async function insertTx(t: Transaction): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('transactions').insert(txToRow(t))
  if (error) throw error
}

export async function updateTx(t: Transaction): Promise<void> {
  await assertSession()
  const { id, created_at: _c, ...rest } = txToRow(t)
  const { error } = await supabase.from('transactions').update(rest).eq('id', id)
  if (error) throw error
}

/**
 * 补传专用：不分「新增还是修改」，直接按 id 覆盖。
 * 队列里存的是最终状态，而它到底有没有进过云端并不确定（比如写成功了但响应丢了），
 * upsert 两种情况都对，重复执行也安全。
 */
export async function upsertTx(t: Transaction): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('transactions').upsert(txToRow(t), { onConflict: 'id' })
  if (error) throw error
}

export async function deleteTx(id: string): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('transactions').delete().eq('id', id)
  if (error) throw error
}

// ---------- 外页面校准记录 ----------

export async function insertFacadeAdjust(f: FacadeAdjust): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('facade_adjusts').insert(f)
  if (error) throw error
}

// ---------- 电表读数（0011） ----------

/** 整批写电表读数（按 id 覆盖）：导入、恢复失败时写回，都走这里 */
export async function upsertMeterReadings(rows: MeterReading[], up: { onConflict: string; ignoreDuplicates?: boolean } = { onConflict: 'id' }): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('meter_readings').upsert(rows.slice(i, i + 500), up)
    if (error) throw error
  }
}

export async function insertMeterReading(r: MeterReading): Promise<void> {
  await assertSession()
  // 按 id 覆盖而不是插入：保存报「失败」但其实已经落库时，再点一次保存是同一条，不会变成两条
  const { error } = await supabase.from('meter_readings').upsert(r, { onConflict: 'id' })
  if (error) throw error
}

/** 删一个云端不存在的 id 是空操作、不报错：重复点删除是安全的 */
export async function deleteMeterReading(id: string): Promise<void> {
  // 没登录态时 DELETE 会被 RLS 过滤成 0 行、不报错，App 当成功，下次同步这条又冒回来
  await assertSession()
  const { error } = await supabase.from('meter_readings').delete().eq('id', id)
  if (error) throw error
}

// ---------- 用电每日备注（0013） ----------

/** 整批写备注（按 id 覆盖）：导入、恢复失败时写回 */
export async function upsertMeterNotes(rows: MeterNote[], up: { onConflict: string; ignoreDuplicates?: boolean } = { onConflict: 'id' }): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('meter_notes').upsert(rows.slice(i, i + 500), up)
    if (error) throw error
  }
}

/** 写一天的备注。id 由日期推出，同一天写几次都是覆盖同一行 */
export async function saveMeterNote(n: MeterNote): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('meter_notes').upsert(n, { onConflict: 'id' })
  if (error) throw error
}

/** 删一天的备注。云端没有这行是空操作、不报错 */
export async function deleteMeterNote(id: string): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('meter_notes').delete().eq('id', id)
  if (error) throw error
}

// ---------- 用电每天用量（0019） ----------

/** 整批写（按 id 覆盖）：导入、恢复失败时写回 */
export async function upsertMeterDays(rows: MeterDay[], up: { onConflict: string; ignoreDuplicates?: boolean } = { onConflict: 'id' }): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('meter_days').upsert(rows.slice(i, i + 500), up)
    if (error) throw error
  }
}

/** 记一块表一天用了多少。id 由「表 + 日期」推出，同一天再记 = 覆盖同一行 */
export async function saveMeterDay(d: MeterDay): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('meter_days').upsert(d, { onConflict: 'id' })
  if (error) throw error
}

/** 删一天。云端没有这行是空操作、不报错 */
export async function deleteMeterDay(id: string): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('meter_days').delete().eq('id', id)
  if (error) throw error
}

// ---------- 设置 → 参数（0014） ----------

/** 整批写参数（按 id 覆盖）：导入、恢复失败时写回 */
export async function upsertPrefs(rows: Pref[], up: { onConflict: string; ignoreDuplicates?: boolean } = { onConflict: 'id' }): Promise<void> {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('prefs').upsert(rows.slice(i, i + 500), up)
    if (error) throw error
  }
}

/** 写一项参数。id 是登记表写死的，同一项写几次都是覆盖同一行 */
export async function savePref(p: Pref): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('prefs').upsert(p, { onConflict: 'id' })
  if (error) throw error
}

/** 删一项参数（= 回到默认）。云端没有这行是空操作、不报错 */
export async function deletePref(id: string): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('prefs').delete().eq('id', id)
  if (error) throw error
}

// ---------- 设置 → 修改和删除记录（0017） ----------

/** 整批写（按 id 覆盖）：导入、恢复失败时写回 */
export async function upsertChangeLog(rows: ChangeEntry[], up: { onConflict: string; ignoreDuplicates?: boolean } = { onConflict: 'id' }): Promise<void> {
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await supabase.from('change_log').upsert(rows.slice(i, i + 200), up)
    if (error) throw error
  }
}

/** 记一行。id 建行时就定，传几次都是同一行 */
export async function saveChangeEntry(e: ChangeEntry): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('change_log').upsert(e, { onConflict: 'id' })
  if (error) throw error
}

export async function deleteChangeEntry(id: string): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('change_log').delete().eq('id', id)
  if (error) throw error
}

// ---------- 分类 ----------

export async function addCategory(input: { kind: CatKind; parent_id: string | null; name: string; sort: number }): Promise<Category> {
  await assertSession()
  const { data, error } = await supabase.from('categories').insert(input).select(CAT_COLS).single()
  if (error) throw error
  return data as Category
}

export async function updateCategory(id: string, patch: Partial<Pick<Category, 'name' | 'icon' | 'sort' | 'is_archived' | 'note' | 'parent_id'>>): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('categories').update(patch).eq('id', id)
  if (error) throw error
}

// ---------- 账户 ----------

export async function updateAccount(id: string, patch: Partial<Pick<Account, 'name' | 'sort' | 'is_archived' | 'facade_offset'>>): Promise<void> {
  await assertSession()
  const { error } = await supabase.from('accounts').update(patch).eq('id', id)
  if (error) throw error
}

// ---------- 导入与恢复（备份还原 / 换库迁移） ----------

/**
 * 危险：清空当前登录账号的全部数据。只给「整库恢复」用，调用方必须先拿到完整备份。
 *
 * 顺序不能反（以下都由 npm run test:db 在真的 Postgres 上实测过）：
 * - meter_readings（0011）和别的表没有外键，放哪儿都删得掉；它排第一句，
 *   所以 step === 'meter_readings' 就是「第一句就失败，云端一行没动」。
 * - meter_notes（0013）也没有外键，排第二句（别抢第一句：store 靠 'meter_readings' 认「一行没动」）。
 * - prefs（0014）也没有外键，排第三句；change_log（0017）同理，排第四句；meter_days（0019）同理，排第五句。
 * - facade_adjusts.account_id 是 on delete restrict，必须在删账户之前删。
 * - transactions.account_id / category_id 都是 on delete restrict，先删账户或分类会被拒绝。
 * - categories.parent_id 也是 restrict，只删一级、留着二级同样会被拒绝。
 *
 * 二级和一级分两步删，是因为 PostgREST 每次调用只发一条带过滤条件的 DELETE，
 * 顺序必须由我们显式写出来。（注：restrict 的检查发生在**语句结束时**，所以
 * 一条不带过滤的 `delete from categories` 把父子一起删其实是能成功的；
 * 它和 no action 的区别是能否延迟到**事务**结束，不是语句结束。分两步更保险也更好读。）
 *
 * PostgREST 不允许无条件 delete，每条都带一个「匹配全部」的过滤条件；RLS 保证只删自己的行。
 */
export async function wipeAll(): Promise<void> {
  // 登录态没了就在第一句之前失败：挂上 step = 'meter_readings'，store 才知道云端一行都没动，别去走回滚、别吓唬人
  try {
    await assertSession()
  } catch (e) {
    wipeFailed('meter_readings', e)
  }
  const mr = await supabase.from('meter_readings').delete().not('id', 'is', null)
  if (mr.error) wipeFailed('meter_readings', mr.error)
  const mn = await supabase.from('meter_notes').delete().not('id', 'is', null)
  if (mn.error) wipeFailed('meter_notes', mn.error)
  const pf = await supabase.from('prefs').delete().not('id', 'is', null)
  if (pf.error) wipeFailed('prefs', pf.error)
  const cl = await supabase.from('change_log').delete().not('id', 'is', null)
  if (cl.error) wipeFailed('change_log', cl.error)
  const md = await supabase.from('meter_days').delete().not('id', 'is', null)
  if (md.error) wipeFailed('meter_days', md.error)
  const fa = await supabase.from('facade_adjusts').delete().not('id', 'is', null)
  if (fa.error) wipeFailed('facade_adjusts', fa.error)
  const tx = await supabase.from('transactions').delete().not('id', 'is', null)
  if (tx.error) wipeFailed('transactions', tx.error)
  const child = await supabase.from('categories').delete().not('parent_id', 'is', null)
  if (child.error) wipeFailed('child_categories', child.error)
  const root = await supabase.from('categories').delete().is('parent_id', null)
  if (root.error) wipeFailed('root_categories', root.error)
  const acc = await supabase.from('accounts').delete().not('id', 'is', null)
  if (acc.error) wipeFailed('accounts', acc.error)
}

/**
 * wipeAll 抛的错会挂上 step，指出是删到哪一步炸的。
 * 用处只有一个但很要紧：step === 'meter_readings' 表示**第一句就失败了，云端一行都没删**，
 * 调用方据此可以老实告诉用户「账本原封不动」，而不是吓人的「可能只剩一半」。
 * 这几个删除不是一个事务，别的 step 都意味着已经删掉了一部分——
 * 包括 'facade_adjusts'：0011 之前它是第一句，现在它失败时电表读数已经删掉了，要回滚。
 */
export type WipeStep = 'meter_readings' | 'meter_notes' | 'prefs' | 'change_log' | 'meter_days' | 'facade_adjusts' | 'transactions' | 'child_categories' | 'root_categories' | 'accounts'
export interface WipeFailure extends Error {
  step: WipeStep
}

function wipeFailed(step: WipeStep, cause: unknown): never {
  const e = new Error(friendlyError(cause)) as WipeFailure
  e.step = step
  e.cause = cause
  throw e
}

/**
 * 按 id 合并写入（同 id 覆盖，不删任何东西）。不是事务：每 500 条一批逐批提交，
 * 中途失败前面的批次已经在云端，重跑同一个文件是安全的（upsert 幂等）。
 * 金额在 txToRow 里过 centsToDb，整数「分」→ numeric 字符串，这是全项目唯一的转换点。
 */
/**
 * 写入一份快照。整库恢复 / 回滚：按 id 覆盖（merge-duplicates）。
 * 合并导入（onlyNew）：**只插入云端没有的 id**（ignore-duplicates）。postgrest 的 upsert 是整行覆盖，
 * 合并一份老备份会把 hidden / repay_day / defer_after_repay 这些新列清成 null、把备份之后藏起来的记录放回外页面（2026-10-09 审出来的）；
 * 「找回误删的几笔，不删现有数据」本来就只该补缺。
 */
export async function importAll(snap: Snapshot, opts: { onlyNew?: boolean } = {}): Promise<void> {
  await assertSession()
  const up = { onConflict: 'id', ignoreDuplicates: Boolean(opts.onlyNew) }
  const acc = await supabase.from('accounts').upsert(snap.accounts, up)
  if (acc.error) throw acc.error
  // 外页面校准记录只引用账户，账户进去之后就能写；cents 本来就是整数分，不过换算
  for (let i = 0; i < snap.facade_adjusts.length; i += 500) {
    const { error } = await supabase.from('facade_adjusts').upsert(snap.facade_adjusts.slice(i, i + 500), up)
    if (error) throw error
  }
  // 电表读数和谁都没有外键，放哪儿都行；centi_kwh 本来就是整数，不过换算
  await upsertMeterReadings(snap.meter_readings, up)
  await upsertMeterNotes(snap.meter_notes, up)
  await upsertMeterDays(snap.meter_days, up)
  await upsertPrefs(snap.prefs, up)
  await upsertChangeLog(snap.change_log, up)
  const parents = snap.categories.filter((c) => !c.parent_id)
  const children = snap.categories.filter((c) => c.parent_id)
  const p = await supabase.from('categories').upsert(parents, up)
  if (p.error) throw p.error
  if (children.length) {
    const ch = await supabase.from('categories').upsert(children, up)
    if (ch.error) throw ch.error
  }
  const rows = snap.transactions.map(txToRow)
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('transactions').upsert(rows.slice(i, i + 500), up)
    if (error) throw error
  }
}

// ---------- 登录 ----------

export async function signIn(email: string, password: string): Promise<void> {
  const { error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) throw error
}

/** 修改当前登录账号的密码 */
export async function changePassword(newPassword: string, currentPassword: string): Promise<void> {
  // 先用当前密码登一次：拿着解锁的手机（或偷到一份 token）不该能直接改密码锁死账号。
  // 服务端那道「改密码要求当前密码」是另一层，这里不依赖它
  const { data } = await supabase.auth.getUser()
  const email = data.user?.email
  if (!email) throw new Error('Auth session missing!')
  const check = await supabase.auth.signInWithPassword({ email, password: currentPassword })
  if (check.error) throw new Error('当前密码不对')
  const { error } = await supabase.auth.updateUser({ password: newPassword })
  if (error) throw error
}

export async function signOut(): Promise<void> {
  // scope: 'local' 只退这台设备这个 App：默认的 global 会把同一个账号的其他设备、同一个项目里的交易日志一起踢下线
  const { error } = await supabase.auth.signOut({ scope: 'local' })
  if (error) {
    // 断网（或 token 已过期）时服务端那一步会失败，supabase-js 不清本机的会话，联网后就自动登回去了——
    // 用户明明点了退出。本机的会话钥匙直接删掉，退出就是退出
    try {
      for (const k of Object.keys(localStorage)) if (/^sb-.*-auth-token/.test(k)) localStorage.removeItem(k)
    } catch {
      /* 存储被禁用 */
    }
  }
}

/**
 * 读每日自动备份的状态。备份脚本（另一个私有仓库）推送成功后，用同一个账号把
 * `{ at, transactions, accounts, categories }` 写进 Supabase Auth 的 user_metadata.backup。
 *
 * ★ 必须用 `auth.getUser()`，不能用 `auth.getSession()`。
 *   getSession() 读的是本机存着的那份 JWT，metadata 是**签发那一刻**烤进去的；
 *   备份脚本在服务端改了 user_metadata 之后，本机这份要等 token 刷新（默认一小时，
 *   而且 App 长时间不打开根本不会刷）才会变。用 getSession() 的话，页面上会长期显示
 *   昨天甚至上周的备份时间——恰恰是「备份停了」时最不能骗人的那个数字。
 *   getUser() 走一次网络问服务端要最新的 user，慢一点，但一天只调一次。
 *
 * 读不到（网络不通、登录过期）返回 null 并把错误交给 onFail：页面不该因为这个崩，
 * 但「读不到状态」和「从来没备份过」要显示两句完全不同的话，所以失败得留个痕。
 */
export async function fetchBackupStatus(onFail?: (e: unknown) => void): Promise<BackupStatus | null> {
  try {
    const { data, error } = await supabase.auth.getUser()
    if (error) {
      onFail?.(error)
      return null
    }
    const raw = (data?.user?.user_metadata as { backup?: unknown } | null | undefined)?.backup
    if (!raw || typeof raw !== 'object') return null
    const { at, transactions } = raw as { at?: unknown; transactions?: unknown }
    // 字段不合法就当没有：宁可显示「还没有过自动备份」，也不能把 NaN 或者
    // 「Invalid Date」摆到设置页上，那会让人以为备份坏了而去乱操作。
    if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null
    if (typeof transactions !== 'number' || !Number.isFinite(transactions) || transactions < 0) return null
    return { at, transactions }
  } catch (e) {
    onFail?.(e)
    return null
  }
}

export interface AssistantMsg {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** 助手的服务端回了什么：content 是模型的原话（要求是 JSON，调用方自己校验）；finish 是 stop / length / … */
export interface AssistantReply {
  content: string
  finish: string
}

/** 助手连不上的几种情况，界面上说的话不一样 */
export class AssistantError extends Error {
  kind: 'timeout' | 'network' | 'auth' | 'busy' | 'upstream'
  constructor(kind: AssistantError['kind'], message: string) {
    super(message)
    this.kind = kind
  }
}

/**
 * 记账助手（2026-11-25）：调 Supabase Edge Function「assistant」，它校验登录、带上 DeepSeek 的密钥转发。
 * 密钥只在服务端（Edge Function secret），这里看不到。stage 让服务端选固定的参数（第一步短、分析长一点）。
 * 整个请求最多等 timeoutMs，过了就当网慢（调用方给「去记一笔」）。
 */
export async function callAssistant(stage: 'intent' | 'analysis', messages: AssistantMsg[], signal?: AbortSignal, timeoutMs = 20000): Promise<AssistantReply> {
  await assertSession()
  // 等会话的时候就取消了（关了弹层）：后面才挂监听，收不到那一下
  if (signal?.aborted) throw new AssistantError('network', '已取消')
  const ctl = new AbortController()
  const onAbort = () => ctl.abort()
  signal?.addEventListener('abort', onAbort)
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const { data, error } = await supabase.functions.invoke('assistant', { body: { stage, messages }, signal: ctl.signal })
    if (error) {
      const status = (error as { context?: { status?: number } }).context?.status
      if (status === 401 || status === 403) throw new AssistantError('auth', '登录过期了')
      if (status === 429 || status === 402) throw new AssistantError('busy', '助手暂时用不了')
      if (error.name === 'FunctionsFetchError') throw new AssistantError('network', '连不上')
      throw new AssistantError('upstream', '助手出错了')
    }
    const d = data as { content?: unknown; finish?: unknown } | null
    return { content: typeof d?.content === 'string' ? d.content : '', finish: typeof d?.finish === 'string' ? d.finish : '' }
  } catch (e) {
    if (e instanceof AssistantError) throw e
    if (ctl.signal.aborted) throw new AssistantError(signal?.aborted ? 'network' : 'timeout', signal?.aborted ? '已取消' : '网太慢')
    throw new AssistantError('network', '连不上')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 本机存没存着会话钥匙（不联网、不等换 token）。断网冷启动先靠它决定要不要先把缓存的账本亮出来 */
export function hasStoredSession(): boolean {
  try {
    return Object.keys(localStorage).some((k) => /^sb-.*-auth-token$/.test(k))
  } catch {
    return false
  }
}

/**
 * 有没有登录。getSession 在 JWT 过期时会去换 token，断网时 supabase-js 先退避重试约 25 秒才放弃，
 * 放弃后本机的会话并不会删（只有服务端明确说「刷新令牌无效」才删）。所以换不到 token 但钥匙还在 = 离线态，
 * 仍算登录着：同步走失败重试，写入进待传队列。以前这里直接返回 false，离线冷启动会卡 25 秒然后进登录页，离线记不了账。
 */
export async function hasSession(): Promise<boolean> {
  const { data } = await supabase.auth.getSession()
  if (data.session) return true
  return hasStoredSession()
}

export function onAuthChange(cb: (signedIn: boolean) => void): () => void {
  const { data } = supabase.auth.onAuthStateChange((_event, session) => cb(Boolean(session)))
  return () => data.subscription.unsubscribe()
}

export { configured } from './supabase'
