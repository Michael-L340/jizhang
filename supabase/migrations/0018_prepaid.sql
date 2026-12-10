-- 0018：储值（2026-12-10，用户看可点原型定的）。
--
-- 一笔收入或支出可以标成「储值」：之后同一边的收支可以「扣储值」——从它里面扣，
-- 统计时按「实付 / 到账」的比例折算到扣的那天，被扣的那一笔在它自己那天实打实变小。
--   prepaid_face   到账金额（含赠送），非空 = 这一笔是储值。充 300 送 35 就是 335。
--   prepaid_closed 「不再抵扣」：扣储值时的列表里不再列它，已经扣过的照算。
-- 扣储值那笔不加列：账户留空、settles = [那笔储值的 id]。
-- 校准储值余额 = 一条不挂账户的 adjust，settles = [那笔储值的 id]，prepaid_face = 校准成多少（平台显示的余额，可以是 0），
--   amount = 记的时候差了多少（负 = 少了；旧代码和修改记录看它）。
-- 合并 = 储值那笔自己的 settles = [另一笔储值的 id]（不加列）。
--
-- 回退到 1.7.x 及以前：旧代码不读这两列；扣储值那几笔被当成普通收支按原价算（和储值那笔重复算），
-- 不挂账户的校准旧代码本来就不算余额、不算收支（compute.applyTx 跳过没有账户的记录）。
alter table public.transactions add column if not exists prepaid_face numeric(12,2);
alter table public.transactions add column if not exists prepaid_closed boolean;

-- 收支：到账不能少于实付；校准：不挂账户（储值余额的校准），校准成的数不能是负的
alter table public.transactions drop constraint if exists tx_prepaid_face;
alter table public.transactions add constraint tx_prepaid_face check (
     prepaid_face is null
  or (type in ('expense','income') and prepaid_face >= amount)
  or (type = 'adjust' and account_id is null and prepaid_face >= 0)
);

-- tx_shape 放宽一处：adjust 可以不挂账户，但必须挂在某笔储值上（settles 非空）。其余和 0002 一模一样。
alter table public.transactions drop constraint if exists tx_shape;
alter table public.transactions add constraint tx_shape check (
     (type in ('expense','income')
        and category_id is not null and to_account_id is null and amount > 0)
  or (type = 'transfer'
        and category_id is null and account_id is not null and to_account_id is not null
        and to_account_id <> account_id and amount > 0)
  or (type = 'adjust'
        and category_id is null and to_account_id is null
        and (account_id is not null or coalesce(cardinality(settles), 0) > 0))
);
