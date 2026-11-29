'use client';

import { useCallback, useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { formatMinutesAsHours } from '@/lib/calc';
import type { BreakSpan, ClockEventType, Staff, Store } from '@/lib/types';

const EVENT_LABEL: Record<ClockEventType, string> = {
  clock_in: '出勤',
  break_begin: '休憩入',
  break_end: '休憩戻',
  clock_out: '退勤',
};

const EVENT_TYPES: ClockEventType[] = ['clock_in', 'break_begin', 'break_end', 'clock_out'];

const FREEE_LABEL: Record<string, string> = {
  pending: '未送信',
  sent: '送信済',
  skipped: '対象外',
  error: 'エラー',
  manual: '要手動修正',
};

type EventRow = {
  id: number;
  store_id: number;
  staff_id: number;
  staff_name: string | null;
  work_date: string;
  event_type: ClockEventType;
  event_at: string;
  source: string;
  note: string | null;
  is_voided: boolean;
  edited_at: string | null;
  freee_status: string;
  freee_error: string | null;
};

// freee 連携の最後の結果。失敗していれば画面上部に警告を出す
type FreeeHealth = {
  checked_at: string;
  ok: boolean;
  code: string | null;
  message: string | null;
  context: string | null;
  age_hours: number;
};

type SummaryRow = {
  staff_id: number;
  name: string;
  start_time: string | null;
  end_time: string | null;
  break_minutes: number;
  work_minutes: number | null;
  breaks: BreakSpan[];
};

type MonthDay = {
  date: string;
  start_time: string | null;
  end_time: string | null;
  break_minutes: number;
  work_minutes: number | null;
  breaks: BreakSpan[];
  event_count: number;
};

type MatrixCell = {
  start: string | null;
  end: string | null;
  break: number;
  breaks: BreakSpan[];
  work: number;
};

type MatrixMember = {
  staff_id: number;
  name: string;
  cells: MatrixCell[];
  total_minutes: number;
  work_days: number;
  avg_ninjibai: number | null;
};

type MatrixData = {
  days: string[];
  members: MatrixMember[];
  day_totals: number[];
  grand_total_minutes: number;
  store_ninjibai: number | null;
};

type MonthData = {
  staff_id: number;
  staff_name: string;
  days: MonthDay[];
  total_work_minutes: number;
  work_days: number;
};

type SyncInfo = {
  configured: boolean;
  connected?: boolean;
  pending?: number;
  errored?: number;
  message?: string;
};

function jstTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Tokyo',
  });
}

function todayJst(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
}

// "YYYY-MM-DD" を日数ぶんずらす。タイムゾーンの影響を避けるため UTC で計算する
function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function AttendanceAdmin() {
  const [view, setView] = useState<'day' | 'month' | 'store'>('day');
  const [stores, setStores] = useState<Store[]>([]);
  const [storeId, setStoreId] = useState<number | null>(null);
  const [staffList, setStaffList] = useState<Staff[]>([]);
  const [date, setDate] = useState(todayJst);
  const [rows, setRows] = useState<EventRow[]>([]);
  const [summary, setSummary] = useState<SummaryRow[]>([]);
  const [showVoided, setShowVoided] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // 月別ビュー(メンバー1人の1か月)
  const [month, setMonth] = useState(() => todayJst().slice(0, 7));
  const [monthStaffId, setMonthStaffId] = useState<number | null>(null);
  const [monthData, setMonthData] = useState<MonthData | null>(null);
  const [monthLoading, setMonthLoading] = useState(false);

  // 月別(店舗)ビュー。日付を行、メンバーを列に並べる
  const [matrix, setMatrix] = useState<MatrixData | null>(null);
  const [matrixLoading, setMatrixLoading] = useState(false);
  // メンバーが少なければ出退勤も出せる。多いと横に収まらないので切替式
  const [timecard, setTimecard] = useState(true);

  // 月別から日別へ移った時に、その人だけを表示するための絞り込み
  const [focusStaffId, setFocusStaffId] = useState<number | null>(null);

  // インライン編集
  const [editId, setEditId] = useState<number | null>(null);
  const [editType, setEditType] = useState<ClockEventType>('clock_in');
  const [editTime, setEditTime] = useState('');

  // 打刻の追加
  const [addStaffId, setAddStaffId] = useState<number | null>(null);
  const [addType, setAddType] = useState<ClockEventType>('clock_in');
  const [addTime, setAddTime] = useState('09:00');

  const [sync, setSync] = useState<SyncInfo | null>(null);
  const [health, setHealth] = useState<FreeeHealth | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [employees, setEmployees] = useState<
    { id: number; name: string; num: string | null }[] | null
  >(null);
  const [empLoading, setEmpLoading] = useState(false);
  const [diag, setDiag] = useState<string | null>(null);
  const [diagLoading, setDiagLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [wrSyncing, setWrSyncing] = useState(false);
  // 勤務実績の送信期間。空なら月全体。
  // freee 側で手修正した日を上書きしたくないときに絞る
  const [wrFrom, setWrFrom] = useState('');
  const [wrTo, setWrTo] = useState('');
  // エラー全文の表示用。alert だと本文をコピーできず、原因の共有ができない
  const [detail, setDetail] = useState<string | null>(null);
  const [authCode, setAuthCode] = useState('');
  const [exchangeRedirect, setExchangeRedirect] = useState('');
  const [exchanging, setExchanging] = useState(false);
  const [exchangeResult, setExchangeResult] = useState<string | null>(null);

  const slug = stores.find((s) => s.id === storeId)?.slug ?? null;

  const load = useCallback(async () => {
    setLoading(true);
    // 停止中の店舗は表示しない。打刻系の RPC も is_active な店舗しか
    // 受け付けないため、選べてしまうとエラーになる
    const { data: st } = await supabase
      .from('stores')
      .select('*')
      .eq('is_active', true)
      .order('id');
    const storeList = (st || []) as Store[];
    setStores(storeList);

    // 選択中の店舗が停止された場合は先頭の稼働店舗に戻す
    const stillActive = storeList.some((s) => s.id === storeId);
    const sid = stillActive ? storeId : storeList[0]?.id ?? null;
    if (sid !== storeId) setStoreId(sid);

    if (sid === null) {
      setRows([]);
      setSummary([]);
      setLoading(false);
      return;
    }

    // 退職者の打刻もれを補うこともあるので全スタッフを対象にする
    const { data: sf } = await supabase
      .from('staff')
      .select('*')
      .eq('store_id', sid)
      .order('sort_order');
    setStaffList((sf || []) as Staff[]);

    const storeSlug = storeList.find((s) => s.id === sid)?.slug;
    if (!storeSlug) {
      setRows([]);
      setSummary([]);
      setLoading(false);
      return;
    }

    // 打刻一覧・集計とも SECURITY DEFINER の RPC 経由で取る。
    // テーブルを直接読むとロールの権限設定に左右されるため
    const { data: ev, error: e } = await supabase.rpc('get_punch_events', {
      p_slug: storeSlug,
      p_date: date,
      p_include_voided: true,
    });

    if (e) {
      setError(e.message);
      setRows([]);
    } else {
      setError(null);
      setRows((((ev as any)?.events ?? []) as EventRow[]));
    }

    // 打刻の日次集計。日報の実績入力とは無関係にイベントログから計算する
    const { data: sum } = await supabase.rpc('get_attendance_summary', {
      p_slug: storeSlug,
      p_date: date,
    });
    setSummary(((sum as any)?.members ?? []) as SummaryRow[]);

    setLoading(false);
  }, [storeId, date]);

  useEffect(() => {
    load();
  }, [load]);

  const loadSyncInfo = useCallback(async () => {
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) return;
    try {
      const res = await fetch('/api/freee/sync', {
        headers: { Authorization: `Bearer ${token}` },
      });
      setSync(await readJson(res));
    } catch {
      setSync(null);
    }
    // 36_freee_lock_and_health.sql 未実行なら関数が無いので無視する
    const { data: h } = await supabase.rpc('get_freee_health');
    setHealth((h as FreeeHealth) ?? null);
  }, []);

  useEffect(() => {
    loadSyncInfo();
  }, [loadSyncInfo]);

  // API応答の読み取り。タイムアウトや関数クラッシュでは Vercel が
  // プレーンテキストを返すため res.json() が落ち、原因が何も見えない。
  // 本文をそのまま持ち上げて表示できるようにする
  const readJson = async (res: Response): Promise<any> => {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      return {
        error:
          `サーバーが応答を返せませんでした (HTTP ${res.status})\n\n` +
          `${text.slice(0, 800)}\n\n` +
          '処理が時間内に終わらなかった可能性があります。' +
          '期間を数日ずつに分けて送ってみてください。',
      };
    }
  };

  // supabase.rpc() は Promise ではなく thenable を返すので PromiseLike で受ける
  const run = async (fn: () => PromiseLike<{ error: any }>, failMsg: string) => {
    setBusy(true);
    const { error: e } = await fn();
    setBusy(false);
    if (e) {
      setDetail(`${failMsg}\n\n${e.message}`);
      return false;
    }
    await load();
    return true;
  };

  // 月別ビューの読み込み
  const loadMonth = useCallback(async () => {
    if (!slug || monthStaffId === null) {
      setMonthData(null);
      return;
    }
    setMonthLoading(true);
    const [y, m] = month.split('-').map(Number);
    const from = `${month}-01`;
    const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

    const { data, error: e } = await supabase.rpc('get_attendance_month', {
      p_slug: slug,
      p_staff_id: monthStaffId,
      p_from: from,
      p_to: to,
    });
    if (e) {
      setError(e.message);
      setMonthData(null);
    } else {
      setError(null);
      setMonthData(data as MonthData);
    }
    setMonthLoading(false);
  }, [slug, monthStaffId, month]);

  useEffect(() => {
    if (view === 'month') loadMonth();
  }, [view, loadMonth]);

  const loadMatrix = useCallback(async () => {
    if (!slug) {
      setMatrix(null);
      return;
    }
    setMatrixLoading(true);
    const [y, m] = month.split('-').map(Number);
    const { data, error: e } = await supabase.rpc('get_attendance_month_matrix', {
      p_slug: slug,
      p_from: `${month}-01`,
      p_to: new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10),
    });
    if (e) {
      setError(e.message);
      setMatrix(null);
    } else {
      setError(null);
      setMatrix(data as MatrixData);
    }
    setMatrixLoading(false);
  }, [slug, month]);

  useEffect(() => {
    if (view === 'store') loadMatrix();
  }, [view, loadMatrix]);

  const goToDate = (next: string) => {
    if (!next) return;
    setDate(next);
    setEditId(null);
  };

  // 月別の行クリック → その日・そのメンバーの編集画面へ
  const openDayDetail = (d: MonthDay) => {
    setDate(d.date);
    setFocusStaffId(monthStaffId);
    setAddStaffId(monthStaffId);
    setEditId(null);
    setView('day');
  };

  const startEdit = (r: EventRow) => {
    setEditId(r.id);
    setEditType(r.event_type);
    setEditTime(jstTime(r.event_at));
  };

  const saveEdit = async () => {
    if (editId === null) return;
    if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(editTime)) {
      alert('時刻は HH:MM 形式で入力してください');
      return;
    }
    const ok = await run(
      () =>
        supabase.rpc('update_punch', {
          p_event_id: editId,
          p_event_type: editType,
          p_time: editTime,
        }),
      '修正できませんでした'
    );
    if (ok) setEditId(null);
  };

  const removeEvent = async (r: EventRow) => {
    const label = `${r.staff_name ?? r.staff_id} さんの ${EVENT_LABEL[r.event_type]} ${jstTime(r.event_at)}`;
    const warn =
      r.freee_status === 'sent'
        ? '\n\n※この打刻は freee に送信済みです。freee 側は自動で消えないので手動で削除してください。'
        : '';
    if (!confirm(`${label} を削除します。${warn}`)) return;
    await run(() => supabase.rpc('delete_punch', { p_event_id: r.id }), '削除できませんでした');
  };

  const restoreEvent = async (r: EventRow) => {
    await run(() => supabase.rpc('restore_punch', { p_event_id: r.id }), '復元できませんでした');
  };

  const addEvent = async () => {
    if (!slug || addStaffId === null) {
      alert('メンバーを選択してください');
      return;
    }
    if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(addTime)) {
      alert('時刻は HH:MM 形式で入力してください');
      return;
    }
    await run(
      () =>
        supabase.rpc('add_punch', {
          p_slug: slug,
          p_staff_id: addStaffId,
          p_work_date: date,
          p_event_type: addType,
          p_time: addTime,
          p_note: '管理画面から追加',
        }),
      '追加できませんでした'
    );
  };

  const loadEmployees = async () => {
    setEmpLoading(true);
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) {
      setEmpLoading(false);
      alert('ログインし直してください');
      return;
    }
    try {
      const res = await fetch('/api/freee/employees', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const j = await readJson(res);
      if (j.error) setDetail(`従業員一覧を取得できませんでした\n\n${j.error}`);
      else setEmployees(j.employees ?? []);
    } catch (err: any) {
      setDetail(`従業員一覧を取得できませんでした\n\n${err.message}`);
    }
    setEmpLoading(false);
  };

  const exchangeAuthCode = async () => {
    setExchanging(true);
    setExchangeResult(null);
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) {
      setExchanging(false);
      setExchangeResult('ログインし直してください');
      return;
    }
    try {
      const res = await fetch('/api/freee/exchange', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code: authCode.trim(),
          redirect_uri: exchangeRedirect.trim() || undefined,
        }),
      });
      const j = await readJson(res);
      if (j.ok) {
        setExchangeResult('freee と接続しました');
        setAuthCode('');
        await loadSyncInfo();
      } else {
        setExchangeResult(`${j.error}${j.hint ? `\n\n${j.hint}` : ''}`);
      }
    } catch (err: any) {
      setExchangeResult(`エラー: ${err.message}`);
    }
    setExchanging(false);
  };

  // 勤怠CSVの書き出し。freee の勤怠インポートに取り込む用途を想定。
  // 期間は月別ビューで選んでいる月をそのまま使う
  const exportCsv = async () => {
    if (!slug) return;
    setExporting(true);
    const [y, m] = month.split('-').map(Number);
    const from = `${month}-01`;
    const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

    const { data, error: e } = await supabase.rpc('get_attendance_export', {
      p_slug: slug,
      p_from: from,
      p_to: to,
    });
    setExporting(false);

    if (e) {
      setDetail(`CSVを出力できませんでした\n\n${e.message}`);
      return;
    }
    const list = ((data as any)?.rows ?? []) as any[];
    if (list.length === 0) {
      alert('この期間に打刻がありません');
      return;
    }

    const header = [
      '従業員ID',
      '氏名',
      '日付',
      '出勤時刻',
      '退勤時刻',
      '休憩時間(分)',
      '実働時間',
    ];
    // 値にカンマや引用符が入っても壊れないよう全項目を引用符で囲む
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [
      header.map(esc).join(','),
      ...list.map((r) =>
        [
          r.freee_employee_id ?? '',
          r.staff_name,
          r.date,
          r.start_time ?? '',
          r.end_time ?? '',
          r.break_minutes ?? 0,
          r.work_minutes !== null ? formatMinutesAsHours(r.work_minutes) : '',
        ]
          .map(esc)
          .join(',')
      ),
    ];

    // Excel が UTF-8 と判別できるよう BOM を付ける
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], {
      type: 'text/csv;charset=utf-8;',
    });
    const storeName = stores.find((st) => st.id === storeId)?.name ?? 'store';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `勤怠_${storeName}_${month}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // 過去分を勤務実績(work_records)として送る。
  // 打刻APIは当日分しか通らないため、遡って入れるのはこちら
  const syncWorkRecords = async () => {
    if (!slug) return;
    const [y, m] = month.split('-').map(Number);
    const monthFrom = `${month}-01`;
    const monthTo = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

    // 指定があればその期間だけ。無ければ月全体
    const from = wrFrom || monthFrom;
    const to = wrTo || monthTo;

    if (from > to) {
      setDetail('期間の指定が逆になっています');
      return;
    }
    if (from < monthFrom || to > monthTo) {
      setDetail(`期間は ${month} の中で指定してください（${monthFrom} 〜 ${monthTo}）`);
      return;
    }

    const label = wrFrom || wrTo ? `${from} 〜 ${to}` : month;

    if (
      !confirm(
        `${label} の勤怠を freee の勤務実績として送信します。\n` +
          'freee 側の同じ日の勤務実績は上書きされます。よろしいですか?'
      )
    ) {
      return;
    }

    setWrSyncing(true);
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) {
      setWrSyncing(false);
      setDetail('ログインし直してください');
      return;
    }
    try {
      const res = await fetch('/api/freee/sync-work-records', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug, from, to }),
      });
      const j = await readJson(res);
      if (j.error) {
        setDetail(`勤務実績の送信に失敗しました\n\n${j.error}`);
      } else {
        const parts = [
          `${from} 〜 ${to} の勤務実績を送信しました`,
          '',
          `送信 ${j.sent} 件 / 対象外 ${j.skipped} 件 / 失敗 ${j.failed} 件` +
            (j.truncated ? `\n(全 ${j.total} 件のうち先頭 100 件のみ。再実行で続きを送れます)` : ''),
        ];
        // 対象外の理由を出す。退勤の打刻もれはここで気付ける
        if (j.skippedDetails?.length) {
          parts.push('', '【送信されなかった日】', j.skippedDetails.join('\n'));
        }
        if (j.resumeFrom) {
          parts.push(
            '',
            `⚠ 時間内に終わらなかったため ${j.resumeFrom} の手前で打ち切りました。`,
            `期間を ${j.resumeFrom} 〜 に変えて、もう一度送ってください。`
          );
        }
        if (j.errors?.length) {
          parts.push('', '【失敗】', j.errors.join('\n\n'));
        }
        setDetail(parts.join('\n'));
      }
    } catch (err: any) {
      setDetail(`勤務実績の送信に失敗しました\n\n${err.message}`);
    }
    setWrSyncing(false);
    loadSyncInfo();
  };

  // 勤務実績で送った月の打刻は、打刻APIで送る必要がなくなる
  const skipPunches = async () => {
    if (!slug) return;
    const [y, m] = month.split('-').map(Number);
    const from = `${month}-01`;
    const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

    if (
      !confirm(
        `${month} の未送信・エラーの打刻を、打刻APIの送信対象から外します。\n` +
          '勤務実績として送信済みの月に使ってください。よろしいですか?'
      )
    ) {
      return;
    }
    const { data, error: e } = await supabase.rpc('skip_freee_punches', {
      p_slug: slug,
      p_from: from,
      p_to: to,
    });
    if (e) {
      setDetail(`対象外にできませんでした\n\n${e.message}`);
      return;
    }
    setDetail(`${data} 件を打刻APIの送信対象から外しました`);
    loadSyncInfo();
    load();
  };

  // 原因を直したあと、エラー分をまとめて再送対象に戻す
  const retryErrors = async () => {
    if (!slug) return;
    const [y, m] = month.split('-').map(Number);
    const from = `${month}-01`;
    const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

    const { data, error: e } = await supabase.rpc('retry_freee_errors', {
      p_slug: slug,
      p_from: from,
      p_to: to,
    });
    if (e) {
      setDetail(`再送対象に戻せませんでした\n\n${e.message}`);
      return;
    }
    setDetail(`${data} 件を再送対象(未送信)に戻しました`);
    loadSyncInfo();
    load();
  };

  const runDiag = async () => {
    setDiagLoading(true);
    setDiag(null);
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) {
      setDiagLoading(false);
      setDiag('ログインし直してください');
      return;
    }
    try {
      const res = await fetch('/api/freee/diag', {
        headers: { Authorization: `Bearer ${token}` },
      });
      setDiag(JSON.stringify(await readJson(res), null, 2));
    } catch (err: any) {
      setDiag(`エラー: ${err.message}`);
    }
    setDiagLoading(false);
  };

  const runSync = async () => {
    setSyncing(true);
    setSyncResult(null);
    const { data: sess } = await supabase.auth.getSession();
    const token = sess.session?.access_token;
    if (!token) {
      setSyncResult('ログインし直してください');
      setSyncing(false);
      return;
    }
    try {
      const res = await fetch('/api/freee/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const j = await readJson(res);
      if (j.error) {
        setSyncResult(`エラー: ${j.error}`);
        setDetail(`freee への送信に失敗しました\n\n${j.error}`);
      } else if (j.configured === false) {
        setSyncResult(j.message || 'freee 連携は未設定です');
      } else {
        setSyncResult(`送信 ${j.sent} 件 / 対象外 ${j.skipped} 件 / 失敗 ${j.failed} 件`);
        // 失敗の詳細は長いので、コピーできる詳細パネルに出す
        if (j.errors?.length) {
          setDetail(
            `freee への送信で ${j.failed} 件失敗しました\n\n` + j.errors.join('\n\n')
          );
        }
      }
    } catch (err: any) {
      setSyncResult(`エラー: ${err.message}`);
    }
    setSyncing(false);
    loadSyncInfo();
    load();
  };

  // 認可コードの貼り付け欄。未接続時だけでなく、スコープを変えて
  // 認可し直す場面でも必要なので接続済みの表示からも使う
  // コールバックが oob の場合は認可コードが画面に出るので手で貼る
  const codeExchangeUi = (
        <div className="mt-4 pt-4 border-t-2 border-dashed border-ink">
          <b className="font-mincho block mb-1.5 text-sm">認可コードを貼り付けて接続</b>
          <p className="text-xs text-muted mb-2 leading-relaxed">
            freee アプリのコールバックURLが
            <code className="font-mono mx-1">urn:ietf:wg:oauth:2.0:oob</code>
            の場合、認可後にリダイレクトされず画面にコードが表示されます。
            そのコードをここに貼ってください。
            <b className="text-accent">コードは数分で失効し、一度しか使えません。</b>
          </p>
          <div className="flex gap-2 flex-wrap items-center">
            <input
              value={authCode}
              onChange={(e) => setAuthCode(e.target.value)}
              placeholder="認可コード"
              className="p-2 border-2 border-ink bg-paper text-sm font-mono min-w-[260px]"
            />
            <button
              onClick={exchangeAuthCode}
              disabled={exchanging || !authCode.trim()}
              className="px-4 py-2 bg-ink text-paper border-2 border-ink font-mincho font-bold text-sm disabled:bg-stone-400"
            >
              {exchanging ? '接続中…' : '接続する'}
            </button>
          </div>
          <details className="mt-2">
            <summary className="text-xs text-muted cursor-pointer">
              コールバックURLが oob 以外の場合
            </summary>
            <input
              value={exchangeRedirect}
              onChange={(e) => setExchangeRedirect(e.target.value)}
              placeholder="認可時に使ったコールバックURL"
              className="mt-2 w-full p-2 border-2 border-ink bg-paper text-xs font-mono"
            />
            <p className="mt-1 text-[11px] text-muted">
              認可時に使った値と完全に一致している必要があります。空欄なら oob として扱います。
            </p>
          </details>
          {exchangeResult && (
            <pre className="mt-2 text-xs whitespace-pre-wrap font-mono bg-paper border-2 border-ink p-2">
              {exchangeResult}
            </pre>
          )}
        </div>
  );

  const scoped = focusStaffId === null ? rows : rows.filter((r) => r.staff_id === focusStaffId);
  const visible = showVoided ? scoped : scoped.filter((r) => !r.is_voided);
  const voidedCount = scoped.filter((r) => r.is_voided).length;
  const focusName = staffList.find((s) => s.id === focusStaffId)?.name;
  const visibleSummary =
    focusStaffId === null ? summary : summary.filter((s) => s.staff_id === focusStaffId);

  return (
    <div>
      {/* 連携が切れたら気付けるようにする。2026-11-09 の障害は
          5日間誰も気付かなかった */}
      {health && !health.ok && (
        <div className="mb-4 border-2 border-accent bg-red-50 p-4">
          <b className="font-mincho text-base text-accent block mb-1">
            ⚠ freee 連携が失敗しています
          </b>
          <p className="text-sm leading-relaxed">
            最後の送信（{health.context ?? '—'}）が失敗しました。
            <span className="font-mono text-xs ml-1">
              {new Date(health.checked_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}
              （{health.age_hours}時間前）
            </span>
            <br />
            打刻データは保存されているので失われていません。原因を直したあと、
            「{month} のエラーを再送対象に」で戻してから送り直してください。
          </p>
          <div className="mt-2 flex gap-2 flex-wrap">
            <button
              onClick={runDiag}
              className="text-xs px-3 py-1.5 border-2 border-accent bg-paper font-bold"
            >
              診断して原因を見る
            </button>
            {health.message && (
              <button
                onClick={() => setDetail(health.message ?? '')}
                className="text-xs px-3 py-1.5 border-2 border-accent bg-paper font-bold"
              >
                エラー内容を表示
              </button>
            )}
          </div>
        </div>
      )}

      {/* エラー全文。alert と違い選択・コピーできる */}
      {detail && (
        <div className="mb-4 border-2 border-accent bg-red-50">
          <div className="flex items-center justify-between gap-2 px-3 py-2 bg-accent text-paper">
            <b className="font-mincho text-sm">エラーの詳細</b>
            <div className="flex gap-1.5">
              <button
                onClick={() => {
                  navigator.clipboard?.writeText(detail).then(
                    () => setDetail(detail + '\n\n(コピーしました)'),
                    () => undefined
                  );
                }}
                className="text-xs px-2.5 py-1 border-1.5 border-paper font-bold"
              >
                コピー
              </button>
              <button
                onClick={() => setDetail(null)}
                className="text-xs px-2.5 py-1 border-1.5 border-paper font-bold"
              >
                閉じる
              </button>
            </div>
          </div>
          <textarea
            readOnly
            value={detail}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full h-48 p-3 text-xs font-mono bg-paper border-0 resize-y"
          />
        </div>
      )}

      {/* 日別 / 月別 の切替 */}
      <div className="flex border-2 border-ink mb-4 w-fit">
        {([
          { k: 'day' as const, label: '日別(店舗)' },
          { k: 'store' as const, label: '月別(店舗)' },
          { k: 'month' as const, label: '月別(メンバー)' },
        ]).map((v) => (
          <button
            key={v.k}
            onClick={() => setView(v.k)}
            className={`px-5 py-2.5 font-mincho font-bold text-sm border-r-2 border-ink last:border-r-0 ${
              view === v.k ? 'bg-ink text-paper' : 'bg-paper'
            }`}
          >
            {v.label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-3 items-center mb-4">
        <div className="flex border-2 border-ink">
          {stores.map((s) => (
            <button
              key={s.id}
              onClick={() => {
                setStoreId(s.id);
                setEditId(null);
                setAddStaffId(null);
                setMonthStaffId(null);
                setFocusStaffId(null);
              }}
              className={`px-4 py-2 font-mincho font-bold text-sm border-r-2 border-ink last:border-r-0 ${
                storeId === s.id ? 'bg-ink text-paper' : 'bg-paper'
              }`}
            >
              {s.name}
            </button>
          ))}
        </div>
        {view === 'store' ? (
          <>
            <input
              type="month"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="border-2 border-ink p-2 font-mono"
            />
            <button onClick={loadMatrix} className="px-3 py-2 border-2 border-ink font-bold text-sm">
              ↻ 更新
            </button>
            <button
              onClick={exportCsv}
              disabled={exporting}
              className="px-4 py-2 bg-ink text-paper border-2 border-ink font-mincho font-bold text-sm disabled:bg-stone-400"
            >
              {exporting ? '出力中…' : '📄 CSV出力'}
            </button>
            {sync?.connected && (
              <WorkRecordRange
                month={month}
                from={wrFrom}
                to={wrTo}
                setFrom={setWrFrom}
                setTo={setWrTo}
                busy={wrSyncing}
                onSend={syncWorkRecords}
              />
            )}
          </>
        ) : view === 'day' ? (
          <>
            <div className="flex items-center border-2 border-ink">
              <button
                onClick={() => goToDate(shiftDate(date, -1))}
                className="px-3 py-2 font-bold border-r-2 border-ink hover:bg-paper2"
                title="前日"
              >
                ‹
              </button>
              <input
                type="date"
                value={date}
                onChange={(e) => goToDate(e.target.value)}
                className="p-2 font-mono border-r-2 border-ink"
              />
              <button
                onClick={() => goToDate(shiftDate(date, 1))}
                className="px-3 py-2 font-bold border-r-2 border-ink hover:bg-paper2"
                title="翌日"
              >
                ›
              </button>
              <button
                onClick={() => goToDate(todayJst())}
                className="px-3 py-2 font-bold text-sm hover:bg-paper2"
              >
                今日
              </button>
            </div>
            <button onClick={load} className="px-3 py-2 border-2 border-ink font-bold text-sm">
              ↻ 更新
            </button>
            <label className="flex items-center gap-1.5 text-sm font-bold">
              <input
                type="checkbox"
                checked={showVoided}
                onChange={(e) => setShowVoided(e.target.checked)}
                className="w-4 h-4 border-2 border-ink"
              />
              削除済も表示{voidedCount > 0 && `(${voidedCount})`}
            </label>
          </>
        ) : (
          <>
            <input
              type="month"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              className="border-2 border-ink p-2 font-mono"
            />
            <select
              value={monthStaffId ?? ''}
              onChange={(e) => setMonthStaffId(e.target.value ? Number(e.target.value) : null)}
              className="p-2 border-2 border-ink bg-paper text-sm min-w-[180px]"
            >
              <option value="">メンバーを選択</option>
              {staffList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.is_active ? '' : '(停止中)'}
                </option>
              ))}
            </select>
            <button onClick={loadMonth} className="px-3 py-2 border-2 border-ink font-bold text-sm">
              ↻ 更新
            </button>
            {/* メンバー選択に関係なく、その月の全員分を書き出す */}
            <button
              onClick={exportCsv}
              disabled={exporting}
              className="px-4 py-2 bg-ink text-paper border-2 border-ink font-mincho font-bold text-sm disabled:bg-stone-400"
            >
              {exporting ? '出力中…' : '📄 CSV出力(全員)'}
            </button>
            {sync?.connected && (
              <WorkRecordRange
                month={month}
                from={wrFrom}
                to={wrTo}
                setFrom={setWrFrom}
                setTo={setWrTo}
                busy={wrSyncing}
                onSend={syncWorkRecords}
              />
            )}
          </>
        )}
      </div>

      {/* 月別から来た時の絞り込み表示 */}
      {view === 'day' && focusStaffId !== null && (
        <div className="mb-4 flex items-center gap-3 px-3 py-2 border-2 border-ink bg-gold">
          <span className="font-mincho font-bold text-sm">
            {focusName ?? `ID:${focusStaffId}`} さんで絞り込み中
          </span>
          <button
            onClick={() => setFocusStaffId(null)}
            className="text-xs px-2.5 py-1 border-1.5 border-ink font-bold bg-paper hover:bg-paper2"
          >
            × 解除して全員表示
          </button>
          <button
            onClick={() => setView('month')}
            className="text-xs px-2.5 py-1 border-1.5 border-ink font-bold bg-paper hover:bg-paper2"
          >
            ← 月別に戻る
          </button>
        </div>
      )}

      {error && <div className="mb-3 text-sm text-accent font-bold">⚠ {error}</div>}

      {view === 'store' && (
        <StoreMonthView
          data={matrix}
          loading={matrixLoading}
          timecard={timecard}
          onToggle={() => setTimecard((v) => !v)}
        />
      )}

      {view === 'month' && (
        <MonthView
          data={monthData}
          loading={monthLoading}
          staffSelected={monthStaffId !== null}
          onRowClick={openDayDetail}
        />
      )}

      {view === 'day' && (
      <>
      {/* 修正結果の確認用サマリー */}
      {visibleSummary.length > 0 && (
        <div className="mb-5 border-2 border-ink bg-paper2">
          <div className="px-3 py-2 bg-ink text-paper font-mincho font-bold text-sm">
            この日の勤怠集計(打刻から計算)
            <span className="ml-2 text-[10px] font-normal opacity-70">
              ※日報の実績入力とは別管理です
            </span>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-[11px] text-muted font-mincho font-bold border-b border-ink">
                <th className="text-left p-2">メンバー</th>
                <th className="text-center p-2 w-20">出勤</th>
                <th className="text-center p-2 w-32">休憩入〜戻</th>
                <th className="text-center p-2 w-20">退勤</th>
                <th className="text-center p-2 w-20">休憩計</th>
                <th className="text-right p-2 w-24">実働</th>
              </tr>
            </thead>
            <tbody>
              {visibleSummary.map((s) => (
                <tr key={s.staff_id} className="border-b border-dotted border-stone-300">
                  <td className="p-2 font-bold">{s.name}</td>
                  <td className="p-2 text-center font-mono">{s.start_time ?? '—'}</td>
                  <td className="p-2 text-center font-mono text-xs">
                    <BreakSpans breaks={s.breaks} />
                  </td>
                  <td className="p-2 text-center font-mono">
                    {s.end_time ?? <span className="text-accent font-bold">未</span>}
                  </td>
                  <td className="p-2 text-center font-mono">
                    {s.break_minutes ? `${s.break_minutes}分` : '—'}
                  </td>
                  <td className="p-2 text-right font-mono font-bold">
                    {s.work_minutes !== null ? `${formatMinutesAsHours(s.work_minutes)}h` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {loading ? (
        <div className="p-8 font-mincho">読み込み中…</div>
      ) : visible.length === 0 ? (
        <div className="border-2 border-ink p-10 text-center font-mincho text-muted">
          {error ? (
            <span className="text-accent font-bold">
              打刻を読み込めませんでした: {error}
            </span>
          ) : summary.length > 0 ? (
            // 集計に出ているのに一覧が空 = 取得経路の問題。黙って
            // 「打刻なし」と出すと誤解を招くので明示する
            <span className="text-accent font-bold">
              集計には打刻がありますが一覧を取得できませんでした。
              SQL(15_punch_list_rpc.sql)が未実行の可能性があります。
            </span>
          ) : (
            'この日の打刻はありません'
          )}
        </div>
      ) : (
        <table className="w-full border-2 border-ink bg-paper text-sm">
          <thead className="bg-ink text-paper">
            <tr>
              <th className="p-2.5 text-left w-24">時刻</th>
              <th className="p-2.5 text-left">メンバー</th>
              <th className="p-2.5 text-left w-32">打刻</th>
              <th className="p-2.5 text-left w-28">freee</th>
              <th className="p-2.5 text-center w-40">操作</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((r) =>
              editId === r.id ? (
                <tr key={r.id} className="border-b border-ink bg-paper2">
                  <td className="p-2">
                    <input
                      value={editTime}
                      onChange={(e) => setEditTime(e.target.value)}
                      placeholder="HH:MM"
                      className="w-20 p-1.5 border-2 border-ink bg-paper text-sm font-mono text-center"
                      autoFocus
                    />
                  </td>
                  <td className="p-2.5 font-bold">{r.staff_name ?? `ID:${r.staff_id}`}</td>
                  <td className="p-2">
                    <select
                      value={editType}
                      onChange={(e) => setEditType(e.target.value as ClockEventType)}
                      className="p-1.5 border-2 border-ink bg-paper text-sm"
                    >
                      {EVENT_TYPES.map((t) => (
                        <option key={t} value={t}>{EVENT_LABEL[t]}</option>
                      ))}
                    </select>
                  </td>
                  <td className="p-2.5" />
                  <td className="p-2.5 text-center whitespace-nowrap">
                    <button
                      onClick={saveEdit}
                      disabled={busy}
                      className="text-xs px-2.5 py-1 border-1.5 border-ink font-bold bg-ink text-paper mr-1.5"
                    >
                      保存
                    </button>
                    <button
                      onClick={() => setEditId(null)}
                      disabled={busy}
                      className="text-xs px-2.5 py-1 border-1.5 border-ink font-bold"
                    >
                      取消
                    </button>
                  </td>
                </tr>
              ) : (
                <tr
                  key={r.id}
                  className={`border-b border-ink ${r.is_voided ? 'text-stone-400' : ''}`}
                >
                  <td className={`p-2.5 font-mono ${r.is_voided ? 'line-through' : ''}`}>
                    {jstTime(r.event_at)}
                  </td>
                  <td className="p-2.5 font-bold">{r.staff_name ?? `ID:${r.staff_id}`}</td>
                  <td className="p-2.5">
                    <span className="inline-block px-2 py-0.5 text-xs font-bold border-1.5 border-ink bg-paper2">
                      {EVENT_LABEL[r.event_type]}
                    </span>
                    {r.source === 'admin' && (
                      <span className="ml-1 text-[9px] font-bold px-1 border border-ink bg-amber-100 font-mono">
                        手動
                      </span>
                    )}
                    {r.source !== 'admin' && r.edited_at && (
                      <span className="ml-1 text-[9px] font-bold px-1 border border-ink bg-amber-100 font-mono">
                        修正
                      </span>
                    )}
                  </td>
                  <td className="p-2.5 text-xs">
                    <button
                      onClick={() =>
                        r.freee_error
                          ? setDetail(
                              `${r.staff_name ?? r.staff_id} さんの打刻 ` +
                                `(${EVENT_LABEL[r.event_type]} ${jstTime(r.event_at)})\n\n` +
                                r.freee_error
                            )
                          : undefined
                      }
                      className={`inline-block px-2 py-0.5 font-bold border-1.5 border-ink ${
                        r.freee_status === 'sent'
                          ? 'bg-accent2 text-paper'
                          : r.freee_status === 'error' || r.freee_status === 'manual'
                          ? 'bg-accent text-paper'
                          : 'bg-paper2'
                      }`}
                      title={r.freee_error || ''}
                    >
                      {FREEE_LABEL[r.freee_status] ?? r.freee_status}
                    </button>
                  </td>
                  <td className="p-2.5 text-center whitespace-nowrap">
                    {r.is_voided ? (
                      <button
                        onClick={() => restoreEvent(r)}
                        disabled={busy}
                        className="text-xs px-2.5 py-1 border-1.5 border-ink font-bold"
                      >
                        復元
                      </button>
                    ) : (
                      <>
                        <button
                          onClick={() => startEdit(r)}
                          disabled={busy}
                          className="text-xs px-2.5 py-1 border-1.5 border-ink font-bold mr-1.5"
                        >
                          編集
                        </button>
                        <button
                          onClick={() => removeEvent(r)}
                          disabled={busy}
                          className="text-xs px-2.5 py-1 border-1.5 border-accent text-paper bg-accent font-bold"
                        >
                          削除
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              )
            )}
          </tbody>
        </table>
      )}

      {/* 打刻もれの追加 */}
      <div className="mt-4 p-4 bg-paper2 border-2 border-dashed border-ink">
        <b className="font-mincho block mb-2.5">＋ 打刻を追加(打刻もれの補完)</b>
        <div className="flex gap-2 flex-wrap items-center">
          <select
            value={addStaffId ?? ''}
            onChange={(e) => setAddStaffId(e.target.value ? Number(e.target.value) : null)}
            className="p-2 border-2 border-ink bg-paper text-sm min-w-[160px]"
          >
            <option value="">メンバーを選択</option>
            {staffList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.is_active ? '' : '(停止中)'}
              </option>
            ))}
          </select>
          <select
            value={addType}
            onChange={(e) => setAddType(e.target.value as ClockEventType)}
            className="p-2 border-2 border-ink bg-paper text-sm"
          >
            {EVENT_TYPES.map((t) => (
              <option key={t} value={t}>{EVENT_LABEL[t]}</option>
            ))}
          </select>
          <input
            value={addTime}
            onChange={(e) => setAddTime(e.target.value)}
            placeholder="HH:MM"
            className="p-2 border-2 border-ink bg-paper text-sm font-mono w-24 text-center"
          />
          <button
            onClick={addEvent}
            disabled={busy}
            className="px-4 py-2 bg-ink text-paper border-2 border-ink font-mincho font-bold text-sm disabled:bg-stone-400"
          >
            追加
          </button>
          <span className="text-xs text-muted">対象日: {date}</span>
        </div>
      </div>
      </>
      )}

      <div className="mt-6 p-4 bg-paper2 border-2 border-dashed border-ink">
        <b className="font-mincho block mb-2.5">freee人事労務 連携</b>
        {sync?.configured === false ? (
          <p className="text-sm text-muted">
            未設定です。Vercel の環境変数に FREEE_CLIENT_ID / FREEE_CLIENT_SECRET /
            FREEE_COMPANY_ID / FREEE_INITIAL_REFRESH_TOKEN / SUPABASE_SERVICE_ROLE_KEY
            を設定すると有効になります。
          </p>
        ) : sync?.connected === false ? (
          <>
            <p className="text-sm mb-3">
              環境変数は設定済みですが、まだ freee と接続していません。
              <span className="block text-xs text-muted mt-1">
                下のURLをブラウザで開くと freee の認可画面に進みます。
                {'<CRON_SECRET>'} は Vercel に設定した値に置き換えてください。
              </span>
            </p>
            <code className="block text-xs font-mono bg-paper border-2 border-ink p-2 break-all">
              /api/freee/auth?secret=&lt;CRON_SECRET&gt;
            </code>
            <button
              onClick={loadSyncInfo}
              className="mt-3 px-4 py-2 border-2 border-ink font-mincho font-bold text-sm"
            >
              ↻ 接続状況を確認
            </button>

            {codeExchangeUi}
          </>
        ) : (
          <>
            <p className="text-sm mb-3">
              <span className="inline-block px-2 py-0.5 text-xs font-bold border-1.5 border-ink bg-accent2 text-paper mr-2">
                接続済
              </span>
              未送信 <b className="font-mono">{sync?.pending ?? '—'}</b> 件 / エラー{' '}
              <b className="font-mono">{sync?.errored ?? '—'}</b> 件
              <span className="block text-xs text-muted mt-1">
                スタッフマスタで freee 従業員ID を設定した人の打刻のみ送信されます。
                「要手動修正」は freee 送信後に直した打刻です。freee 側は手で直してください。
              </span>
            </p>
            <p className="text-xs text-muted mb-2 leading-relaxed">
              毎日 <b>18時に自動送信</b>されます(当日の打刻 → 勤務実績の順)。
              下のボタンは手動で送りたいときだけ使ってください。
              <br />
              freee の打刻APIは過去日を受け付けないため、
              「freee に送信」は<b>当日分のみ</b>を対象にします。
              過去分は月別ビューの「この月をfreeeへ(勤務実績)」で送ります。
            </p>
            <div className="flex gap-2 flex-wrap">
              <button
                onClick={runSync}
                disabled={syncing}
                className="px-4 py-2 bg-ink text-paper border-2 border-ink font-mincho font-bold text-sm disabled:bg-stone-400"
              >
                {syncing ? '送信中…' : 'freee に送信(当日分)'}
              </button>
              <button
                onClick={retryErrors}
                className="px-4 py-2 border-2 border-ink font-mincho font-bold text-sm"
                title={`${month} のエラー・対象外を未送信に戻す`}
              >
                ↻ {month} のエラーを再送対象に
              </button>
              <button
                onClick={skipPunches}
                className="px-4 py-2 border-2 border-ink font-mincho font-bold text-sm"
                title={`${month} の未送信・エラーを送信対象から外す`}
              >
                ✓ {month} を送信対象から外す
              </button>
              <button
                onClick={loadEmployees}
                disabled={empLoading}
                className="px-4 py-2 border-2 border-ink font-mincho font-bold text-sm"
              >
                {empLoading ? '取得中…' : 'freee の従業員IDを確認'}
              </button>
              <button
                onClick={runDiag}
                disabled={diagLoading}
                className="px-4 py-2 border-2 border-ink font-mincho font-bold text-sm"
              >
                {diagLoading ? '診断中…' : '接続を診断'}
              </button>
            </div>
            {diag && (
              <pre className="mt-3 text-[11px] whitespace-pre-wrap font-mono bg-paper border-2 border-ink p-2 max-h-80 overflow-auto">
                {diag}
              </pre>
            )}
            {employees && (
              <div className="mt-3 border-2 border-ink bg-paper">
                <div className="px-3 py-2 bg-ink text-paper font-mincho font-bold text-xs">
                  freee人事労務の従業員
                  <span className="block font-normal opacity-70 mt-0.5">
                    スタッフマスタには「API ID」を入力してください。
                    従業員番号(000015 のようなゼロ埋め)ではありません
                  </span>
                </div>
                {employees.length === 0 ? (
                  <p className="p-3 text-xs text-muted">従業員が取得できませんでした</p>
                ) : (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-[11px] text-muted font-mincho font-bold border-b border-ink">
                        <th className="text-left p-2 w-24">API ID</th>
                        <th className="text-left p-2 w-28">従業員番号</th>
                        <th className="text-left p-2">氏名</th>
                      </tr>
                    </thead>
                    <tbody>
                      {employees.map((e) => (
                        <tr key={e.id} className="border-b border-dotted border-stone-300">
                          <td className="p-2 font-mono font-bold">{e.id}</td>
                          <td className="p-2 font-mono text-muted">{e.num ?? '—'}</td>
                          <td className="p-2 font-bold">{e.name}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </>
        )}
        {syncResult && (
          <pre className="mt-3 text-xs whitespace-pre-wrap font-mono bg-paper border-2 border-ink p-2">
            {syncResult}
          </pre>
        )}

        {/* 接続済みでも、スコープや事業所を変えたら認可し直す必要がある */}
        {sync?.configured && sync?.connected && (
          <details className="mt-4 pt-4 border-t-2 border-dashed border-ink">
            <summary className="font-mincho font-bold text-sm cursor-pointer">
              接続し直す(スコープや事業所を変えた場合)
            </summary>
            <p className="mt-2 text-xs text-muted leading-relaxed">
              既存のトークンは認可した時点のスコープ・事業所のままです。
              freee 側で権限を変えた場合は、認可をやり直して取得し直す必要があります。
            </p>
            {codeExchangeUi}
          </details>
        )}
      </div>
    </div>
  );
}

const DAY_NAMES = ['日', '月', '火', '水', '木', '金', '土'];

// メンバー1人の1か月。行クリックでその日の編集画面に移る
function MonthView({
  data,
  loading,
  staffSelected,
  onRowClick,
}: {
  data: MonthData | null;
  loading: boolean;
  staffSelected: boolean;
  onRowClick: (d: MonthDay) => void;
}) {
  if (!staffSelected) {
    return (
      <div className="border-2 border-ink p-10 text-center font-mincho text-muted">
        メンバーを選択してください
      </div>
    );
  }
  if (loading) return <div className="p-8 font-mincho">読み込み中…</div>;
  if (!data) {
    return (
      <div className="border-2 border-ink p-10 text-center font-mincho text-muted">
        データを取得できませんでした
      </div>
    );
  }

  return (
    <div>
      <div className="grid grid-cols-2 md:grid-cols-3 border-2 border-ink mb-4">
        <SummaryCell label="メンバー" value={data.staff_name} hero />
        <SummaryCell label="出勤日数" value={`${data.work_days} 日`} />
        <SummaryCell
          label="合計実働"
          value={`${formatMinutesAsHours(data.total_work_minutes)} h`}
        />
      </div>

      <div className="border-2 border-ink bg-paper overflow-x-auto">
        <table className="w-full text-sm border-collapse">
          <thead className="bg-ink text-paper">
            <tr>
              <th className="p-2.5 text-left w-28">日付</th>
              <th className="p-2.5 text-center w-20">出勤</th>
              <th className="p-2.5 text-center w-32">休憩入〜戻</th>
              <th className="p-2.5 text-center w-20">退勤</th>
              <th className="p-2.5 text-center w-20">休憩計</th>
              <th className="p-2.5 text-right w-24">実働</th>
              <th className="p-2.5 text-center w-24">状態</th>
            </tr>
          </thead>
          <tbody>
            {data.days.map((d) => {
              const wd = new Date(`${d.date}T00:00:00Z`).getUTCDay();
              const weekend = wd === 0 || wd === 6;
              const hasEvents = d.event_count > 0;
              // 出勤しているのに退勤が無い、または打刻が奇数 = 打刻もれの疑い
              const incomplete = hasEvents && (d.end_time === null || d.event_count % 2 === 1);
              return (
                <tr
                  key={d.date}
                  onClick={() => onRowClick(d)}
                  title="クリックでこの日の打刻を編集"
                  className={`border-b border-dotted border-stone-300 cursor-pointer hover:bg-gold/40 ${
                    weekend ? 'bg-paper2' : ''
                  } ${hasEvents ? '' : 'text-stone-400'}`}
                >
                  <td className="p-2 font-mono">
                    {Number(d.date.slice(8, 10))}
                    <span className="text-[10px] text-muted ml-1">({DAY_NAMES[wd]})</span>
                  </td>
                  <td className="p-2 text-center font-mono">{d.start_time ?? '·'}</td>
                  <td className="p-2 text-center font-mono text-xs">
                    <BreakSpans breaks={d.breaks} />
                  </td>
                  <td className="p-2 text-center font-mono">{d.end_time ?? '·'}</td>
                  <td className="p-2 text-center font-mono">
                    {d.break_minutes ? `${d.break_minutes}分` : '·'}
                  </td>
                  <td className="p-2 text-right font-mono font-bold">
                    {d.work_minutes !== null ? `${formatMinutesAsHours(d.work_minutes)}h` : '·'}
                  </td>
                  <td className="p-2 text-center">
                    {incomplete && (
                      <span className="inline-block px-2 py-0.5 text-[10px] font-bold border-1.5 border-ink bg-accent text-paper">
                        打刻もれ
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-muted">
        行をクリックすると、その日の打刻の編集・追加・削除ができます。
      </p>
    </div>
  );
}

function SummaryCell({ label, value, hero }: { label: string; value: string; hero?: boolean }) {
  return (
    <div
      className={`p-4 border-r-2 border-ink last:border-r-0 ${
        hero ? 'bg-ink text-paper' : 'bg-paper2'
      }`}
    >
      <div
        className={`font-mincho text-[11px] font-bold tracking-widest mb-2 ${
          hero ? 'opacity-70' : 'text-muted'
        }`}
      >
        {label}
      </div>
      <div className={`font-mono text-2xl font-extrabold leading-none ${hero ? 'text-gold' : ''}`}>
        {value}
      </div>
    </div>
  );
}

// 休憩の入り〜戻り。1日に複数回あり得るので全て並べる。
// 戻り打刻が無い場合は「休憩中」と出す
/**
 * 勤務実績の送信範囲。既定は月全体。
 * freee 側で手修正した日を上書きしたくない場合に日付で絞る
 */
function WorkRecordRange({
  month,
  from,
  to,
  setFrom,
  setTo,
  busy,
  onSend,
}: {
  month: string;
  from: string;
  to: string;
  setFrom: (v: string) => void;
  setTo: (v: string) => void;
  busy: boolean;
  onSend: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ranged = Boolean(from || to);

  return (
    <span className="inline-flex items-center gap-1.5 flex-wrap">
      <button
        onClick={onSend}
        disabled={busy}
        className="px-4 py-2 bg-accent text-paper border-2 border-ink font-mincho font-bold text-sm disabled:bg-stone-400"
      >
        {busy
          ? '送信中…'
          : ranged
          ? `↗ ${from || '月初'}〜${to || '月末'} をfreeeへ(勤務実績)`
          : '↗ この月をfreeeへ(勤務実績)'}
      </button>
      <button
        onClick={() => setOpen(!open)}
        className="px-2.5 py-2 border-2 border-ink font-mono text-xs"
        title="送信する期間を絞る"
      >
        {open ? '▲' : '期間 ▼'}
      </button>
      {open && (
        <span className="inline-flex items-center gap-1.5">
          <input
            type="date"
            value={from}
            min={`${month}-01`}
            onChange={(e) => setFrom(e.target.value)}
            className="p-1.5 border-2 border-ink bg-paper text-xs font-mono"
          />
          <span className="text-xs">〜</span>
          <input
            type="date"
            value={to}
            min={`${month}-01`}
            onChange={(e) => setTo(e.target.value)}
            className="p-1.5 border-2 border-ink bg-paper text-xs font-mono"
          />
          {ranged && (
            <button
              onClick={() => {
                setFrom('');
                setTo('');
              }}
              className="px-2 py-1.5 border-2 border-ink font-mono text-xs"
            >
              月全体に戻す
            </button>
          )}
        </span>
      )}
    </span>
  );
}

function BreakSpans({ breaks }: { breaks: BreakSpan[] | null | undefined }) {
  if (!breaks || breaks.length === 0) return <span className="text-stone-400">·</span>;
  return (
    <>
      {breaks.map((b, i) => (
        <div key={i} className="whitespace-nowrap">
          {b.begin}〜
          {b.end ?? <span className="text-accent font-bold">休憩中</span>}
        </div>
      ))}
    </>
  );
}

// 月別(店舗)。日付を行、メンバーを列に並べる。
// 1か月=30行は縦スクロールで自然に読め、メンバーは横に収まる。
// timecard=true なら各セルに出退勤・休憩も出す(タイムカード表示)
function StoreMonthView({
  data,
  loading,
  timecard,
  onToggle,
}: {
  data: MatrixData | null;
  loading: boolean;
  timecard: boolean;
  onToggle: () => void;
}) {
  if (loading) return <div className="p-8 font-mincho">読み込み中…</div>;
  if (!data || data.members.length === 0) {
    return (
      <div className="border-2 border-ink p-10 text-center font-mincho text-muted">
        この月の打刻はありません
      </div>
    );
  }

  const { days, members, day_totals, grand_total_minutes, store_ninjibai } = data;
  const colWidth = timecard ? 'min-w-[92px]' : 'min-w-[64px]';

  return (
    <div>
      <div className="grid grid-cols-2 md:grid-cols-3 border-2 border-ink mb-4">
        <MatrixCell label="出勤メンバー" value={`${members.length} 人`} hero />
        <MatrixCell label="合計実働" value={`${formatMinutesAsHours(grand_total_minutes)} h`} />
        <MatrixCell
          label="人時売(打刻ベース)"
          value={store_ninjibai !== null ? `${store_ninjibai.toLocaleString('ja-JP')} 円/h` : '—'}
        />
      </div>

      <div className="mb-3 flex items-center gap-3 flex-wrap">
        <div className="flex border-2 border-ink">
          {[
            { v: true, label: 'タイムカード' },
            { v: false, label: '時間数のみ' },
          ].map((o) => (
            <button
              key={String(o.v)}
              onClick={() => timecard !== o.v && onToggle()}
              className={`px-4 py-2 font-mincho font-bold text-sm border-r-2 border-ink last:border-r-0 ${
                timecard === o.v ? 'bg-ink text-paper' : 'bg-paper'
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-muted">
          メンバーが多い月は「時間数のみ」の方が横に収まります
        </span>
      </div>

      <div className="border-2 border-ink bg-paper overflow-x-auto">
        <table className="text-sm border-collapse">
          <thead>
            <tr className="bg-ink text-paper font-mincho">
              <th className="p-2 border-r border-paper/30 sticky left-0 bg-ink z-10 w-24 text-left">
                日付
              </th>
              {members.map((m) => (
                <th key={m.staff_id} className={`p-2 border-r border-paper/20 ${colWidth}`}>
                  {m.name}
                </th>
              ))}
              <th className="p-2 bg-accent min-w-[64px]">日計</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d, i) => {
              const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
              const weekend = wd === 0 || wd === 6;
              return (
                <tr
                  key={d}
                  className={`border-b border-dotted border-stone-300 ${weekend ? 'bg-paper2' : ''}`}
                >
                  <td
                    className={`p-2 font-mono text-xs border-r border-ink sticky left-0 z-10 ${
                      weekend ? 'bg-paper2' : 'bg-paper'
                    }`}
                  >
                    {Number(d.slice(8, 10))}
                    <span className="text-[10px] text-muted ml-1">({DAY_NAMES[wd]})</span>
                  </td>
                  {members.map((m) => {
                    const c = m.cells[i];
                    const worked = (c?.work ?? 0) > 0 || c?.start;
                    if (!worked) {
                      return (
                        <td key={m.staff_id} className="p-2 text-center text-stone-300 font-mono">
                          ·
                        </td>
                      );
                    }
                    if (!timecard) {
                      return (
                        <td key={m.staff_id} className="p-2 font-mono text-center">
                          {formatMinutesAsHours(c.work)}h
                        </td>
                      );
                    }
                    return (
                      <td key={m.staff_id} className="p-1.5 text-center font-mono leading-tight">
                        {/* 1行目: 出退勤 */}
                        <div className="text-[11px]">
                          {c.start ?? '—'}
                          <span className="text-muted">〜</span>
                          {c.end ?? <span className="text-accent font-bold">未</span>}
                        </div>
                        {/* 2行目: 休憩の入り〜戻り。複数回あれば並べる */}
                        {c.breaks && c.breaks.length > 0 ? (
                          c.breaks.map((b, bi) => (
                            <div key={bi} className="text-[10px] text-muted">
                              休 {b.begin}〜
                              {b.end ?? <span className="text-accent font-bold">中</span>}
                            </div>
                          ))
                        ) : (
                          <div className="text-[10px] text-stone-300">休なし</div>
                        )}
                        {/* 3行目: 実働と休憩合計をまとめる */}
                        <div className="text-xs">
                          <b>{formatMinutesAsHours(c.work)}h</b>
                          {c.break > 0 && (
                            <span className="text-[10px] text-muted ml-1.5">休{c.break}分</span>
                          )}
                        </div>
                      </td>
                    );
                  })}
                  <td className="p-2 font-mono text-center font-bold border-l border-ink">
                    {day_totals[i] > 0 ? `${formatMinutesAsHours(day_totals[i])}h` : '·'}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="bg-gold border-t-2 border-ink font-mincho font-extrabold">
              <td className="p-2 border-r border-ink sticky left-0 bg-gold z-10 text-xs">合計</td>
              {members.map((m) => (
                <td key={m.staff_id} className="p-2 font-mono text-center">
                  {formatMinutesAsHours(m.total_minutes)}h
                  <span className="block text-[10px] font-normal opacity-70">
                    {m.work_days}日
                  </span>
                </td>
              ))}
              <td className="p-2 font-mono text-center border-l border-ink">
                {formatMinutesAsHours(grand_total_minutes)}h
              </td>
            </tr>
            <tr className="bg-paper2 border-t border-ink font-mincho font-bold">
              <td className="p-2 border-r border-ink sticky left-0 bg-paper2 z-10 text-[11px]">
                人時売平均
              </td>
              {members.map((m) => (
                <td key={m.staff_id} className="p-2 font-mono text-center text-xs text-accent">
                  {m.avg_ninjibai !== null ? m.avg_ninjibai.toLocaleString('ja-JP') : '—'}
                </td>
              ))}
              <td className="p-2 font-mono text-center text-xs text-accent border-l border-ink">
                {store_ninjibai !== null ? store_ninjibai.toLocaleString('ja-JP') : '—'}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="mt-2 text-xs text-muted">
        時刻は打刻そのまま、実働は15分丸め後です。
        日報の「ワークスケジュール(実績)」とは別集計です。
      </p>
    </div>
  );
}

function MatrixCell({ label, value, hero }: { label: string; value: string; hero?: boolean }) {
  return (
    <div
      className={`p-4 border-r-2 border-ink last:border-r-0 ${
        hero ? 'bg-ink text-paper' : 'bg-paper2'
      }`}
    >
      <div
        className={`font-mincho text-[11px] font-bold tracking-widest mb-2 ${
          hero ? 'opacity-70' : 'text-muted'
        }`}
      >
        {label}
      </div>
      <div className={`font-mono text-2xl font-extrabold leading-none ${hero ? 'text-gold' : ''}`}>
        {value}
      </div>
    </div>
  );
}
