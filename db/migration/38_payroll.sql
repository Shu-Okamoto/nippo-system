-- ============================================================
-- 給与計算(Phase 2)
-- ------------------------------------------------------------
-- 打刻から手取りまでを計算し、月ごとに確定して保存する。
--
-- 計算そのものは src/lib/payroll/calc.ts で行う。DB の役割は
--   ・給与条件、料率、設定を持つ
--   ・計算に使う勤怠(丸め後)を渡す
--   ・確定した結果を固定して保存する
-- の3つ。
--
-- 【権限】
--   is_admin() は「ログインしているか」しか見ていない。この Supabase は
--   DXシステムと共用なので、DX側のアカウントでも true になる。
--   給与・扶養・社会保険はそれでは守れないため、payroll_admins に
--   登録した人だけが読み書きできるようにする。
--   ★ 実行後に (10) の登録をしないと、誰も給与画面を開けない。
--
-- 【丸め】
--   勤怠管理・freee送信と同じ15分丸め(出勤切り上げ・退勤切り捨て・
--   休憩切り上げ)を get_attendance_export と同じ式で使う。
--
-- 実行場所: 移行先(DX側) SQL Editor で1回
-- 前提: 37_hq_store.sql まで実行済み
-- ============================================================


-- ------------------------------------------------------------
-- (1) 給与を扱える人
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nippo.payroll_admins (
  user_id   uuid        PRIMARY KEY,
  added_at  timestamptz NOT NULL DEFAULT now()
);
-- 画面からは追加できない。SQL Editor からだけ登録する
ALTER TABLE nippo.payroll_admins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON nippo.payroll_admins FROM anon, authenticated;

CREATE OR REPLACE FUNCTION nippo.is_payroll_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = nippo, public
AS $func$
  SELECT EXISTS (SELECT 1 FROM nippo.payroll_admins WHERE user_id = auth.uid());
$func$;

REVOKE EXECUTE ON FUNCTION nippo.is_payroll_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION nippo.is_payroll_admin() TO authenticated, service_role;


-- ------------------------------------------------------------
-- (2) 給与条件。適用開始月ごとに履歴を持つ
--     上書きすると昇給のたびに過去の給与が変わってしまうため
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nippo.staff_pay_terms (
  staff_id             integer NOT NULL REFERENCES nippo.staff(id) ON DELETE RESTRICT,
  effective_month      date    NOT NULL CHECK (EXTRACT(DAY FROM effective_month) = 1),
  pay_type             text    NOT NULL CHECK (pay_type IN ('hourly','monthly','fixed')),
  base_amount          integer NOT NULL CHECK (base_amount >= 0),
  monthly_minutes      integer CHECK (monthly_minutes > 0),
  overtime_eligible    boolean NOT NULL DEFAULT true,
  allowances           jsonb   NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(allowances) = 'array'),
  commute_type         text    NOT NULL DEFAULT 'none' CHECK (commute_type IN ('none','monthly','daily')),
  commute_amount       integer NOT NULL DEFAULT 0 CHECK (commute_amount >= 0),
  commute_nontax_limit integer NOT NULL DEFAULT 150000 CHECK (commute_nontax_limit BETWEEN 0 AND 150000),
  tax_table            text    NOT NULL DEFAULT 'kou' CHECK (tax_table IN ('kou','otsu')),
  dependents           integer NOT NULL DEFAULT 0 CHECK (dependents BETWEEN 0 AND 20),
  health_standard      integer NOT NULL DEFAULT 0 CHECK (health_standard >= 0),
  pension_standard     integer NOT NULL DEFAULT 0 CHECK (pension_standard >= 0),
  care_insured         boolean NOT NULL DEFAULT false,
  employment_insured   boolean NOT NULL DEFAULT false,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, effective_month)
);


-- ------------------------------------------------------------
-- (3) 住民税(特別徴収)。6月〜翌5月を1年度とする
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nippo.staff_resident_tax (
  staff_id        integer NOT NULL REFERENCES nippo.staff(id) ON DELETE RESTRICT,
  fiscal_year     integer NOT NULL CHECK (fiscal_year BETWEEN 2020 AND 2100),
  june_amount     integer NOT NULL CHECK (june_amount >= 0),
  monthly_amount  integer NOT NULL CHECK (monthly_amount >= 0),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (staff_id, fiscal_year)
);


-- ------------------------------------------------------------
-- (4) 料率(%)
--     health / care / child / pension … 労使合計。保険月で選ぶ
--     employment                      … 労働者負担分。賃金の締切日で選ぶ
--
--     valid_to を必ず入れておくと、改定を入れ忘れたときに
--     古い率で計算せずエラーで止まる
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nippo.payroll_rates (
  id          serial        PRIMARY KEY,
  kind        text          NOT NULL CHECK (kind IN ('health','care','child','pension','employment')),
  valid_from  date          NOT NULL,
  valid_to    date,
  rate        numeric(7,3)  NOT NULL CHECK (rate >= 0 AND rate < 100),
  updated_at  timestamptz   NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  UNIQUE (kind, valid_from)
);

-- 期間が重なると、どちらの率を使ったか分からなくなるので拒否する
CREATE OR REPLACE FUNCTION nippo.payroll_rates_no_overlap()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = nippo, public
AS $func$
BEGIN
  IF EXISTS (
    SELECT 1 FROM nippo.payroll_rates r
    WHERE r.kind = NEW.kind AND r.id <> NEW.id
      AND daterange(r.valid_from, r.valid_to, '[]') && daterange(NEW.valid_from, NEW.valid_to, '[]')
  ) THEN
    RAISE EXCEPTION '同じ種類の料率と期間が重なっています';
  END IF;
  RETURN NULL;
END;
$func$;

DROP TRIGGER IF EXISTS trg_payroll_rates_overlap ON nippo.payroll_rates;
CREATE TRIGGER trg_payroll_rates_overlap
  AFTER INSERT OR UPDATE ON nippo.payroll_rates
  FOR EACH ROW EXECUTE FUNCTION nippo.payroll_rates_no_overlap();

-- 健康保険料率は都道府県で違うので入れない。画面の「料率・設定」で登録する。
-- 出典: 介護・支援金 = 協会けんぽ 令和8年度保険料率
--       厚生年金 = 平成29年9月分から固定
--       雇用保険 = 厚生労働省 令和8年度(一般の事業)
-- 画面で直したあとに再実行しても上書きしないよう、その種類が空のときだけ入れる
INSERT INTO nippo.payroll_rates (kind, valid_from, valid_to, rate)
SELECT v.kind, v.valid_from::date, v.valid_to::date, v.rate
FROM (VALUES
  ('care',       '2026-03-01', '2027-02-28', 1.62),
  ('child',      '2026-04-01', '2027-03-31', 0.23),
  ('pension',    '2017-09-01', NULL,         18.3),
  ('employment', '2026-04-01', '2027-03-31', 0.5)
) AS v(kind, valid_from, valid_to, rate)
WHERE NOT EXISTS (SELECT 1 FROM nippo.payroll_rates r WHERE r.kind = v.kind);


-- ------------------------------------------------------------
-- (5) 設定(1行のみ)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nippo.payroll_settings (
  id                    integer     PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- 給与明細に印刷する会社名
  company_name          text        NOT NULL DEFAULT '',
  -- 支給月。0=当月払い / 1=翌月払い
  pay_month_offset      integer     NOT NULL DEFAULT 1 CHECK (pay_month_offset IN (0, 1, 2)),
  -- 支給日。31 は末日
  pay_day               integer     NOT NULL DEFAULT 25 CHECK (pay_day BETWEEN 1 AND 31),
  -- 支給月から見て何か月前の社会保険料を引くか。1=翌月徴収(原則)
  social_month_offset   integer     NOT NULL DEFAULT 1 CHECK (social_month_offset IN (0, 1)),
  -- 週の法定労働時間。常時10人未満の小売業は44時間(2640)の特例がある
  weekly_limit_minutes  integer     NOT NULL DEFAULT 2400 CHECK (weekly_limit_minutes IN (2400, 2640)),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
INSERT INTO nippo.payroll_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;


-- ------------------------------------------------------------
-- (6) 月次の給与
--     確定するまでは毎回計算し直すので、入力(調整)だけを持つ。
--     確定すると計算結果を result に固定する
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS nippo.payroll_runs (
  month         date        PRIMARY KEY CHECK (EXTRACT(DAY FROM month) = 1),
  pay_date      date        NOT NULL,
  status        text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','confirmed')),
  confirmed_at  timestamptz,
  confirmed_by  uuid,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS nippo.payroll_slips (
  month       date        NOT NULL REFERENCES nippo.payroll_runs(month) ON DELETE RESTRICT,
  staff_id    integer     NOT NULL REFERENCES nippo.staff(id) ON DELETE RESTRICT,
  -- 退職・改名しても当時の名前で残す
  staff_name  text,
  store_name  text,
  input       jsonb,
  result      jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (month, staff_id)
);

-- 確定と解除の履歴。解除しても直前の確定内容がここに残る
CREATE TABLE IF NOT EXISTS nippo.payroll_log (
  id        bigserial   PRIMARY KEY,
  month     date        NOT NULL,
  action    text        NOT NULL CHECK (action IN ('confirm','reopen')),
  reason    text,
  snapshot  jsonb,
  actor     uuid,
  at        timestamptz NOT NULL DEFAULT now()
);


-- ------------------------------------------------------------
-- (7) アクセス制御
--     条件・料率・設定は給与担当者が直接読み書きする。
--     月次の結果と履歴は読むだけで、書き込みは RPC からのみ。
-- ------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'staff_pay_terms','staff_resident_tax','payroll_rates','payroll_settings',
    'payroll_runs','payroll_slips','payroll_log'
  ]
  LOOP
    EXECUTE format('ALTER TABLE nippo.%I ENABLE ROW LEVEL SECURITY;', t);
    EXECUTE format('REVOKE ALL ON nippo.%I FROM anon, authenticated;', t);
    EXECUTE format('DROP POLICY IF EXISTS payroll_admin ON nippo.%I;', t);

    IF t IN ('payroll_runs','payroll_slips','payroll_log') THEN
      EXECUTE format('GRANT SELECT ON nippo.%I TO authenticated;', t);
      EXECUTE format(
        'CREATE POLICY payroll_admin ON nippo.%I FOR SELECT TO authenticated
         USING ((SELECT nippo.is_payroll_admin()));', t);
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON nippo.%I TO authenticated;', t);
      EXECUTE format(
        'CREATE POLICY payroll_admin ON nippo.%I FOR ALL TO authenticated
         USING ((SELECT nippo.is_payroll_admin()))
         WITH CHECK ((SELECT nippo.is_payroll_admin()));', t);
    END IF;

    IF t <> 'payroll_log' THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_updated ON nippo.%I;', t, t);
      EXECUTE format(
        'CREATE TRIGGER trg_%s_updated BEFORE UPDATE ON nippo.%I
         FOR EACH ROW EXECUTE FUNCTION nippo.set_updated_at();', t, t);
    END IF;
  END LOOP;
END $$;

GRANT USAGE, SELECT ON SEQUENCE nippo.payroll_rates_id_seq TO authenticated;


-- ------------------------------------------------------------
-- (8) 計算に使う勤怠
--     p_from は月初を含む週の日曜。週40時間の判定に前月末の分が要る。
--     店舗をまたいで全員分を返す。停止中の店舗や退職者も含める
--     (在籍中に働いた分を落とさないため)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION nippo.get_payroll_attendance(
  p_from  date,
  p_month date
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = nippo, public
AS $func$
DECLARE
  v_to      date := (p_month + interval '1 month - 1 day')::date;
  v_days    jsonb;
  v_missing jsonb;
BEGIN
  IF NOT nippo.is_payroll_admin() THEN
    RAISE EXCEPTION '給与を扱う権限がありません';
  END IF;
  IF p_from > p_month OR p_month - p_from > 6 THEN
    RAISE EXCEPTION '期間の指定が不正です';
  END IF;

  WITH worked AS (
    SELECT staff_id, work_date,
           count(*) FILTER (WHERE event_type = 'clock_in')  > 1
        OR count(*) FILTER (WHERE event_type = 'clock_out') > 1 AS multiple
    FROM nippo.time_clock_events
    WHERE work_date BETWEEN p_from AND v_to AND NOT is_voided
    GROUP BY staff_id, work_date
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'staff_id',  w.staff_id,
    'date',      w.work_date,
    'start_min', CEIL((EXTRACT(HOUR FROM cs.start_time) * 60
                     + EXTRACT(MINUTE FROM cs.start_time))::numeric / 15)::int * 15,
    'end_min',   FLOOR((EXTRACT(HOUR FROM cs.end_time) * 60
                      + EXTRACT(MINUTE FROM cs.end_time))::numeric / 15)::int * 15,
    'break_min', nippo.round_break_minutes(cs.break_minutes),
    'work_min',  cs.work_minutes,
    -- 出退勤が複数回ある日。clock_summary は最初の出勤〜最後の退勤で
    -- 数えるので、中抜けの時間も勤務に入る。画面で確認を促す
    'multiple',  w.multiple,
    'breaks',    COALESCE(cs.breaks, '[]'::jsonb)
  ) ORDER BY w.staff_id, w.work_date), '[]'::jsonb)
  INTO v_days
  FROM worked w
  JOIN LATERAL nippo.clock_summary(w.staff_id, w.work_date) cs ON true;

  -- 丸1日の打刻もれ。日報の実績に居るのに打刻が1つも無い日を拾う
  SELECT COALESCE(jsonb_agg(jsonb_build_object('staff_id', x.staff_id, 'date', x.report_date)
                            ORDER BY x.staff_id, x.report_date), '[]'::jsonb)
  INTO v_missing
  FROM (
    SELECT DISTINCT se.staff_id, dr.report_date
    FROM nippo.shift_entries se
    JOIN nippo.daily_reports dr ON dr.id = se.daily_report_id
    WHERE dr.report_date BETWEEN p_month AND v_to
      AND se.entry_type = 'actual'
      AND se.staff_id IS NOT NULL
      AND se.start_time IS NOT NULL AND se.end_time IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM nippo.time_clock_events e
        WHERE e.staff_id = se.staff_id AND e.work_date = dr.report_date AND NOT e.is_voided
      )
  ) x;

  RETURN jsonb_build_object('days', v_days, 'missing', v_missing);
END;
$func$;


-- ------------------------------------------------------------
-- (9) 月次の保存・確定・解除
-- ------------------------------------------------------------
-- 下書きの行を用意し、確定済みなら止める
CREATE OR REPLACE FUNCTION nippo.payroll_open_run(p_month date, p_pay_date date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nippo, public
AS $func$
DECLARE
  v_status text;
BEGIN
  IF NOT nippo.is_payroll_admin() THEN
    RAISE EXCEPTION '給与を扱う権限がありません';
  END IF;
  INSERT INTO nippo.payroll_runs (month, pay_date) VALUES (p_month, p_pay_date)
  ON CONFLICT (month) DO NOTHING;
  SELECT status INTO v_status FROM nippo.payroll_runs WHERE month = p_month FOR UPDATE;
  IF v_status = 'confirmed' THEN
    RAISE EXCEPTION 'この月は確定済みです。修正するには確定を解除してください';
  END IF;
END;
$func$;

CREATE OR REPLACE FUNCTION nippo.save_payroll_pay_date(p_month date, p_pay_date date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nippo, public
AS $func$
BEGIN
  PERFORM nippo.payroll_open_run(p_month, p_pay_date);
  UPDATE nippo.payroll_runs SET pay_date = p_pay_date WHERE month = p_month;
END;
$func$;

CREATE OR REPLACE FUNCTION nippo.save_payroll_input(
  p_month    date,
  p_pay_date date,
  p_staff_id integer,
  p_input    jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nippo, public
AS $func$
BEGIN
  PERFORM nippo.payroll_open_run(p_month, p_pay_date);
  INSERT INTO nippo.payroll_slips (month, staff_id, input)
  VALUES (p_month, p_staff_id, p_input)
  ON CONFLICT (month, staff_id) DO UPDATE SET input = EXCLUDED.input;
END;
$func$;

-- p_slips = [{ staff_id, input, result }, ...]
CREATE OR REPLACE FUNCTION nippo.confirm_payroll(
  p_month    date,
  p_pay_date date,
  p_slips    jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nippo, public
AS $func$
DECLARE
  v_snapshot jsonb;
BEGIN
  PERFORM nippo.payroll_open_run(p_month, p_pay_date);

  IF p_slips IS NULL OR jsonb_typeof(p_slips) <> 'array' OR jsonb_array_length(p_slips) = 0 THEN
    RAISE EXCEPTION '確定する給与がありません';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_slips) x
    WHERE x->'result' IS NULL
       OR jsonb_array_length(COALESCE(x->'result'->'errors', '[]'::jsonb)) > 0
  ) THEN
    RAISE EXCEPTION '未解決のエラーがあるため確定できません';
  END IF;

  -- 前回の確定に居て今回対象外になった人の結果を残さない
  UPDATE nippo.payroll_slips SET result = NULL WHERE month = p_month;

  INSERT INTO nippo.payroll_slips (month, staff_id, staff_name, store_name, input, result)
  SELECT p_month, s.id, s.name, st.name, x->'input', x->'result'
  FROM jsonb_array_elements(p_slips) x
  JOIN nippo.staff  s  ON s.id  = (x->>'staff_id')::int
  JOIN nippo.stores st ON st.id = s.store_id
  ON CONFLICT (month, staff_id) DO UPDATE
    SET staff_name = EXCLUDED.staff_name,
        store_name = EXCLUDED.store_name,
        input      = EXCLUDED.input,
        result     = EXCLUDED.result;

  UPDATE nippo.payroll_runs
  SET status = 'confirmed', pay_date = p_pay_date,
      confirmed_at = now(), confirmed_by = auth.uid()
  WHERE month = p_month;

  SELECT jsonb_agg(to_jsonb(p) ORDER BY p.staff_id) INTO v_snapshot
  FROM nippo.payroll_slips p WHERE p.month = p_month AND p.result IS NOT NULL;

  INSERT INTO nippo.payroll_log (month, action, snapshot, actor)
  VALUES (p_month, 'confirm', v_snapshot, auth.uid());
END;
$func$;

CREATE OR REPLACE FUNCTION nippo.reopen_payroll(p_month date, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nippo, public
AS $func$
BEGIN
  IF NOT nippo.is_payroll_admin() THEN
    RAISE EXCEPTION '給与を扱う権限がありません';
  END IF;
  IF COALESCE(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION '解除の理由を入力してください';
  END IF;
  UPDATE nippo.payroll_runs
  SET status = 'draft', confirmed_at = NULL, confirmed_by = NULL
  WHERE month = p_month AND status = 'confirmed';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'この月は確定されていません';
  END IF;
  INSERT INTO nippo.payroll_log (month, action, reason, actor)
  VALUES (p_month, 'reopen', p_reason, auth.uid());
END;
$func$;

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'get_payroll_attendance(date, date)',
    'payroll_open_run(date, date)',
    'save_payroll_pay_date(date, date)',
    'save_payroll_input(date, date, integer, jsonb)',
    'confirm_payroll(date, date, jsonb)',
    'reopen_payroll(date, text)'
  ]
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION nippo.%s FROM PUBLIC, anon;', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION nippo.%s TO authenticated;', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';


-- ------------------------------------------------------------
-- (10) ★ 給与担当者の登録(必須)
--      メールアドレスを本部ログインのものに書き換えて実行する。
--      複数人いる場合は IN (...) に並べる。
-- ------------------------------------------------------------
-- INSERT INTO nippo.payroll_admins (user_id)
-- SELECT id FROM auth.users WHERE email IN ('本部ログインのメールアドレス')
-- ON CONFLICT DO NOTHING;
--
-- 登録できたかの確認(0件ならメールアドレスが違う):
-- SELECT u.email, a.added_at
-- FROM nippo.payroll_admins a JOIN auth.users u ON u.id = a.user_id;


-- ------------------------------------------------------------
-- (11) 任意: スタッフマスタの時給を給与条件の初期値として取り込む
--      適用開始月は、給与計算を始める月に書き換える。
--      税・社会保険・通勤手当は画面で1人ずつ入れる。
-- ------------------------------------------------------------
-- INSERT INTO nippo.staff_pay_terms (staff_id, effective_month, pay_type, base_amount)
-- SELECT sp.staff_id, '2027-01-01', 'hourly', sp.hourly_wage
-- FROM nippo.staff_private sp JOIN nippo.staff s ON s.id = sp.staff_id
-- WHERE s.is_active AND sp.hourly_wage > 0
-- ON CONFLICT DO NOTHING;
