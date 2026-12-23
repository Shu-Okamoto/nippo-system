-- ============================================================
-- 給与条件に「毎月の控除」を追加
-- ------------------------------------------------------------
-- 所得補償保険の保険料など、毎月同じ額を給与から引くもの。
-- これまでは「今月だけの調整」に毎月入れ直すしかなかった。
--
-- 形は [{ "name": "所得補償保険", "amount": 1500 }, ...]。
-- 所得税・社会保険料・雇用保険料を計算したあとの手取りから引く。
--
-- 実行場所: 移行先(DX側) SQL Editor で1回
-- 前提: 38_payroll.sql 実行済み
-- ============================================================

ALTER TABLE nippo.staff_pay_terms
  ADD COLUMN IF NOT EXISTS deductions jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE nippo.staff_pay_terms
  DROP CONSTRAINT IF EXISTS staff_pay_terms_deductions_check;
ALTER TABLE nippo.staff_pay_terms
  ADD CONSTRAINT staff_pay_terms_deductions_check CHECK (jsonb_typeof(deductions) = 'array');

NOTIFY pgrst, 'reload schema';

-- 確認。deductions の行が返ればよい
-- SELECT column_name, data_type FROM information_schema.columns
-- WHERE table_schema = 'nippo' AND table_name = 'staff_pay_terms' AND column_name = 'deductions';
