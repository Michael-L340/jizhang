-- 0015：白条订单「算本期 / 算下期」（2026-12-01，用户：「有什么可以选择算下一期……应该可以选的」）。
--
-- 本期还过款之后才下的单，App 不知道平台的出账日，只能标「这笔可能算下期」。
-- 现在让用户逐笔定：0 = 算本期（就按下单后最近的还款日，提醒不再出现），1 = 算下期（整单顺延一个还款日）。
-- null = 没定过，照旧（京东那个开关 defer_after_repay 管，没开就按最近的还款日、带提醒）。
--
-- 只加一个可空列。回退到 1.5.5 及以前：旧代码不读这一列，等于都没定过，照旧显示提醒、照旧排期。
alter table public.transactions add column if not exists due_shift smallint;
alter table public.transactions drop constraint if exists tx_due_shift_range;
alter table public.transactions add constraint tx_due_shift_range check (due_shift is null or due_shift in (0, 1));
