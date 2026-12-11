-- 0019：用电记录按天记（2026-12-11，用户：「计入差额，而不是读数」「原来的读数就不用管了」）。
--
-- 一块表一天一行 = 那天用了多少（南网 App 上的日用电量，第二天才出）。不是电表读数：0011 的 meter_readings、
-- 0013 的 meter_notes 留在库里不动、App 不再显示；备注改成写在这一行的 note 上（一块表一天一条）。
-- meter 是电表编号（参数 power.meters 里那块表的 no，1 起，永远不改、不复用）。没有电表表：名字和计价方式存在参数里。
-- id 由「表 + 日期」推出（App 的 powerDays.dayIdFor：6d646179-000M-4000-8000-0000YYYYMMDD），
-- 不加 unique(user_id, meter, day)：理由同 0013（合并导入的 ignoreDuplicates 只认主键，撞第二个约束整批失败）。
-- 单独一张表，不引用任何表。回退旧版本时旧代码看不见它（用电页回到读数那一版），记录只是暂时不显示。
create table if not exists public.meter_days (
  id         uuid primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  meter      smallint not null check (meter between 1 and 99),
  day        date not null,
  centi_kwh  integer not null check (centi_kwh between 0 and 1000000),
  note       text check (note is null or char_length(note) between 1 and 100),
  created_at timestamptz not null default now()
);
create index if not exists md_user_day_idx on public.meter_days (user_id, day);

alter table public.meter_days enable row level security;
drop policy if exists own_rows on public.meter_days;
create policy own_rows on public.meter_days for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
