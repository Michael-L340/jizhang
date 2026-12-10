-- 0017：设置 → 修改和删除记录（2026-12-10，用户：「修改也计入，修改+删除，二十个」）。
--
-- 一行 = 一次修改或删除：items 是这次动到的每一条记录「改之前的样子」（[{table, id, before}]），
-- 白条还款连带的差额校准和那笔还款在同一行里，恢复时一起回去。before 为 null = 这次操作里新加出来的（恢复时删掉）。
-- 只留最近几十行，多的由 App 删掉。
-- 单独一张表，不引用任何表：被记的那几条可能已经删了。回退旧版本时旧代码看不见它，什么都不影响。
-- 不加 unique 之外的约束，理由同 0013：合并导入只认主键冲突。
create table if not exists public.change_log (
  id      uuid primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  at      timestamptz not null default now(),
  kind    text not null check (kind in ('edit', 'delete')),
  items   jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 50 and octet_length(items::text) <= 100000)
);

alter table public.change_log enable row level security;
drop policy if exists own_rows on public.change_log;
create policy own_rows on public.change_log for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
