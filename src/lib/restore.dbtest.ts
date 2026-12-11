// 备份与恢复的数据库集成测试。
//
// 这里跑的是**真的 Postgres**（PGlite 把 Postgres 编译成 WASM，跑在内存里），
// 真的执行 supabase/migrations/ 下的建表脚本，真的受那些外键、唯一索引和触发器约束。
// 不联网，不碰任何真实数据。
//
// 为什么非要这样测：备份能不能恢复，取决于数据库的约束怎么反应——
// 「同名不同 id 会不会撞唯一索引」「删除顺序反了会不会被拒绝」这类事，
// 用假的 api 层怎么测都测不出来，只有真的跑一遍才知道。而这条路一旦是断的，
// 只会在真出事那天暴露。跑法：npm run test:db
import { PGlite } from '@electric-sql/pglite'
import { beforeAll, describe, expect, it } from 'vitest'
import mig0001 from '../../supabase/migrations/0001_init.sql?raw'
import mig0002 from '../../supabase/migrations/0002_optional_account.sql?raw'
import mig0003 from '../../supabase/migrations/0003_category_note.sql?raw'
import mig0004 from '../../supabase/migrations/0004_credit_accounts.sql?raw'
import mig0005 from '../../supabase/migrations/0005_installments.sql?raw'
import mig0006 from '../../supabase/migrations/0006_repay_day_and_settles.sql?raw'
import mig0007 from '../../supabase/migrations/0007_facade_offset.sql?raw'
import mig0008 from '../../supabase/migrations/0008_defer_after_repay.sql?raw'
import mig0009 from '../../supabase/migrations/0009_hidden_transaction.sql?raw'
import mig0010 from '../../supabase/migrations/0010_facade_adjusts.sql?raw'
import mig0011 from '../../supabase/migrations/0011_meter_readings.sql?raw'
import mig0012 from '../../supabase/migrations/0012_offset_transaction.sql?raw'
import mig0013 from '../../supabase/migrations/0013_meter_notes.sql?raw'
import mig0014 from '../../supabase/migrations/0014_prefs.sql?raw'
import mig0015 from '../../supabase/migrations/0015_due_shift.sql?raw'
import mig0016 from '../../supabase/migrations/0016_settle_parts.sql?raw'
import mig0017 from '../../supabase/migrations/0017_change_log.sql?raw'
import mig0018 from '../../supabase/migrations/0018_prepaid.sql?raw'
import mig0019 from '../../supabase/migrations/0019_meter_days.sql?raw'
import migrateSql from '../../scripts/migrate-facade.sql?raw'
import type { Account, Snapshot, Transaction } from '../types'
import { migrateFacade } from './facade'
import { centsFromDb, centsToDb } from './money'
import { validateImport } from './validate'

// Supabase 才有的东西，本地补一份最小替身。被测的是我们自己的表结构与约束。
const SHIM = `
create role authenticated;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now());
insert into auth.users default values;
create function auth.uid() returns uuid language sql stable as $$ select id from auth.users order by created_at limit 1 $$;
`

async function freshDb(): Promise<PGlite> {
  const db = new PGlite()
  await db.exec(SHIM)
  await db.exec(mig0001)
  await db.exec(mig0002)
  await db.exec(mig0003)
  await db.exec(mig0004)
  await db.exec(mig0005)
  await db.exec(mig0006)
  await db.exec(mig0007)
  await db.exec(mig0008)
  await db.exec(mig0009)
  await db.exec(mig0010)
  await db.exec(mig0011)
  await db.exec(mig0012)
  await db.exec(mig0013)
  await db.exec(mig0014)
  await db.exec(mig0015)
  await db.exec(mig0016)
  await db.exec(mig0017)
  await db.exec(mig0018)
  await db.exec(mig0019)
  return db
}

type Row = Record<string, unknown>
const q = async (db: PGlite, sql: string, params: unknown[] = []): Promise<Row[]> => (await db.query(sql, params)).rows as Row[]
const count = async (db: PGlite, table: string): Promise<number> => Number((await q(db, `select count(*)::int as n from ${table}`))[0].n)

interface Snap {
  accounts: Row[]
  categories: Row[]
  transactions: Row[]
  facade_adjusts: Row[]
  /** 0011。可缺：老的调用点只喂四张表，和 importAll 里 `?? []` 一个意思 */
  meter_readings?: Row[]
  /** 0013。可缺，同上 */
  meter_notes?: Row[]
  /** 0019。可缺，同上 */
  meter_days?: Row[]
  /** 0014。可缺，同上 */
  prefs?: Row[]
  /** 0017。可缺，同上 */
  change_log?: Row[]
}

/** 对应 csv.ts 的 buildJson：库里存的是「元」，备份文件里是整数「分」 */
async function exportBackup(db: PGlite): Promise<Snap> {
  return {
    accounts: await q(db, 'select id,name,kind,sort,is_archived,repay_day,facade_offset,defer_after_repay from accounts'),
    categories: await q(db, 'select id,kind,parent_id,name,icon,sort,is_archived,note from categories'),
    transactions: (await q(db, 'select id,date::text as date,type,amount,account_id,to_account_id,category_id,note,installments,settles,hidden,is_offset,due_shift,settle_parts,prepaid_face,prepaid_closed,created_at from transactions')).map((t) => ({
      ...t,
      amount: centsFromDb(t.amount as string),
      prepaid_face: t.prepaid_face == null ? null : centsFromDb(t.prepaid_face as string),
    })),
    // 0010：cents 在库里就是整数分，不换算。bigint 从驱动出来可能是 BigInt，统一收成 number（api.ts 的 rowToFa 同样）
    facade_adjusts: (await q(db, 'select id,account_id,date::text as date,cents,created_at from facade_adjusts')).map((f) => ({ ...f, cents: Number(f.cents) })),
    // 0011：centi_kwh 是整数「0.01 度」（bigint），同样收成 number，不换算；按 id 升序和 api.ts、备份脚本一致
    meter_readings: (await q(db, 'select id,read_at,centi_kwh,created_at from meter_readings order by id')).map((m) => ({ ...m, centi_kwh: Number(m.centi_kwh) })),
    // 0013：day 是 date 列，按字符串取（PostgREST 也是给 YYYY-MM-DD）
    meter_notes: await q(db, 'select id,day::text as day,note,created_at from meter_notes order by id'),
    // 0019：meter 是 smallint、centi_kwh 是 integer，驱动给的就是 number；day 按字符串取
    meter_days: await q(db, 'select id,meter,day::text as day,centi_kwh,note,created_at from meter_days order by id'),
    // 0014：参数，按 id 升序和 api.ts、备份脚本一致
    prefs: await q(db, 'select id,key,value,updated_at from prefs order by id'),
    // 0017：修改和删除记录，items 是 jsonb，驱动直接给对象
    change_log: await q(db, 'select id,at,kind,items from change_log order by id'),
  }
}

/** 对应 api.ts 的 importAll 的前半段：账户 → 外页面校准记录 → 电表读数 → 一级分类 → 二级分类 */
async function importRefs(db: PGlite, snap: Snap): Promise<void> {
  for (const a of snap.accounts) {
    await db.query(
      `insert into accounts (id,name,kind,sort,is_archived,repay_day,facade_offset,defer_after_repay) values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (id) do update set name=excluded.name,kind=excluded.kind,sort=excluded.sort,is_archived=excluded.is_archived,repay_day=excluded.repay_day,facade_offset=excluded.facade_offset,defer_after_repay=excluded.defer_after_repay`,
      [a.id, a.name, a.kind, a.sort, a.is_archived, a.repay_day ?? null, a.facade_offset ?? null, a.defer_after_repay ?? null],
    )
  }
  for (const f of snap.facade_adjusts ?? []) {
    await db.query(
      `insert into facade_adjusts (id,account_id,date,cents,created_at) values ($1,$2,$3,$4,$5)
       on conflict (id) do update set account_id=excluded.account_id,date=excluded.date,cents=excluded.cents`,
      [f.id, f.account_id, f.date, f.cents, f.created_at],
    )
  }
  for (const m of snap.meter_readings ?? []) {
    await db.query(
      `insert into meter_readings (id,read_at,centi_kwh,created_at) values ($1,$2,$3,$4)
       on conflict (id) do update set read_at=excluded.read_at,centi_kwh=excluded.centi_kwh`,
      [m.id, m.read_at, m.centi_kwh, m.created_at],
    )
  }
  for (const n of snap.meter_notes ?? []) {
    await db.query(
      `insert into meter_notes (id,day,note,created_at) values ($1,$2,$3,$4)
       on conflict (id) do update set day=excluded.day,note=excluded.note`,
      [n.id, n.day, n.note, n.created_at],
    )
  }
  for (const d of snap.meter_days ?? []) {
    await db.query(
      `insert into meter_days (id,meter,day,centi_kwh,note,created_at) values ($1,$2,$3,$4,$5,$6)
       on conflict (id) do update set meter=excluded.meter,day=excluded.day,centi_kwh=excluded.centi_kwh,note=excluded.note`,
      [d.id, d.meter, d.day, d.centi_kwh, d.note ?? null, d.created_at],
    )
  }
  for (const p of snap.prefs ?? []) {
    await db.query(
      `insert into prefs (id,key,value,updated_at) values ($1,$2,$3,$4)
       on conflict (id) do update set key=excluded.key,value=excluded.value,updated_at=excluded.updated_at`,
      [p.id, p.key, p.value, p.updated_at],
    )
  }
  for (const e of snap.change_log ?? []) {
    await db.query(
      `insert into change_log (id,at,kind,items) values ($1,$2,$3,$4)
       on conflict (id) do update set at=excluded.at,kind=excluded.kind,items=excluded.items`,
      [e.id, e.at, e.kind, JSON.stringify(e.items)],
    )
  }
  const ordered = [...snap.categories.filter((c) => !c.parent_id), ...snap.categories.filter((c) => c.parent_id)]
  for (const c of ordered) {
    await db.query(
      `insert into categories (id,kind,parent_id,name,icon,sort,is_archived,note) values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (id) do update set kind=excluded.kind,parent_id=excluded.parent_id,name=excluded.name,icon=excluded.icon,sort=excluded.sort,is_archived=excluded.is_archived,note=excluded.note`,
      [c.id, c.kind, c.parent_id, c.name, c.icon, c.sort, c.is_archived, c.note],
    )
  }
}

async function insertTx(db: PGlite, t: Row): Promise<void> {
  await db.query(
    `insert into transactions (id,date,type,amount,account_id,to_account_id,category_id,note,installments,settles,hidden,is_offset,due_shift,settle_parts,prepaid_face,prepaid_closed,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     on conflict (id) do update set date=excluded.date,type=excluded.type,amount=excluded.amount,account_id=excluded.account_id,to_account_id=excluded.to_account_id,category_id=excluded.category_id,note=excluded.note,installments=excluded.installments,settles=excluded.settles,hidden=excluded.hidden,is_offset=excluded.is_offset,due_shift=excluded.due_shift,settle_parts=excluded.settle_parts,prepaid_face=excluded.prepaid_face,prepaid_closed=excluded.prepaid_closed`,
    [t.id, t.date, t.type, centsToDb(t.amount as number), t.account_id, t.to_account_id, t.category_id, t.note, t.installments ?? null, t.settles ?? null, t.hidden ?? null, t.is_offset ?? null, t.due_shift ?? null, t.settle_parts ?? null, t.prepaid_face == null ? null : centsToDb(t.prepaid_face as number), t.prepaid_closed ?? null, t.created_at],
  )
}

/** 对应 api.ts 的 importAll：按 id 合并，父分类先于子分类，金额过 centsToDb */
async function importAll(db: PGlite, snap: Snap): Promise<void> {
  await importRefs(db, snap)
  for (const t of snap.transactions) await insertTx(db, t)
}

/** api.ts 的 importAll 每 500 条流水提交一批，不是事务。这里让第 failAt 批开头断网 */
async function importFailingAtBatch(db: PGlite, snap: Snap, failAt: number, batch = 500): Promise<void> {
  await importRefs(db, snap)
  for (let i = 0, n = 1; i < snap.transactions.length; i += batch, n++) {
    if (n === failAt) throw new Error('网络不通')
    for (const t of snap.transactions.slice(i, i + batch)) await insertTx(db, t)
  }
}

/** 对应 api.ts 的 wipeAll：电表读数 → 外页面校准记录 → 流水 → 二级分类 → 一级分类 → 账户 */
async function wipeAll(db: PGlite): Promise<void> {
  await db.exec('delete from meter_readings where id is not null')
  await db.exec('delete from meter_notes where id is not null')
  await db.exec('delete from prefs where id is not null')
  await db.exec('delete from change_log where id is not null')
  await db.exec('delete from meter_days where id is not null')
  await db.exec('delete from facade_adjusts where id is not null')
  await db.exec('delete from transactions where id is not null')
  await db.exec('delete from categories where parent_id is not null')
  await db.exec('delete from categories where parent_id is null')
  await db.exec('delete from accounts where id is not null')
}

/** 塞几笔覆盖各种边界的流水：大额小数、最小单位 1 分、负数校准、转账、不指定账户 */
async function seed(db: PGlite): Promise<void> {
  const id = async (t: string, n: string) => (await q(db, `select id from ${t} where name=$1`, [n]))[0].id
  const [wx, boc] = [await id('accounts', '微信'), await id('accounts', '中国银行')]
  const [lunch, food, salary] = [await id('categories', '午餐'), await id('categories', '日常餐饮'), await id('categories', '工资/实习')]
  const mk = (d: string, type: string, cents: number, acc: unknown, cat: unknown, to: unknown = null, note: string | null = null) =>
    db.query('insert into transactions (date,type,amount,account_id,to_account_id,category_id,note) values ($1,$2,$3,$4,$5,$6,$7)', [
      d, type, centsToDb(cents), acc, to, cat, note,
    ])
  await mk('2026-09-01', 'expense', 1800, wx, lunch)
  await mk('2026-09-02', 'expense', 484642, boc, food)
  await mk('2026-09-02', 'expense', 5, wx, lunch)
  await mk('2026-09-02', 'expense', 3300, null, lunch)
  await mk('2026-09-03', 'income', 1300000, boc, salary)
  await mk('2026-09-03', 'transfer', 30000, boc, null, wx)
  await mk('2026-09-03', 'adjust', -1084, wx, null, null, '余额校准')
  await mk('2026-09-04', 'adjust', 214874, boc, null, null, '余额校准')
  // 0010：外页面校准记录，一条负的一条正的，cents 直接是整数分
  await db.query('insert into facade_adjusts (account_id,date,cents) values ($1,$2,$3)', [boc, '2026-09-04', -216326])
  await db.query('insert into facade_adjusts (account_id,date,cents) values ($1,$2,$3)', [wx, '2026-09-05', 50000])
  // 0011：电表读数，一条带 +08:00 的（用户在北京时间记的）、一条 UTC 的
  await db.query('insert into meter_readings (read_at,centi_kwh) values ($1,$2)', ['2026-10-02 21:40:00+08:00', 338540])
  await db.query('insert into meter_readings (read_at,centi_kwh) values ($1,$2)', ['2026-10-03T13:40:00Z', 339340])
  // 0013：用电备注，id 由日期推出（App 的 noteIdFor）；带 emoji 的那条按字符数算
  await db.query('insert into meter_notes (id,day,note) values ($1,$2,$3)', ['6d6e6f74-0000-4000-8000-000020261007', '2026-10-07', '没开空调'])
  await db.query('insert into meter_notes (id,day,note) values ($1,$2,$3)', ['6d6e6f74-0000-4000-8000-000020261008', '2026-10-08', '😀'.repeat(100)])
  // 0019：两块表同一天各一行，一行带备注
  await db.query('insert into meter_days (id,meter,day,centi_kwh) values ($1,$2,$3,$4)', ['6d646179-0001-4000-8000-000020261209', 1, '2026-12-09', 917])
  await db.query('insert into meter_days (id,meter,day,centi_kwh,note) values ($1,$2,$3,$4,$5)', ['6d646179-0002-4000-8000-000020261209', 2, '2026-12-09', 304, '开了空调'])
  // 0014：参数，id 是 prefs.ts 登记表写死的；电价「没填」是空串
  await db.query('insert into prefs (id,key,value) values ($1,$2,$3)', ['70726566-0000-4000-8000-000000000001', 'power.avgDays', '7'])
  await db.query('insert into prefs (id,key,value) values ($1,$2,$3)', ['70726566-0000-4000-8000-000000000006', 'power.price', ''])
  // 0017：修改和删除记录，items 里是改之前的原样（带 emoji 的备注）
  await db.query('insert into change_log (id,at,kind,items) values ($1,$2,$3,$4)', [
    'c1000000-0000-4000-8000-000000000001',
    '2026-12-10T01:00:00Z',
    'delete',
    JSON.stringify([{ table: 'transactions', id: 'c2000000-0000-4000-8000-000000000001', before: { id: 'c2000000-0000-4000-8000-000000000001', amount: 2500, note: '拉面😀' } }]),
  ])
}

const byId = (rows: Row[]) => [...rows].sort((a, b) => String(a.id).localeCompare(String(b.id)))

let backup: Snap

beforeAll(async () => {
  const live = await freshDb()
  await seed(live)
  backup = await exportBackup(live)
})

describe('整库恢复', () => {
  it('换新数据库后直接「合并导入」必然失败——这是修复前唯一的路', async () => {
    // 建表脚本会预置 4 个账户和全套分类，用的是新 id；备份里是旧 id 但同名。
    // upsert(onConflict:'id') 不认 unique(user_id,name) 这个索引，第一句就抛 23505。
    const db = await freshDb()
    await expect(importAll(db, backup)).rejects.toMatchObject({ code: '23505' })
  })

  it('先清空再导入能一字不差地还原', async () => {
    const db = await freshDb()
    await wipeAll(db)
    expect(await count(db, 'accounts')).toBe(0)
    expect(await count(db, 'categories')).toBe(0)
    expect(await count(db, 'transactions')).toBe(0)

    await importAll(db, backup)
    const back = await exportBackup(db)
    // 按 id 排序后比较：导出没有稳定排序，行序不同不算差异，逐行逐字段必须相同
    expect(byId(back.accounts)).toEqual(byId(backup.accounts))
    expect(byId(back.categories)).toEqual(byId(backup.categories))
    expect(byId(back.transactions)).toEqual(byId(backup.transactions))
    expect(byId(back.facade_adjusts)).toEqual(byId(backup.facade_adjusts))
    expect(back.facade_adjusts.map((f) => f.cents).sort()).toEqual([-216326, 50000])
    // 电表读数：读数一个 0.01 度都不差，读数时间是同一个时间点
    expect(back.meter_readings).toEqual(backup.meter_readings)
    expect(back.meter_readings!.map((m) => m.centi_kwh).sort()).toEqual([338540, 339340])
    expect(back.meter_readings!.map((m) => new Date(m.read_at as string).toISOString()).sort()).toEqual(['2026-10-02T13:40:00.000Z', '2026-10-03T13:40:00.000Z'])
    // 用电备注：一个字不差，日期还是那一天
    expect(back.meter_notes).toEqual(backup.meter_notes)
    expect(back.meter_notes!.map((n) => n.day)).toEqual(['2026-10-07', '2026-10-08'])
    // 每天用量：一个 0.01 度都不差，没备注的还是 null
    expect(back.meter_days).toEqual(backup.meter_days)
    expect(back.meter_days!.map((d) => [d.meter, d.centi_kwh, d.note])).toEqual([
      [1, 917, null],
      [2, 304, '开了空调'],
    ])
    // 参数：一项不少，空串的电价还是空串（不是 null）
    // 修改和删除记录：jsonb 一个字不差
    expect(back.change_log).toEqual(backup.change_log)
    expect(back.change_log).toHaveLength(1)
    expect(back.prefs).toEqual(backup.prefs)
    expect(back.prefs!.map((p) => [p.key, p.value])).toEqual([
      ['power.avgDays', '7'],
      ['power.price', ''],
    ])
  })

  it('金额往返零误差：大额小数、1 分、负数校准都不能变', async () => {
    const db = await freshDb()
    await wipeAll(db)
    await importAll(db, backup)
    const back = await exportBackup(db)
    const before = new Map(backup.transactions.map((t) => [t.id as string, t.amount]))
    for (const t of back.transactions) expect(t.amount, `id=${t.id}`).toBe(before.get(t.id as string))
    expect([...before.values()]).toEqual(expect.arrayContaining([484642, 5, -1084, 1300000]))
  })
})

describe('清空的顺序', () => {
  it('先删账户会被外键拒绝', async () => {
    const db = await freshDb()
    await seed(db)
    await expect(db.exec('delete from accounts where id is not null')).rejects.toThrow(/RESTRICT|foreign key/i)
  })

  it('留着外页面校准记录去删账户，会被外键拒绝——所以 wipeAll 第一句删的是它', async () => {
    const db = await freshDb()
    await seed(db)
    await db.exec('delete from transactions where id is not null')
    await db.exec('delete from categories where parent_id is not null')
    await db.exec('delete from categories where parent_id is null')
    await expect(db.exec('delete from accounts where id is not null')).rejects.toThrow(/RESTRICT|foreign key/i)
    await db.exec('delete from facade_adjusts where id is not null')
    await db.exec('delete from accounts where id is not null')
    expect(await count(db, 'accounts')).toBe(0)
  })

  it('电表读数和谁都没有外键：留着它照样能删光别的表，所以排第一句纯粹是为了「第一句失败 = 一行没删」', async () => {
    const db = await freshDb()
    await seed(db)
    await db.exec('delete from facade_adjusts where id is not null')
    await db.exec('delete from transactions where id is not null')
    await db.exec('delete from categories where parent_id is not null')
    await db.exec('delete from categories where parent_id is null')
    await db.exec('delete from accounts where id is not null')
    expect(await count(db, 'accounts')).toBe(0)
    expect(await count(db, 'meter_readings')).toBe(2)
    await wipeAll(db)
    expect(await count(db, 'meter_readings')).toBe(0)
  })

  it('只删一级分类、留着二级，会被外键拒绝', async () => {
    const db = await freshDb()
    await seed(db)
    await db.exec('delete from transactions where id is not null')
    await expect(db.exec('delete from categories where parent_id is null')).rejects.toThrow(/RESTRICT|foreign key/i)
  })

  it('二级先于一级删就没问题', async () => {
    const db = await freshDb()
    await seed(db)
    await wipeAll(db)
    expect(await count(db, 'categories')).toBe(0)
  })
})

describe('部分恢复（合并导入）', () => {
  it('找回误删的几笔，同时不动备份之后新记的账，也不产生重复', async () => {
    const db = await freshDb()
    await seed(db)
    const snap = await exportBackup(db)
    const n0 = snap.transactions.length

    // 备份之后又记了一笔
    const wx = (await q(db, "select id from accounts where name='微信'"))[0].id
    const lunch = (await q(db, "select id from categories where name='午餐'"))[0].id
    await db.query(
      'insert into transactions (date,type,amount,account_id,category_id,note) values ($1,$2,$3,$4,$5,$6)',
      ['2026-09-05', 'expense', centsToDb(999), wx, lunch, '备份之后新记的'],
    )
    // 误删两笔
    const victims = (await q(db, "select id from transactions where note is null order by date limit 2")).map((r) => r.id)
    await db.query('delete from transactions where id = any($1)', [victims])
    expect(await count(db, 'transactions')).toBe(n0 - 1)

    await importAll(db, snap)

    expect(await count(db, 'transactions')).toBe(n0 + 1) // 误删的回来了，新记的还在
    for (const v of victims) expect((await q(db, 'select id from transactions where id=$1', [v])).length).toBe(1)
    expect((await q(db, "select id from transactions where note='备份之后新记的'")).length).toBe(1)
    expect((await q(db, 'select id from (select id from transactions group by id having count(*)>1) x')).length).toBe(0)
  })

  it('重复导入同一个文件是安全的（幂等）', async () => {
    const db = await freshDb()
    await wipeAll(db)
    await importAll(db, backup)
    await importAll(db, backup)
    await importAll(db, backup)
    expect(await count(db, 'transactions')).toBe(backup.transactions.length)
    expect(await count(db, 'accounts')).toBe(backup.accounts.length)
  })
})

describe('导入时数据库自己的防线', () => {
  it('支出记到收入分类上会被触发器拒绝', async () => {
    const db = await freshDb()
    const wx = (await q(db, "select id from accounts where name='微信'"))[0].id
    const salary = (await q(db, "select id from categories where name='工资/实习'"))[0].id
    await expect(
      db.query('insert into transactions (date,type,amount,account_id,category_id) values ($1,$2,$3,$4,$5)', ['2026-09-01', 'expense', '10.00', wx, salary]),
    ).rejects.toThrow(/不匹配/)
  })
  it('0012：勾了抵消的那笔分类在另一边才收，普通收支照旧拒收反向分类', async () => {
    const db = await freshDb()
    const wx = (await q(db, "select id from accounts where name='微信'"))[0].id
    const salary = (await q(db, "select id from categories where name='工资/实习'"))[0].id
    const food = (await q(db, "select id from categories where kind='expense' limit 1"))[0].id
    const ins = (type: string, cat: unknown, off: boolean | null) =>
      db.query('insert into transactions (date,type,amount,account_id,category_id,is_offset) values ($1,$2,$3,$4,$5,$6)', ['2026-10-09', type, '10.00', wx, cat, off])
    await ins('income', food, true) // 退款：收入挂支出分类
    await ins('expense', salary, true) // 垫付：支出挂收入分类
    await expect(ins('income', salary, true)).rejects.toThrow(/不匹配/) // 勾了抵消却挂自己那边
    await expect(ins('income', food, false)).rejects.toThrow(/不匹配/)
    await expect(ins('income', food, null)).rejects.toThrow(/不匹配/)
  })

  it('0015：「算本期 / 算下期」只收 0、1 或空', async () => {
    const db = await freshDb()
    const wx = (await q(db, "select id from accounts where name='微信'"))[0].id
    const food = (await q(db, "select id from categories where kind='expense' limit 1"))[0].id
    const ins = (v: number | null) =>
      db.query('insert into transactions (date,type,amount,account_id,category_id,due_shift) values ($1,$2,$3,$4,$5,$6)', ['2026-12-01', 'expense', '10.00', wx, food, v])
    await ins(null)
    await ins(0)
    await ins(1)
    await expect(ins(2)).rejects.toThrow(/tx_due_shift_range/)
    await expect(ins(-1)).rejects.toThrow(/tx_due_shift_range/)
  })

  it('0018：储值到账不能少于实付、只给收支；不挂账户的校准必须挂在储值上', async () => {
    const db = await freshDb()
    const wx = (await q(db, "select id from accounts where name='微信'"))[0].id
    const food = (await q(db, "select id from categories where kind='expense' limit 1"))[0].id
    const ins = (amount: string, face: string | null) =>
      db.query('insert into transactions (date,type,amount,account_id,category_id,prepaid_face) values ($1,$2,$3,$4,$5,$6) returning id', ['2026-12-01', 'expense', amount, wx, food, face])
    await ins('300.00', '335.00')
    await ins('300.00', '300.00')
    await expect(ins('300.00', '299.99')).rejects.toThrow(/tx_prepaid_face/)
    await expect(
      db.query('insert into transactions (date,type,amount,account_id,to_account_id,prepaid_face) values ($1,$2,$3,$4,$5,$6)', ['2026-12-01', 'adjust', '1.00', wx, null, '1.00']),
    ).rejects.toThrow(/tx_prepaid_face/)
    const rid = ((await ins('100.00', null)) as { rows: { id: string }[] }).rows[0].id
    const adj = (settles: string[] | null) => db.query('insert into transactions (date,type,amount,account_id,settles) values ($1,$2,$3,$4,$5)', ['2026-12-02', 'adjust', '-4.00', null, settles])
    await adj([rid])
    await expect(adj(null)).rejects.toThrow(/tx_shape/)
    await expect(adj([])).rejects.toThrow(/tx_shape/)
    // 储值校准存「校准成多少」：可以是 0，不能是负的
    const cal = (face: string) => db.query('insert into transactions (date,type,amount,account_id,settles,prepaid_face) values ($1,$2,$3,$4,$5,$6)', ['2026-12-03', 'adjust', '-96.00', null, [rid], face])
    await cal('80.00')
    await cal('0.00')
    await expect(cal('-1.00')).rejects.toThrow(/tx_prepaid_face/)
  })

  it('转账两边是同一个账户会被 check 约束拒绝', async () => {
    const db = await freshDb()
    const wx = (await q(db, "select id from accounts where name='微信'"))[0].id
    await expect(
      db.query('insert into transactions (date,type,amount,account_id,to_account_id) values ($1,$2,$3,$4,$5)', ['2026-09-01', 'transfer', '10.00', wx, wx]),
    ).rejects.toThrow(/tx_shape/)
  })

  it('分类不能有第三级', async () => {
    const db = await freshDb()
    const lunch = (await q(db, "select id from categories where name='午餐'"))[0].id
    await expect(
      db.query('insert into categories (kind,parent_id,name) values ($1,$2,$3)', ['expense', lunch, '第三级']),
    ).rejects.toThrow(/最多两级/)
  })
})

// ══════════════════════════════════════════════════════════════════════
// 落地前校验（lib/validate.ts）
//
// 这一节要证明的性质只有两条，但它们是整条恢复路上最要紧的两条：
//   A. 凡是校验放行的文件，都能真的写进 Postgres——不会出现「清空了，导不回来」
//   B. 凡是校验拦下的文件，wipeAll 根本不会被调用，云端一行都没动；
//      而且那些文件如果硬导，数据库自己也确实会拒收（证明规则不是编的）
//
// 修复前的真实事故长这样：某条流水的分类 id 在文件里不存在 → 校验只看
// version/id/日期/金额，放行 → 云端清空 → 外键把那条流水拒了 → 最后库里
// categories=1、transactions=0。账本没了。下面 BAD_CASES 里第一条就是它。
// ══════════════════════════════════════════════════════════════════════

const asSnap = (s: Snapshot): Snap => ({
  accounts: s.accounts as unknown as Row[],
  categories: s.categories as unknown as Row[],
  transactions: s.transactions as unknown as Row[],
  facade_adjusts: s.facade_adjusts as unknown as Row[],
  meter_readings: s.meter_readings as unknown as Row[],
  meter_notes: s.meter_notes as unknown as Row[],
  meter_days: s.meter_days as unknown as Row[],
  prefs: s.prefs as unknown as Row[],
  change_log: s.change_log as unknown as Row[],
})

/** 完整走一遍 store.ts 的 restoreSnapshot：**先校验**，不过就一个字节都不动云端；过了才 wipe→import */
async function restore(db: PGlite, file: RawFile): Promise<void> {
  const snap = validateImport(file)
  await wipeAll(db)
  await importAll(db, asSnap(snap))
}

interface RawFile {
  accounts: unknown[]
  categories: unknown[]
  transactions: unknown[]
  facade_adjusts?: unknown[]
  meter_readings?: unknown[]
  meter_notes?: unknown[]
  meter_days?: unknown[]
  prefs?: unknown[]
  change_log?: unknown[]
}

const uid = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`

/**
 * 手工造的一份合法备份，专挑边界：
 * 1 分钱、numeric(12,2) 的上限、负数校准、0 元校准、不指定账户的收支、转账、
 * 二级分类、两个大类下同名的二级分类、支出「其他」与收入「其他」并存、
 * 归档过的账户与分类、smallint 上限的 sort、中文 + emoji + 逗号引号换行的备注、闰年那一天。
 */
function legalBackup(): RawFile {
  const A = { wx: uid(1), boc: uid(2), gone: uid(3), jd: uid(4) }
  const C = { food: uid(11), lunch: uid(12), fun: uid(13), lunch2: uid(14), salary: uid(15), otherE: uid(16), otherI: uid(17), breakfast: uid(18) }
  const t = (n: number, over: Record<string, unknown>): Record<string, unknown> => ({
    id: uid(100 + n),
    date: '2026-09-04',
    type: 'expense',
    amount: 1800,
    account_id: A.wx,
    to_account_id: null,
    category_id: C.lunch,
    note: null,
    installments: null,
    created_at: '2026-09-04T02:00:00.000Z',
    ...over,
  })
  return {
    accounts: [
      { id: A.wx, name: '微信', kind: 'wallet', sort: 1, is_archived: false },
      { id: A.boc, name: '中国银行', kind: 'bank', sort: 2, is_archived: false },
      { id: A.gone, name: '已注销的卡', kind: 'bank', sort: 32767, is_archived: true },
      { id: A.jd, name: '京东白条', kind: 'credit', sort: 5, is_archived: false },
    ],
    categories: [
      { id: C.food, kind: 'expense', parent_id: null, name: '日常餐饮', icon: '🍚', sort: 1, is_archived: false, note: '正常校园吃饭消费' },
      { id: C.lunch, kind: 'expense', parent_id: C.food, name: '午餐', icon: null, sort: 1, is_archived: false, note: null },
      { id: C.breakfast, kind: 'expense', parent_id: C.food, name: '早餐', icon: null, sort: 2, is_archived: true, note: null },
      { id: C.fun, kind: 'expense', parent_id: null, name: '娱乐消费', icon: '🎮', sort: 2, is_archived: false, note: null },
      { id: C.lunch2, kind: 'expense', parent_id: C.fun, name: '午餐', icon: null, sort: 1, is_archived: false, note: '和上面同名但父不同，cat_child_uniq 允许' },
      { id: C.otherE, kind: 'expense', parent_id: null, name: '其他', icon: null, sort: 3, is_archived: false, note: null },
      { id: C.salary, kind: 'income', parent_id: null, name: '工资/实习', icon: '💰', sort: 1, is_archived: false, note: null },
      { id: C.otherI, kind: 'income', parent_id: null, name: '其他', icon: null, sort: 2, is_archived: false, note: null },
    ],
    transactions: [
      t(1, { amount: 1, note: '最小单位 1 分' }),
      t(2, { amount: 999999999999, category_id: C.otherE, note: 'numeric(12,2) 的上限' }),
      t(3, { account_id: null, note: '不指定账户的支出（0002 放开的）' }),
      t(4, { type: 'income', category_id: C.salary, amount: 1300000, account_id: A.boc, note: '实习工资 🎉' }),
      t(5, { type: 'income', category_id: C.otherI, amount: 500, account_id: null, note: '不指定账户的收入' }),
      t(6, { type: 'transfer', category_id: null, account_id: A.boc, to_account_id: A.wx, amount: 30000, note: '转账' }),
      t(7, { type: 'adjust', category_id: null, account_id: A.wx, amount: -1084, note: '余额校准（负数）' }),
      t(8, { type: 'adjust', category_id: null, account_id: A.boc, amount: 0, note: '校准 0 元也是合法的' }),
      t(9, { category_id: C.lunch2, amount: 4500, note: '中文、emoji 🍜🥢、逗号, 引号" 和\n换行都要原样回来' }),
      t(10, { category_id: C.breakfast, amount: 300, note: '记在归档分类上的历史流水' }),
      t(11, { date: '2024-02-29', amount: 250, note: '闰年那一天' }),
      t(12, { account_id: A.gone, amount: 99, note: '记在归档账户上的历史流水' }),
      t(13, { account_id: A.jd, amount: 120000, installments: 3, due_shift: 1, note: '白条分 3 期（0004/0005），定了算下期（0015）' }),
      t(14, { type: 'transfer', category_id: null, account_id: A.boc, to_account_id: A.jd, amount: 40000, settle_parts: [`${uid(113)}#2`, `${uid(113)}#3`], note: '还白条，勾了第 2、3 期（0016）' }),
      t(15, { type: 'adjust', category_id: null, account_id: A.jd, amount: 500, settles: [uid(114)], note: '还款差额：挂在那笔还款上的校准（settles 存还款 id）' }),
      t(16, { account_id: A.jd, amount: 2080, due_shift: 0, note: '定了算本期（0015）' }),
      t(17, { amount: 30000, prepaid_face: 33500, note: '储值：充 300 送 35（0018）' }),
      t(18, { account_id: null, amount: 2000, settles: [uid(117)], note: '扣储值：不挂账户，settles 指那笔储值' }),
      t(19, { type: 'adjust', category_id: null, account_id: null, amount: -400, settles: [uid(117)], prepaid_face: 31100, note: '储值校准：不挂账户的 adjust（0018 放宽 tx_shape），prepaid_face = 校准成多少' }),
      t(20, { type: 'income', category_id: C.otherI, amount: 120000, prepaid_face: 120000, prepaid_closed: true, note: '收入储值、不再抵扣' }),
    ],
    // 0010：一条迁移出来的（记在 2000-01-01）、一条人做的；负数、正数各一
    facade_adjusts: [
      { id: uid(201), account_id: A.boc, date: '2000-01-01', cents: -1452, created_at: '2000-01-01T00:00:00.000Z' },
      { id: uid(202), account_id: A.wx, date: '2026-09-04', cents: 800000, created_at: '2026-09-04T03:00:00.000Z' },
    ],
    // 0011：新电表的 0、一条普通的、一条 JS 能精确表示的最大整数（bigint 装得下，校验的上限就是它）
    meter_readings: [
      { id: uid(301), read_at: '2026-10-01T00:00:00.000Z', centi_kwh: 0, created_at: '2026-10-01T00:00:05.000Z' },
      { id: uid(302), read_at: '2026-10-03T13:40:00.000Z', centi_kwh: 339340, created_at: '2026-10-03T13:40:05.000Z' },
      { id: uid(303), read_at: '2026-10-03T14:00:00.000Z', centi_kwh: Number.MAX_SAFE_INTEGER, created_at: '2026-10-03T14:00:05.000Z' },
    ],
    // 0013：一条普通的、一条正好 100 个 emoji（数据库按字符数算，200 个 UTF-16 码元也收）
    meter_notes: [
      { id: '6d6e6f74-0000-4000-8000-000020261007', day: '2026-10-07', note: '没开空调', created_at: '2026-10-07T12:00:00.000Z' },
      { id: '6d6e6f74-0000-4000-8000-000020261008', day: '2026-10-08', note: '😀'.repeat(100), created_at: '2026-10-08T12:00:00.000Z' },
    ],
    // 0019：0 度、上限 1000000（一万度）、编号 99、备注正好 100 个 emoji
    meter_days: [
      { id: '6d646179-0001-4000-8000-000020261201', meter: 1, day: '2026-12-01', centi_kwh: 0, note: null, created_at: '2026-12-11T00:00:00.000Z' },
      { id: '6d646179-0002-4000-8000-000020261201', meter: 2, day: '2026-12-01', centi_kwh: 1000000, note: '😀'.repeat(100), created_at: '2026-12-11T00:00:01.000Z' },
      { id: '6d646179-0099-4000-8000-000020261202', meter: 99, day: '2026-12-02', centi_kwh: 917, note: '开了空调', created_at: '2026-12-11T08:00:02+08:00' },
    ],
    // 0014：一项普通的、一项空串（电价没填）、一项名字正好 64 个字、值正好 200 个 emoji（按字符数算）
    prefs: [
      { id: '70726566-0000-4000-8000-000000000001', key: 'power.avgDays', value: '7', updated_at: '2026-11-09T05:00:00.000Z' },
      { id: '70726566-0000-4000-8000-000000000006', key: 'power.price', value: '', updated_at: '2026-11-09T05:01:00.000Z' },
      { id: '70726566-0000-4000-8000-000000000099', key: '键'.repeat(64), value: '😀'.repeat(200), updated_at: '2026-11-09T05:02:00+08:00' },
    ],
    // 0017：一次删除（带一笔流水的原样）、一次修改（还款和它新加出来的差额，before 为 null）、一次删读数
    change_log: [
      { id: uid(901), at: '2026-12-10T01:00:00.000Z', kind: 'delete', items: [{ table: 'transactions', id: uid(902), before: { id: uid(902), date: '2026-12-09', type: 'expense', amount: 2500, account_id: null, to_account_id: null, category_id: null, note: '拉面😀', created_at: '2026-12-09T04:00:00.000Z' } }] },
      { id: uid(903), at: '2026-12-10T01:01:00.000Z', kind: 'edit', items: [{ table: 'transactions', id: uid(904), before: { id: uid(904), amount: 3000, settle_parts: [`${uid(905)}#2`] } }, { table: 'transactions', id: uid(906), before: null }] },
      { id: uid(907), at: '2026-12-10T09:02:00+08:00', kind: 'delete', items: [{ table: 'meter_readings', id: uid(908), before: { id: uid(908), read_at: '2026-12-10T01:00:00.000Z', centi_kwh: 1234560, created_at: '2026-12-10T01:00:00.000Z' } }] },
    ],
  }
}

const clone = (f: RawFile): RawFile => JSON.parse(JSON.stringify(f)) as RawFile

/** 「硬导」那一组共用的库：每次用之前清干净，上一条留下的半截数据不会串味 */
let hardDb: PGlite | null = null
async function hardImportDb(): Promise<PGlite> {
  hardDb ??= await freshDb()
  await wipeAll(hardDb)
  return hardDb
}

/** created_at 在 PGlite 里回来是 Date 对象，比较前统一成 ISO 字符串 */
const isoTx = (rows: Row[]): Row[] => byId(rows).map((r) => ({ ...r, created_at: new Date(r.created_at as string).toISOString() }))

interface BadCase {
  name: string
  mutate: (f: RawFile) => void
  msg: RegExp
  /** 这条规则是不是数据库自己也会拒（逐行 upsert 能复现的那种） */
  dbRejects: boolean
}

const BAD_CASES: BadCase[] = [
  {
    name: '流水的分类 id 在文件里不存在（压测复现的那个）',
    mutate: (f) => ((f.transactions[0] as Row).category_id = uid(90)),
    msg: /分类在这个文件里找不到/,
    dbRejects: true,
  },
  { name: '流水的账户 id 在文件里不存在', mutate: (f) => ((f.transactions[0] as Row).account_id = uid(91)), msg: /账户在这个文件里找不到/, dbRejects: true },
  { name: '日期是 2025-02-30', mutate: (f) => ((f.transactions[0] as Row).date = '2025-02-30'), msg: /这一天不存在/, dbRejects: true },
  { name: '日期是 2025-13-45', mutate: (f) => ((f.transactions[0] as Row).date = '2025-13-45'), msg: /这一天不存在/, dbRejects: true },
  { name: '日期是 0000-00-00', mutate: (f) => ((f.transactions[0] as Row).date = '0000-00-00'), msg: /这一天不存在/, dbRejects: true },
  { name: '支出没有分类（tx_shape）', mutate: (f) => ((f.transactions[0] as Row).category_id = null), msg: /但没有分类/, dbRejects: true },
  {
    name: '支出填了转入账户（tx_shape）',
    mutate: (f) => ((f.transactions[0] as Row).to_account_id = uid(2)),
    msg: /却填了转入账户/,
    dbRejects: true,
  },
  { name: '支出金额是 0（tx_shape）', mutate: (f) => ((f.transactions[0] as Row).amount = 0), msg: /必须大于 0/, dbRejects: true },
  {
    name: '转账两边是同一个账户（tx_shape）',
    mutate: (f) => ((f.transactions[5] as Row).to_account_id = (f.transactions[5] as Row).account_id),
    msg: /转出和转入却是同一个账户/,
    dbRejects: true,
  },
  { name: '转账没有转入账户（tx_shape）', mutate: (f) => ((f.transactions[5] as Row).to_account_id = null), msg: /没有转入账户/, dbRejects: true },
  { name: '校准没有账户（0002 的 tx_shape）', mutate: (f) => ((f.transactions[6] as Row).account_id = null), msg: /但没有账户/, dbRejects: true },
  {
    name: '支出记在收入分类上（tx_category_kind_guard）',
    mutate: (f) => ((f.transactions[0] as Row).category_id = uid(15)),
    msg: /这个收入分类上/,
    dbRejects: true,
  },
  {
    name: '分类有第三级（categories_depth_guard）',
    mutate: (f) => f.categories.push({ id: uid(19), kind: 'expense', parent_id: uid(12), name: '食堂', icon: null, sort: 1, is_archived: false, note: null }),
    msg: /最多两级/,
    dbRejects: true,
  },
  {
    name: '父子分类的 kind 不一致（categories_depth_guard）',
    mutate: (f) => ((f.categories[1] as Row).kind = 'income'),
    msg: /父子必须一致/,
    dbRejects: true,
  },
  {
    name: '两个同 kind 的一级分类重名（cat_root_uniq）',
    mutate: (f) => f.categories.push({ id: uid(20), kind: 'expense', parent_id: null, name: '日常餐饮', icon: null, sort: 9, is_archived: false, note: null }),
    msg: /重名/,
    dbRejects: true,
  },
  {
    name: '同一个上级下两个二级分类重名（cat_child_uniq）',
    mutate: (f) => f.categories.push({ id: uid(21), kind: 'expense', parent_id: uid(11), name: '午餐', icon: null, sort: 9, is_archived: false, note: null }),
    msg: /同一个上级/,
    dbRejects: true,
  },
  {
    name: '两个同名账户（accounts unique(user_id,name)）',
    mutate: (f) => f.accounts.push({ id: uid(5), name: '微信', kind: 'bank', sort: 9, is_archived: false }),
    msg: /同名账户/,
    dbRejects: true,
  },
  { name: '金额超出 numeric(12,2)', mutate: (f) => ((f.transactions[0] as Row).amount = 1_000_000_000_000), msg: /超出数据库能存的范围/, dbRejects: true },
  { name: '金额写成「元」（12.5 而不是 1250）', mutate: (f) => ((f.transactions[0] as Row).amount = 12.5), msg: /整数分/, dbRejects: true },
  { name: 'id 不是 UUID', mutate: (f) => ((f.transactions[0] as Row).id = 't1'), msg: /UUID/, dbRejects: true },
  { name: 'sort 超出 smallint', mutate: (f) => ((f.accounts[0] as Row).sort = 40000), msg: /排序值/, dbRejects: true },
  { name: 'created_at 不是时间', mutate: (f) => ((f.transactions[0] as Row).created_at = '刚才'), msg: /记录时间/, dbRejects: true },
  {
    // 逐行 upsert 复现不了（第二行会把第一行覆盖掉），真实的批量 upsert 会报 21000，
    // 下面「重复 id」那条用一句真的多行 insert 单独证明
    name: '同一个 id 在文件里出现两次',
    mutate: (f) => f.transactions.push({ ...(f.transactions[0] as Row) }),
    msg: /重复/,
    dbRejects: false,
  },
  // 0010 外页面校准记录
  { name: '外页面校准用的账户在文件里不存在', mutate: (f) => ((f.facade_adjusts![0] as Row).account_id = uid(92)), msg: /外页面校准.*账户在这个文件里找不到/, dbRejects: true },
  { name: '外页面校准的金额不是整数分', mutate: (f) => ((f.facade_adjusts![0] as Row).cents = 12.5), msg: /外页面校准.*整数分/, dbRejects: false },
  { name: '外页面校准的日期是 2025-02-30', mutate: (f) => ((f.facade_adjusts![0] as Row).date = '2025-02-30'), msg: /外页面校准.*这一天不存在/, dbRejects: true },
  { name: '外页面校准没有账户', mutate: (f) => ((f.facade_adjusts![0] as Row).account_id = null), msg: /外页面校准.*没有账户/, dbRejects: true },
  { name: '两条外页面校准同一个 id', mutate: (f) => f.facade_adjusts!.push({ ...(f.facade_adjusts![0] as Row) }), msg: /外页面校准.*重复/, dbRejects: false },
  // 0011 电表读数
  { name: '电表读数是负数（centi_kwh check (>= 0)）', mutate: (f) => ((f.meter_readings![1] as Row).centi_kwh = -1), msg: /电表读数.*读数不对/, dbRejects: true },
  // 实测（PGlite，2026-10-03）：小数参数写进 bigint 列报 invalid input syntax for type bigint: "3393.4"，不会悄悄取整
  { name: '电表读数写成「度」（3393.4 而不是 339340）', mutate: (f) => ((f.meter_readings![1] as Row).centi_kwh = 3393.4), msg: /电表读数.*整数/, dbRejects: true },
  { name: '电表读数时间是 2025-02-30', mutate: (f) => ((f.meter_readings![1] as Row).read_at = '2025-02-30T10:00:00Z'), msg: /电表读数.*读数时间/, dbRejects: true },
  { name: '两条电表读数同一个 id', mutate: (f) => f.meter_readings!.push({ ...(f.meter_readings![1] as Row) }), msg: /电表读数.*重复/, dbRejects: false },
  // 0013 用电备注
  { name: '用电备注 101 个字（check char_length between 1 and 100）', mutate: (f) => ((f.meter_notes![0] as Row).note = '字'.repeat(101)), msg: /用电备注.*1 到 100 个字/, dbRejects: true },
  { name: '用电备注是空的', mutate: (f) => ((f.meter_notes![0] as Row).note = ''), msg: /用电备注.*1 到 100 个字/, dbRejects: true },
  { name: '用电备注的日期是 2025-02-30', mutate: (f) => ((f.meter_notes![0] as Row).day = '2025-02-30'), msg: /用电备注.*这一天不存在/, dbRejects: true },
  // 0014 参数
  { name: '每日用电的电表编号是 0（check meter between 1 and 99）', mutate: (f) => ((f.meter_days![0] as Row).meter = 0), msg: /每日用电.*电表编号/, dbRejects: true },
  { name: '每日用电的电表编号是 100', mutate: (f) => ((f.meter_days![0] as Row).meter = 100), msg: /每日用电.*电表编号/, dbRejects: true },
  { name: '每日用电 1000001（check centi_kwh between 0 and 1000000）', mutate: (f) => ((f.meter_days![0] as Row).centi_kwh = 1000001), msg: /每日用电.*用电量/, dbRejects: true },
  { name: '每日用电是负的', mutate: (f) => ((f.meter_days![0] as Row).centi_kwh = -1), msg: /每日用电.*用电量/, dbRejects: true },
  { name: '每日用电的备注是空串（check note is null or between 1 and 100）', mutate: (f) => ((f.meter_days![0] as Row).note = ''), msg: /每日用电.*1 到 100 个字/, dbRejects: true },
  { name: '每日用电的备注 101 个字', mutate: (f) => ((f.meter_days![0] as Row).note = '字'.repeat(101)), msg: /每日用电.*1 到 100 个字/, dbRejects: true },
  { name: '每日用电的日期是 2025-02-30', mutate: (f) => ((f.meter_days![0] as Row).day = '2025-02-30'), msg: /每日用电.*这一天不存在/, dbRejects: true },
  { name: '参数的值 201 个字（check char_length(value) <= 200）', mutate: (f) => ((f.prefs![0] as Row).value = '字'.repeat(201)), msg: /参数.*不超过 200 个字/, dbRejects: true },
  { name: '参数的名字是空的（check char_length(key) between 1 and 64）', mutate: (f) => ((f.prefs![0] as Row).key = ''), msg: /参数.*1 到 64 个字/, dbRejects: true },
  { name: '参数的名字 65 个字', mutate: (f) => ((f.prefs![0] as Row).key = '键'.repeat(65)), msg: /参数.*1 到 64 个字/, dbRejects: true },
  { name: '参数的值是 null（value not null）', mutate: (f) => ((f.prefs![0] as Row).value = null), msg: /参数.*不超过 200 个字的文字/, dbRejects: true },
  { name: '参数的修改时间不是时间', mutate: (f) => ((f.prefs![0] as Row).updated_at = '刚才'), msg: /参数.*修改时间/, dbRejects: true },
  { name: '参数的 id 不是 UUID', mutate: (f) => ((f.prefs![0] as Row).id = 'avg'), msg: /参数.*UUID/, dbRejects: true },
  { name: '两项参数同一个 id', mutate: (f) => f.prefs!.push({ ...(f.prefs![0] as Row) }), msg: /参数.*重复/, dbRejects: false },
]

describe('落地前校验：凡是通过的都能真的导进去', () => {
  // 两个 describe 内共用的库：起一个 PGlite（跑三份 migration）要两三秒，
  // 四十多个用例各起一个就是三分钟。校验拦下的用例根本不写库，共用完全安全；
  // 硬导那一组每次先 wipeAll 清干净再开始。
  let shared: PGlite
  let seeded: { a: number; c: number; t: number; m: number; p: number }

  beforeAll(async () => {
    shared = await freshDb()
    await seed(shared)
    seeded = { a: await count(shared, 'accounts'), c: await count(shared, 'categories'), t: await count(shared, 'transactions'), m: await count(shared, 'meter_readings'), p: await count(shared, 'prefs') }
  })

  it('一批覆盖边界的合法样本：校验放行，wipe→import 之后一条不少、一分不差', async () => {
    const db = await freshDb()
    const file = legalBackup()
    const snap = validateImport(file) // 不抛错 = 放行
    await restore(db, file)

    expect(await count(db, 'accounts')).toBe(4)
    expect(await count(db, 'categories')).toBe(8)
    expect(await count(db, 'transactions')).toBe(20)
    expect(await count(db, 'facade_adjusts')).toBe(2)
    expect(await count(db, 'meter_readings')).toBe(3)
    expect(await count(db, 'prefs')).toBe(3)
    expect(await count(db, 'meter_days')).toBe(3)

    const back = await exportBackup(db)
    expect(byId(back.accounts)).toEqual(byId(snap.accounts as unknown as Row[]))
    expect(byId(back.categories)).toEqual(byId(snap.categories as unknown as Row[]))
    expect(isoTx(back.transactions)).toEqual(isoTx(snap.transactions as unknown as Row[]))
    expect(isoTx(back.facade_adjusts)).toEqual(isoTx(snap.facade_adjusts as unknown as Row[]))
    const isoMr = (rows: Row[]) => isoTx(rows).map((r) => ({ ...r, read_at: new Date(r.read_at as string).toISOString() }))
    expect(isoMr(back.meter_readings!)).toEqual(isoMr(snap.meter_readings as unknown as Row[]))
    const isoPf = (rows: Row[]) => byId(rows).map((r) => ({ ...r, updated_at: new Date(r.updated_at as string).toISOString() }))
    expect(isoPf(back.prefs!)).toEqual(isoPf(snap.prefs as unknown as Row[]))
    expect(isoTx(back.meter_days!)).toEqual(isoTx(snap.meter_days as unknown as Row[]))
  })

  it('金额边界逐个核对：1 分、上限、负数校准、0 元校准都不能变样', async () => {
    const db = await freshDb()
    await restore(db, legalBackup())
    const amounts = (await exportBackup(db)).transactions.map((t) => t.amount)
    expect(amounts).toEqual(expect.arrayContaining([1, 999999999999, -1084, 0, 1300000]))
  })

  it('中文、emoji、引号、换行的备注原样回来', async () => {
    const db = await freshDb()
    await restore(db, legalBackup())
    const notes = (await exportBackup(db)).transactions.map((t) => t.note)
    expect(notes).toContain('中文、emoji 🍜🥢、逗号, 引号" 和\n换行都要原样回来')
  })

  it.each(BAD_CASES.map((c) => [c.name, c] as const))('非法样本「%s」：校验就拦下了，wipeAll 根本没被调用', async (_name, c) => {
    const file = clone(legalBackup())
    c.mutate(file)
    await expect(restore(shared, file)).rejects.toThrow(c.msg)

    // 云端一行都没动。修复前这里会是 0 / 0 / 0
    expect(await count(shared, 'accounts')).toBe(seeded.a)
    expect(await count(shared, 'categories')).toBe(seeded.c)
    expect(await count(shared, 'transactions')).toBe(seeded.t)
    expect(await count(shared, 'meter_readings')).toBe(seeded.m)
    expect(await count(shared, 'prefs')).toBe(seeded.p)
  })

  it.each(BAD_CASES.filter((c) => c.dbRejects).map((c) => [c.name, c] as const))('非法样本「%s」硬导进去，Postgres 自己也会拒收', async (_name, c) => {
    // 这条是在证明上面那些规则不是我编的，而是数据库真的会拒。
    // 哪天 migrations 放宽了某条约束，这里会红，提醒回去把校验一起放宽
    const db = await hardImportDb()
    const file = clone(legalBackup())
    c.mutate(file)
    await expect(importAll(db, file as unknown as Snap)).rejects.toThrow()
  })

  it('同一个 id 在文件里出现两次：真实的批量 upsert 会被 Postgres 拒绝', async () => {
    const db = await hardImportDb()
    await expect(
      db.query(
        `insert into accounts (id,name,kind,sort,is_archived) values ($1,$2,'bank',1,false),($1,$3,'bank',2,false)
         on conflict (id) do update set name=excluded.name`,
        [uid(1), '微信', '微信2'],
      ),
    ).rejects.toThrow(/second time/i)
  })

  it('回滚用的那份快照本来就合法：云端自己导出来的东西，喂给校验器是过得去的', async () => {
    // 「失败就退回操作前」靠的是内存里那份快照。它来自云端，所以理论上一定合法——这里把它验掉。
    // 真正的风险不在合法性，而在完整性：本次会话没同步成功过的话，那份快照可能比云端少几条。
    // 那是缺陷 B 的战场（导出前的提醒 + Settings 恢复确认框里的第二条提示）。
    const db = await freshDb()
    await seed(db)
    const snap = await exportBackup(db)
    const iso = <T extends Row>(rows: T[]): T[] => rows.map((r) => ({ ...r, created_at: new Date(r.created_at as string).toISOString() }))
    const asFile: RawFile = {
      ...snap,
      transactions: iso(snap.transactions),
      facade_adjusts: iso(snap.facade_adjusts),
      meter_readings: iso(snap.meter_readings!).map((m) => ({ ...m, read_at: new Date(m.read_at as string).toISOString() })),
      meter_notes: iso(snap.meter_notes!),
      meter_days: iso(snap.meter_days!),
      prefs: snap.prefs!.map((p) => ({ ...p, updated_at: new Date(p.updated_at as string).toISOString() })),
      change_log: snap.change_log!.map((e) => ({ ...e, at: new Date(e.at as string).toISOString() })),
    }
    expect(() => validateImport(asFile)).not.toThrow()
  })
})

// ══════════════════════════════════════════════════════════════════════
// 一次性迁移脚本 scripts/migrate-facade.sql（老偏移量 → facade_adjusts）
//
// 云端只跑一次，但跑之前得先在真 Postgres 上证明它和 facade.ts 的 migrateFacade 算的是同一批行：
// 那个 TS 函数被 facade.book.test.ts 拿随机账本证明过「迁移前后曲线逐点不变」，
// SQL 只要和它逐行相等，云端迁移就继承了同一条保证。
// ══════════════════════════════════════════════════════════════════════

describe('一次性迁移脚本：SQL 和 migrateFacade 逐行相等', () => {
  /** 老模型的库：两个修饰过的账户、一个没修饰的、一个白条，各种校准都来一点 */
  async function legacyDb(): Promise<{ db: PGlite; accounts: Account[]; txs: Transaction[] }> {
    const db = await freshDb()
    await seed(db)
    await db.exec('delete from facade_adjusts where id is not null') // seed 里那两条是新模型的，这里要的是「迁移前」
    const id = async (n: string) => (await q(db, 'select id from accounts where name=$1', [n]))[0].id
    const [wx, boc, ali] = [await id('微信'), await id('中国银行'), await id('支付宝')]
    await db.query('update accounts set facade_offset=$1 where id=$2', [-216326, boc]) // 修饰过：偏移量 + 校准 214874 = −1452
    await db.query('update accounts set facade_offset=$1 where id=$2', [-639100, ali]) // 修饰过，正好抵消 → 不该写记录
    await db.query("insert into transactions (date,type,amount,account_id,note) values ('2026-09-07','adjust',$1,$2,'余额校准')", [centsToDb(639100), ali])
    await db.query("insert into transactions (date,type,amount,account_id,note,hidden) values ('2026-09-08','adjust',$1,$2,'藏起来的',true)", [centsToDb(-100), boc]) // 藏掉的不算
    await db.query("insert into transactions (date,type,amount,account_id,note) values ('2026-09-09','adjust',$1,$2,'0 元')", [centsToDb(0), wx]) // 0 元不写
    // 0004 可能已经预置了京东白条，有就用，没有再建
    const jd = (await q(db, "select id from accounts where name='京东白条'"))[0]?.id ?? (await q(db, "insert into accounts (name,kind,repay_day) values ('京东白条','credit',17) returning id"))[0].id
    await db.query("insert into transactions (date,type,amount,account_id,note) values ('2026-09-10','adjust',$1,$2,'白条校准')", [centsToDb(5000), jd]) // 白条不参与
    const snap = await exportBackup(db)
    const accounts = snap.accounts as unknown as Account[]
    const txs = (snap.transactions as unknown as Transaction[]).map((t) => ({ ...t, created_at: new Date(t.created_at).toISOString(), hidden: t.hidden ?? null }))
    return { db, accounts, txs }
  }
  const pick = (rows: Row[]) => byId(rows).map((r) => ({ id: r.id, account_id: r.account_id, date: r.date, cents: Number(r.cents), created_at: new Date(r.created_at as string).toISOString() }))

  it('跑一遍：写出来的行和 migrateFacade 一模一样（id、账户、日期、分、记录时间）', async () => {
    const { db, accounts, txs } = await legacyDb()
    const want = migrateFacade(accounts, txs)
    expect(want.length).toBe(2) // 中国银行一条 EPOCH，微信一条孪生；支付宝抵消、藏掉的、0 元、白条都不写
    await db.exec(migrateSql)
    const got = pick((await exportBackup(db)).facade_adjusts)
    expect(got).toEqual(pick(want as unknown as Row[]))
    // 迁移只加行：老列一个字没动
    expect((await q(db, 'select facade_offset from accounts where name=$1', ['中国银行']))[0].facade_offset).toBe(-216326)
  })

  it('重复跑不翻倍：id 由来源推出，第二次全部撞上 on conflict do nothing', async () => {
    const { db } = await legacyDb()
    await db.exec(migrateSql)
    const once = pick((await exportBackup(db)).facade_adjusts)
    await db.exec(migrateSql)
    expect(pick((await exportBackup(db)).facade_adjusts)).toEqual(once)
  })

  it('老备份文件（没有 facade_adjusts 这一节）导入后算出来的也是同一批 id：和云端迁移过的行合并不会翻倍', async () => {
    const { db, accounts, txs } = await legacyDb()
    await db.exec(migrateSql)
    // 老文件 = 迁移前导出的三张表；parseImport 会用 migrateFacade 补上第四节（csv.test.ts 守那一步），这里直接拿函数结果
    const synthesized = migrateFacade(accounts, txs)
    await importAll(db, { accounts: [], categories: [], transactions: [], facade_adjusts: synthesized as unknown as Row[] })
    expect(await count(db, 'facade_adjusts')).toBe(synthesized.length)
  })
})

describe('导入中途断网的回滚', () => {
  it('第二批就断网：拿操作前的快照回滚，条数与内容一分不差地回到操作前', async () => {
    const db = await freshDb()
    await seed(db)
    // 造够 600 条，让导入真的走到第二批（api.ts 是 500 条一批，不是事务）
    const wx = (await q(db, "select id from accounts where name='微信'"))[0].id
    const lunch = (await q(db, "select id from categories where name='午餐'"))[0].id
    await db.query(
      `insert into transactions (id,date,type,amount,account_id,category_id,note)
       select gen_random_uuid(), date '2026-01-01' + (i % 300), 'expense', ((i % 5000) + 1)::numeric / 100, $1, $2, '第 ' || i || ' 笔'
       from generate_series(1, 600) i`,
      [wx, lunch],
    )

    // 操作前的样子。store.ts 在 wipeAll 之前留在内存里的就是这一份
    const before = await exportBackup(db)
    const n0 = before.transactions.length

    // 要恢复的文件：同一批 id，但金额全都不一样（模拟「回到备份那一刻」）
    const file: Snap = { ...before, transactions: before.transactions.map((t) => ({ ...t, amount: (t.amount as number) + 7 })) }

    await wipeAll(db)
    await expect(importFailingAtBatch(db, file, 2)).rejects.toThrow('网络不通')
    // 断网时的现场：第一批 500 条已经进去了，剩下的没了。修复前用户就停在这里
    expect(await count(db, 'transactions')).toBe(500)

    // ── 回滚：照 store.ts 做的，用操作前的快照 upsert 一遍（只覆盖，不删任何东西）──
    await importAll(db, before)

    const after = await exportBackup(db)
    expect(after.transactions).toHaveLength(n0)
    expect(byId(after.accounts)).toEqual(byId(before.accounts))
    expect(byId(after.categories)).toEqual(byId(before.categories))
    expect(isoTx(after.transactions)).toEqual(isoTx(before.transactions))
  })

  it('回滚连已经被写坏的那 500 条也一起改回来，不是只补上缺的', async () => {
    const db = await freshDb()
    await seed(db)
    const before = await exportBackup(db)
    const file: Snap = { ...before, transactions: before.transactions.map((t) => ({ ...t, amount: 999, note: '被写坏的' })) }

    await wipeAll(db)
    // 8 条流水，batch=4，第二批断网 → 前 4 条已经被写成错的
    await expect(importFailingAtBatch(db, file, 2, 4)).rejects.toThrow('网络不通')
    expect(await count(db, 'transactions')).toBe(4)
    expect((await q(db, "select id from transactions where note='被写坏的'")).length).toBe(4)

    await importAll(db, before)
    expect((await q(db, "select id from transactions where note='被写坏的'")).length).toBe(0)
    expect(isoTx((await exportBackup(db)).transactions)).toEqual(isoTx(before.transactions))
  })
})
