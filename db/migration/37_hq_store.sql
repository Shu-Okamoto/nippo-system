-- ============================================================
-- 本部の勤怠打刻
-- ------------------------------------------------------------
-- 本部スタッフも打刻できるようにする。
--
-- 打刻まわり(get_clock_board / punch_with_pin / punch_by_token /
-- 勤怠管理 / freee送信)は、どれも stores.slug と store_id を軸に
-- 動いている。なので本部を「店舗」として1行持たせるのが一番素直で、
-- SQL にも画面にも本部専用の分岐を足さずに済む。
--
-- ただし本部は日報を書かない。日報系の画面に本部が並ぶと
-- 「入力し忘れ」に見えて紛らわしいので stores.is_hq で区別する。
--
--   出る   : 勤怠管理 / スタッフマスタ / 店舗マスタ / freee送信
--   出ない : 月間レポート / 日報入力
--   もともと出ない : 本部ダッシュボード(日報の行が無いため)
--
-- 打刻は 13_decouple_punch_from_shift.sql で日報から切り離してあり、
-- 打刻しても daily_reports は作られない。本部が打刻してもダッシュボードに
-- 空の日報が生える心配は無い。
--
-- 実行場所: 移行先(DX側) SQL Editor で1回
-- 前提: 11〜18 実行済み
-- ============================================================


-- ------------------------------------------------------------
-- (1) 本部フラグ
-- ------------------------------------------------------------
ALTER TABLE nippo.stores
  ADD COLUMN IF NOT EXISTS is_hq boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN nippo.stores.is_hq IS
  '本部。勤怠打刻のためだけの行で、日報は持たない';


-- ------------------------------------------------------------
-- (2) 本部の行(無ければ作る)
--     id は serial に任せる。03_dump_data.sql でシーケンスを
--     MAX(id)+1 に合わせてあるので既存IDと衝突しない。
--     営業時間は NOT NULL なので形だけ入れる(打刻では使わない)。
-- ------------------------------------------------------------
INSERT INTO nippo.stores (name, slug, open_time, close_time, is_active, is_hq)
SELECT '本部', 'honbu', '09:00', '18:00', true, true
WHERE NOT EXISTS (SELECT 1 FROM nippo.stores WHERE slug = 'honbu');

-- 店舗マスタから手で作ってしまった場合に備えて、フラグだけは必ず立てる
UPDATE nippo.stores
SET is_hq = true
WHERE slug = 'honbu' AND NOT is_hq;


-- ------------------------------------------------------------
-- (3) 打刻ボードに is_hq を載せる
--     打刻画面には「→ 日報入力へ」のリンクと日報についての案内文が
--     あるが、本部には日報が無いので出さない。画面側が判断できるよう
--     フラグを返す。中身は 34_clock_board_breaks.sql と同じ。
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION nippo.get_clock_board(
  p_slug text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nippo, public
AS $func$
DECLARE
  v_store_id int;
  v_is_hq    boolean;
  v_today    date := (now() AT TIME ZONE 'Asia/Tokyo')::date;
  v_require  boolean;
  v_members  jsonb;
BEGIN
  SELECT id, is_hq INTO v_store_id, v_is_hq
  FROM nippo.stores
  WHERE slug = p_slug AND is_active;

  IF v_store_id IS NULL THEN
    RAISE EXCEPTION '店舗が見つかりません: %', p_slug;
  END IF;

  SELECT COALESCE(require_punch_pin, true) INTO v_require
  FROM nippo.app_settings WHERE id = 1;
  v_require := COALESCE(v_require, true);

  SELECT COALESCE(jsonb_agg(m ORDER BY m.sort_order, m.staff_id), '[]'::jsonb)
    INTO v_members
  FROM (
    SELECT
      s.id                                   AS staff_id,
      s.name                                 AS name,
      s.role                                 AS role,
      s.sort_order                           AS sort_order,
      v_today                                AS work_date,
      (sp.pin_hash IS NOT NULL)              AS has_pin,
      COALESCE(
        (SELECT e.event_type
         FROM nippo.time_clock_events e
         WHERE e.staff_id = s.id AND e.work_date = v_today AND NOT e.is_voided
         ORDER BY e.event_at DESC, e.id DESC
         LIMIT 1),
        'none'
      )                                      AS last_event,
      to_char(cs.start_time, 'HH24:MI')      AS clock_in_at,
      to_char(cs.end_time,   'HH24:MI')      AS clock_out_at,
      cs.break_minutes                       AS break_minutes,
      -- 本人が休憩の入り時刻を確認できるようにする
      COALESCE(cs.breaks, '[]'::jsonb)       AS breaks
    FROM nippo.staff s
    LEFT JOIN nippo.staff_private sp ON sp.staff_id = s.id
    JOIN LATERAL nippo.clock_summary(s.id, v_today) cs ON true
    WHERE s.store_id = v_store_id AND s.is_active
  ) m;

  RETURN jsonb_build_object(
    'store_name',  (SELECT name FROM nippo.stores WHERE id = v_store_id),
    'is_hq',       COALESCE(v_is_hq, false),
    'today',       v_today,
    'server_time', to_char(now() AT TIME ZONE 'Asia/Tokyo', 'HH24:MI'),
    'require_pin', v_require,
    'members',     v_members
  );
END;
$func$;

GRANT EXECUTE ON FUNCTION nippo.get_clock_board(text)
  TO anon, authenticated, service_role;


NOTIFY pgrst, 'reload schema';


-- ------------------------------------------------------------
-- 確認
-- ------------------------------------------------------------
-- SELECT id, name, slug, is_active, is_hq
-- FROM nippo.stores
-- ORDER BY id;
--   → 本部 / honbu / true / true の行があること
--
-- 本部スタッフを登録したあと、打刻ボードに並ぶか:
-- SELECT jsonb_pretty(nippo.get_clock_board('honbu'));
