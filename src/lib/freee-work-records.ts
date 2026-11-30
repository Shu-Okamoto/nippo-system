// 勤務実績の送信本体(サーバ専用)。
// 手動送信(/api/freee/sync-work-records)と自動送信(/api/cron/freee-daily)の
// どちらからも使う。処理を1か所にまとめて、丸めの扱いがずれないようにする。

import { SupabaseClient } from '@supabase/supabase-js';
import { isUnauthorizedError, putWorkRecord } from '@/lib/freee';

export type WorkRecordResult = {
  sent: number;
  skipped: number;
  failed: number;
  errors: string[];
  // 送れなかった日と理由。退勤の打刻もれに気付けるようにする
  skippedDetails: string[];
  total: number;
  truncated: boolean;
  // 時間切れで打ち切った場合、次に送るべき日。null なら最後まで処理した
  resumeFrom: string | null;
};

// 1回の実行で送る上限。タイムアウトを避けるため
const LIMIT = 100;

// 同時に送る本数。1件3秒ほどかかるので並列にしないと月分が終わらない。
// freee を叩きすぎないよう控えめにする
const CONCURRENCY = 5;

/**
 * 期間内の勤怠を freee の勤務実績として送る。
 *
 * 送るのは丸め後の値。勤務実績は1日の労働時間そのものなので、
 * 月別ビューに出している実働と一致していないと給与計算が合わない。
 * (打刻 time_clocks 側は実打刻をそのまま送る)
 *
 * refresh を渡すと、401 を受けたときに1度だけトークンを取り直して
 * やり直す。保存済みトークンが期限内でも freee 側で無効になっている
 * ことがあり、そのまま全件失敗するのを防ぐ。
 */
export async function pushWorkRecords(
  sb: SupabaseClient<any, any, any, any, any>,
  accessToken: string,
  slug: string,
  from: string,
  to: string,
  refresh?: () => Promise<string>,
  // 処理を打ち切る時刻(ms)。関数のタイムアウトで応答ごと失うのを防ぐ
  deadlineMs?: number
): Promise<WorkRecordResult> {
  const { data, error } = await sb.rpc('get_attendance_export', {
    p_slug: slug,
    p_from: from,
    p_to: to,
  });
  if (error) throw new Error(`勤怠の取得に失敗しました: ${error.message}`);

  const rows = ((data as any)?.rows ?? []) as any[];
  const targets = rows.slice(0, LIMIT);

  let sent = 0;
  let skipped = 0;
  let failed = 0;
  const errors: string[] = [];
  const skippedDetails: string[] = [];

  // freee の勤務実績PUTは1件3秒ほどかかる。1件ずつでは月分が終わらないので
  // 並列に送る。宛先は(従業員, 日付)ごとに独立しているので順序は関係ない
  let token = accessToken;

  // トークンの取り直しは全体で1回だけ。並列だと同時に何本も走るため、
  // 同じ Promise を共有して1回に畳む
  let refreshing: Promise<string> | null = null;
  const refreshOnce = async (): Promise<string> => {
    if (!refresh) throw new Error('トークンを取り直せません');
    if (!refreshing) {
      refreshing = refresh().then((t) => {
        token = t;
        return t;
      });
    }
    return refreshing;
  };

  // 完了した行。打ち切り時に「まだ終わっていない最初の行」を知るのに使う。
  // 並列なので完了順は前後する。再送は冪等なので、取りこぼすより
  // 少し重複するほうを選ぶ
  const done = new Array<boolean>(targets.length).fill(false);
  let next = 0;
  let stopped = false;

  const sendOne = async (r: any): Promise<void> => {
    const start = r.rounded_start_time;
    const end = r.rounded_end_time;

    // 従業員ID未設定、出退勤が揃っていない、丸めた結果 退勤 <= 出勤
    // (1分だけの打刻など)は送れない。
    // 特に退勤の打刻もれは freee 側が出勤したままになるので、
    // 理由を返して気付けるようにする
    let reason: string | null = null;
    if (!r.freee_employee_id) reason = 'freee従業員IDが未設定';
    else if (!start) reason = '出勤の打刻がありません';
    else if (!end) reason = '退勤の打刻がありません';
    else if (r.work_minutes === null) reason = '丸めた結果、実働が0以下になります';

    if (reason) {
      skipped++;
      if (skippedDetails.length < 20) {
        skippedDetails.push(`${r.staff_name} ${r.date}: ${reason}`);
      }
      return;
    }

    const firstBreak =
      Array.isArray(r.breaks) && r.breaks.length > 0 ? r.breaks[0]?.begin ?? null : null;

    const put = (t: string) =>
      putWorkRecord(
        t,
        String(r.freee_employee_id),
        r.date,
        start,
        end,
        r.rounded_break_minutes ?? 0,
        firstBreak
      );

    try {
      try {
        await put(token);
      } catch (err) {
        // 期限内のはずのトークンが無効なことがある。1度だけ取り直す
        if (!refresh || !isUnauthorizedError(err)) throw err;
        await put(await refreshOnce());
      }
      sent++;
    } catch (err: any) {
      failed++;
      if (errors.length < 10) {
        errors.push(`${r.staff_name} ${r.date}: ${String(err?.message ?? err).slice(0, 500)}`);
      }
    }
  };

  // 取り口を1つにして、同時に走る本数を抑える
  const worker = async (): Promise<void> => {
    for (;;) {
      if (deadlineMs && Date.now() > deadlineMs) {
        stopped = true;
        return;
      }
      const i = next++;
      if (i >= targets.length) return;
      await sendOne(targets[i]);
      done[i] = true;
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker())
  );

  // 打ち切った場合、まだ終わっていない最初の行の日付から再開させる
  let resumeFrom: string | null = null;
  if (stopped) {
    const i = done.findIndex((d) => !d);
    resumeFrom = i >= 0 ? targets[i].date : null;
  }

  return {
    sent,
    skipped,
    failed,
    errors,
    skippedDetails,
    total: rows.length,
    truncated: rows.length > LIMIT,
    resumeFrom,
  };
}
