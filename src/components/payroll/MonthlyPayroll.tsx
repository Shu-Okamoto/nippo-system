'use client';
import { Fragment, useCallback, useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { addMonths, monthEnd } from '@/lib/payroll/calc';
import { buildCsv } from '@/lib/payroll/csv';
import {
  hours, loadMonth, monthLabel, yen, type MonthData, type PayrollMaster, type SlipRow,
} from '@/lib/payroll/data';
import type { Adjustment, AdjustmentKind, SlipInput } from '@/lib/payroll/types';
import { Lines, PaySlips } from './PaySlips';

const KIND_LABEL: Record<AdjustmentKind, string> = {
  earning: '支給を足す(課税)',
  absence: '支給から引く(欠勤・遅刻など)',
  reimburse: '立替精算など(非課税)',
  deduction: '控除する(社員購入など)',
};

const BTN = 'border-2 border-ink px-3 py-1.5 text-sm font-bold hover:bg-paper2 disabled:opacity-40 disabled:cursor-not-allowed';

function jstToday(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export function MonthlyPayroll({ master }: { master: PayrollMaster }) {
  const [month, setMonth] = useState(() => addMonths(`${jstToday().slice(0, 7)}-01`, -1));
  const [data, setData] = useState<MonthData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [printIds, setPrintIds] = useState<number[] | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      return await loadMonth(master, month);
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, [master, month]);

  // 月をすばやく切り替えたとき、遅れて届いた前の月の結果を表示しない
  useEffect(() => {
    let alive = true;
    setData(null);
    setOpen(null);
    load().then((d) => { if (alive) setData(d); });
    return () => { alive = false; };
  }, [load]);

  // 印刷する人を描画し終えてから印刷ダイアログを出す
  useEffect(() => {
    if (!printIds) return;
    const done = () => setPrintIds(null);
    window.addEventListener('afterprint', done, { once: true });
    window.print();
    return () => window.removeEventListener('afterprint', done);
  }, [printIds]);

  const run = async (fn: () => PromiseLike<{ error: { message: string } | null }>): Promise<boolean> => {
    setBusy(true);
    const { error: e } = await fn();
    if (e) alert(e.message);
    else setData(await load());
    setBusy(false);
    return !e;
  };

  const rows = data?.rows ?? [];
  const confirmed = data?.run?.status === 'confirmed';
  const blocked = rows.filter((r) => r.result.errors.length > 0);
  const warned = rows.filter((r) => r.result.warnings.length > 0);
  const total = (f: (r: SlipRow) => number) => rows.reduce((s, r) => s + f(r), 0);

  const confirmRun = async () => {
    if (!data) return;
    // 開いたままの画面で古い勤怠を確定しないよう、直前に読み直す
    setBusy(true);
    const fresh = await load();
    setBusy(false);
    if (!fresh) return;
    const same = JSON.stringify(fresh.rows) === JSON.stringify(data.rows) && fresh.payDate === data.payDate;
    setData(fresh);
    if (!same) {
      alert('表示後に勤怠か条件が変わったため、計算し直しました。内容を確認してからもう一度確定してください。');
      return;
    }
    const notes = [
      jstToday() <= monthEnd(month) ? '※ この月はまだ終わっていません。' : '',
      warned.length > 0 ? `※ 確認事項が ${warned.length} 人に残っています。` : '',
    ].filter(Boolean).join('\n');
    if (!confirm(
      `${monthLabel(month)}分の給与を確定します。\n${rows.length}人 / 差引支給額 合計 ${yen(total((r) => r.result.net))}円\n支給日 ${data.payDate}\n${notes}\n\n確定すると、あとで打刻や条件を直しても金額は変わりません。`
    )) return;
    await run(() => supabase.rpc('confirm_payroll', {
      p_month: month,
      p_pay_date: data.payDate,
      p_slips: fresh.rows.map((r) => ({ staff_id: r.staff_id, input: r.input, result: r.result })),
    }));
  };

  const reopen = async () => {
    const reason = prompt('確定を解除する理由を入力してください(履歴に残ります)');
    if (!reason) return;
    await run(() => supabase.rpc('reopen_payroll', { p_month: month, p_reason: reason }));
  };

  const downloadCsv = () => {
    const url = URL.createObjectURL(new Blob([buildCsv(rows)], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `給与_${month.slice(0, 7)}${confirmed ? '' : '_未確定'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <div className="no-print">
        <div className="flex flex-wrap items-end gap-3 mb-4">
          <button className={BTN} onClick={() => setMonth(addMonths(month, -1))} aria-label="前の月">←</button>
          <label className="text-xs font-bold">
            対象月
            <input
              type="month"
              value={month.slice(0, 7)}
              onChange={(e) => e.target.value && setMonth(`${e.target.value}-01`)}
              className="block border-2 border-ink bg-paper px-2 py-1 font-mono text-base"
            />
          </label>
          <button className={BTN} onClick={() => setMonth(addMonths(month, 1))} aria-label="次の月">→</button>
          <label className="text-xs font-bold">
            支給日
            <input
              type="date"
              value={data?.payDate ?? ''}
              disabled={!data || confirmed || busy}
              onChange={(e) =>
                e.target.value &&
                run(() => supabase.rpc('save_payroll_pay_date', { p_month: month, p_pay_date: e.target.value }))
              }
              className="block border-2 border-ink bg-paper px-2 py-1 font-mono text-base disabled:opacity-60"
            />
          </label>
          <span className={`px-3 py-1.5 text-sm font-bold border-2 border-ink ${confirmed ? 'bg-ink text-paper' : 'bg-amber-100'}`}>
            {confirmed ? '確定済み' : '未確定'}
          </span>
          <div className="ml-auto flex flex-wrap gap-2">
            <button className={BTN} disabled={!rows.length} onClick={downloadCsv}>CSV</button>
            <button className={BTN} disabled={!rows.length} onClick={() => setPrintIds(rows.map((r) => r.staff_id))}>
              明細を全員分印刷
            </button>
            {confirmed ? (
              <button className={BTN} disabled={busy} onClick={reopen}>確定を解除</button>
            ) : (
              <button
                className="border-2 border-ink bg-ink text-paper px-4 py-1.5 text-sm font-bold disabled:opacity-40 disabled:cursor-not-allowed"
                disabled={busy || !rows.length || blocked.length > 0}
                onClick={confirmRun}
              >
                給与を確定する
              </button>
            )}
          </div>
        </div>

        {error && <Notice tone="error">読み込めませんでした: {error}</Notice>}
        {!error && !data && <div className="p-8 font-mincho">計算中…</div>}
        {!confirmed && blocked.length > 0 && (
          <Notice tone="error">
            {blocked.length}人にエラーがあるため確定できません。赤い行を開いて内容を確認してください。
          </Notice>
        )}
        {rows.some((r) => r.drifted) && (
          <Notice tone="warn">
            確定後に勤怠か条件が変わった人がいます({rows.filter((r) => r.drifted).map((r) => r.staff_name).join('、')})。
            表示は確定時の金額です。直す場合は確定を解除してください。
          </Notice>
        )}

        {data && rows.length === 0 && (
          <div className="border-2 border-ink bg-paper p-6">
            {monthLabel(month)}の勤怠も、支給する給与条件もありません。「個人の給与条件」から登録してください。
          </div>
        )}
        {rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full border-2 border-ink bg-paper text-sm whitespace-nowrap">
              <thead className="bg-ink text-paper">
                <tr>
                  {['氏名', '店舗'].map((h) => <th key={h} className="p-2 text-left">{h}</th>)}
                  {['日数', '時間', '時間外', '総支給', '社会保険', '所得税', '住民税', '差引支給'].map((h) => (
                    <th key={h} className="p-2 text-right">{h}</th>
                  ))}
                  <th className="p-2 text-left">確認</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const x = r.result;
                  const bad = x.errors.length > 0;
                  const ded = (n: string) => x.deductions.find((l) => l.name === n)?.amount ?? 0;
                  return (
                    <Fragment key={r.staff_id}>
                      <tr className={`border-t border-ink ${bad && !confirmed ? 'bg-red-50' : ''}`}>
                        <td className="p-2">
                          <button
                            className="font-bold underline underline-offset-2"
                            aria-expanded={open === r.staff_id}
                            onClick={() => setOpen(open === r.staff_id ? null : r.staff_id)}
                          >
                            {r.staff_name}
                          </button>
                        </td>
                        <td className="p-2">{r.store_name}</td>
                        {[
                          String(x.minutes.days), hours(x.minutes.total),
                          hours(x.minutes.overtime + x.minutes.overtime60 + x.minutes.holiday),
                          yen(x.gross), yen(x.social_total), yen(ded('所得税')), yen(ded('住民税')),
                        ].map((v, i) => <td key={i} className="p-2 text-right font-mono">{v}</td>)}
                        <td className="p-2 text-right font-mono font-bold">{yen(x.net)}</td>
                        <td className="p-2">
                          {!confirmed && bad && <span className="font-bold text-red-700">エラー {x.errors.length}</span>}
                          {!confirmed && !bad && x.warnings.length > 0 && (
                            <span className="font-bold text-amber-800">確認 {x.warnings.length}</span>
                          )}
                        </td>
                      </tr>
                      {open === r.staff_id && (
                        <tr className="border-t border-ink bg-paper2">
                          <td colSpan={11} className="p-4 whitespace-normal">
                            <Detail
                              key={JSON.stringify(r.input)}
                              row={r}
                              locked={confirmed}
                              busy={busy}
                              onPrint={() => setPrintIds([r.staff_id])}
                              onSave={(input) =>
                                run(() => supabase.rpc('save_payroll_input', {
                                  p_month: month, p_pay_date: data!.payDate, p_staff_id: r.staff_id, p_input: input,
                                }))
                              }
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-ink font-bold">
                  <td className="p-2" colSpan={2}>合計 {rows.length}人</td>
                  <td />
                  <td className="p-2 text-right font-mono">{hours(total((r) => r.result.minutes.total))}</td>
                  <td />
                  <td className="p-2 text-right font-mono">{yen(total((r) => r.result.gross))}</td>
                  <td className="p-2 text-right font-mono">{yen(total((r) => r.result.social_total))}</td>
                  <td colSpan={2} />
                  <td className="p-2 text-right font-mono">{yen(total((r) => r.result.net))}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>
      {printIds && (
        <PaySlips
          rows={rows.filter((r) => printIds.includes(r.staff_id))}
          month={month}
          companyName={master.settings.company_name}
          draft={!confirmed}
        />
      )}
    </>
  );
}

function Notice({ tone, children }: { tone: 'error' | 'warn'; children: React.ReactNode }) {
  return (
    <div className={`border-2 p-3 mb-4 text-sm font-bold ${
      tone === 'error' ? 'border-red-700 bg-red-50 text-red-800' : 'border-amber-700 bg-amber-50 text-amber-900'
    }`}>
      {children}
    </div>
  );
}

function Detail({
  row, locked, busy, onSave, onPrint,
}: {
  row: SlipRow; locked: boolean; busy: boolean;
  onSave: (i: SlipInput) => Promise<boolean>; onPrint: () => void;
}) {
  const [input, setInput] = useState<SlipInput>(row.input);
  const x = row.result;
  const dirty = JSON.stringify(input) !== JSON.stringify(row.input);

  const setAdj = (i: number, patch: Partial<Adjustment>) =>
    setInput({ ...input, adjustments: input.adjustments.map((a, j) => (j === i ? { ...a, ...patch } : a)) });

  const save = () => {
    if (input.adjustments.some((a) => !a.name.trim() || !Number.isInteger(a.amount) || a.amount <= 0)) {
      alert('調整の項目名と金額(1円以上の整数)を入れてください');
      return;
    }
    onSave(input);
  };

  return (
    <div className="space-y-4">
      {!locked && x.errors.length > 0 && (
        <ul className="text-sm text-red-800 font-bold list-disc pl-5">{x.errors.map((e) => <li key={e}>{e}</li>)}</ul>
      )}
      {!locked && x.warnings.length > 0 && (
        <ul className="text-sm text-amber-900 list-disc pl-5">{x.warnings.map((e) => <li key={e}>{e}</li>)}</ul>
      )}
      <div className="grid md:grid-cols-2 gap-4 items-start">
        <Lines title="支給" lines={x.earnings} totalLabel="総支給額" total={x.gross} />
        <Lines title="控除" lines={x.deductions} totalLabel="控除合計" total={x.deduction_total} />
      </div>
      <p className="text-xs text-muted">
        通常 {hours(x.minutes.normal)}h / 時間外 {hours(x.minutes.overtime)}h
        {x.minutes.overtime60 > 0 && ` / 60時間超 ${hours(x.minutes.overtime60)}h`}
        {' '}/ 法定休日 {hours(x.minutes.holiday)}h / 深夜 {hours(x.minutes.night)}h。
        社会保険料は{monthLabel(x.insurance_month)}分、所得税の対象は{yen(x.income_tax_base)}円。
      </p>

      {!locked && (
        <div className="border-2 border-ink bg-paper p-3 space-y-3">
          <div className="font-bold text-sm">今月だけの調整</div>
          {input.adjustments.map((a, i) => (
            <div key={i} className="flex flex-wrap gap-2 items-center text-sm">
              <select
                aria-label="種類" value={a.kind}
                onChange={(e) => setAdj(i, { kind: e.target.value as AdjustmentKind })}
                className="border-2 border-ink bg-paper px-2 py-1"
              >
                {Object.entries(KIND_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              <input
                aria-label="項目名" placeholder="項目名(例: 有給休暇)" value={a.name}
                onChange={(e) => setAdj(i, { name: e.target.value })}
                className="border-2 border-ink bg-paper px-2 py-1 w-52"
              />
              <input
                aria-label="金額" type="number" min={1} value={a.amount || ''}
                onChange={(e) => setAdj(i, { amount: Number(e.target.value) })}
                className="border-2 border-ink bg-paper px-2 py-1 w-32 text-right font-mono"
              />円
              <button
                className="text-xs underline"
                onClick={() => setInput({ ...input, adjustments: input.adjustments.filter((_, j) => j !== i) })}
              >
                削除
              </button>
            </div>
          ))}
          <button
            className={BTN}
            onClick={() => setInput({ ...input, adjustments: [...input.adjustments, { kind: 'earning', name: '', amount: 0 }] })}
          >
            + 調整を追加
          </button>
          <div className="flex flex-wrap gap-4 items-end text-sm">
            <label className="text-xs font-bold">
              社会保険料
              <select
                value={input.social_months}
                onChange={(e) => setInput({ ...input, social_months: Number(e.target.value) })}
                className="block border-2 border-ink bg-paper px-2 py-1 text-sm font-normal"
              >
                <option value={0}>引かない(入社月など)</option>
                <option value={1}>1か月分</option>
                <option value={2}>2か月分(末日退職など)</option>
              </select>
            </label>
            <label className="text-xs font-bold flex-1 min-w-60">
              明細に載せる備考
              <input
                value={input.memo}
                onChange={(e) => setInput({ ...input, memo: e.target.value })}
                className="block w-full border-2 border-ink bg-paper px-2 py-1 text-sm font-normal"
              />
            </label>
            <button
              className="border-2 border-ink bg-ink text-paper px-4 py-1.5 text-sm font-bold disabled:opacity-40"
              disabled={!dirty || busy} onClick={save}
            >
              保存して再計算
            </button>
          </div>
        </div>
      )}
      <button className={BTN} onClick={onPrint}>この人の明細を印刷</button>
    </div>
  );
}
