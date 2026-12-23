'use client';
import { useState } from 'react';
import { supabase } from '@/lib/supabase';
import {
  HEALTH_RATES, HEALTH_RATE_FROM, HEALTH_RATE_TO, RATE_LABEL,
} from '@/lib/payroll/constants';
import type { PayrollMaster } from '@/lib/payroll/data';
import type { PayrollRate, PayrollSettings, RateKind } from '@/lib/payroll/types';
import { withholdingYears } from '@/lib/payroll/withholding';

const INPUT = 'block border-2 border-ink bg-paper px-2 py-1 text-sm font-normal';
const LABEL = 'text-xs font-bold';
const BTN = 'border-2 border-ink px-3 py-1 text-sm font-bold hover:bg-paper2';

export function RatesSettings({ master, onSaved }: { master: PayrollMaster; onSaved: () => Promise<void> }) {
  const [s, setS] = useState<PayrollSettings>(master.settings);
  const [pref, setPref] = useState('');
  const [n, setN] = useState({ kind: 'health' as RateKind, from: '', to: '', rate: '' });
  const set = (p: Partial<PayrollSettings>) => setS((v) => ({ ...v, ...p }));

  const done = async (r: { error: { message: string } | null }) => {
    if (r.error) alert(r.error.message);
    else await onSaved();
  };

  const saveSettings = async () => {
    if (!(s.pay_day >= 1 && s.pay_day <= 31)) return alert('支給日は1〜31で入力してください');
    await done(await supabase.from('payroll_settings').update({
      company_name: s.company_name, pay_month_offset: s.pay_month_offset, pay_day: s.pay_day,
      social_month_offset: s.social_month_offset, weekly_limit_minutes: s.weekly_limit_minutes,
    }).eq('id', 1));
  };

  const addRate = async (kind: RateKind, from: string, to: string | null, rate: number) => {
    if (!from || !(rate >= 0) || rate >= 100) return alert('開始日と料率を入力してください');
    await done(await supabase.from('payroll_rates').insert({ kind, valid_from: from, valid_to: to || null, rate }));
  };

  const setEnd = async (r: PayrollRate, to: string) =>
    done(await supabase.from('payroll_rates').update({ valid_to: to || null }).eq('id', r.id));

  const remove = async (r: PayrollRate) => {
    if (!confirm(`${RATE_LABEL[r.kind]} ${r.rate}%(${r.valid_from}〜)を削除しますか?`)) return;
    await done(await supabase.from('payroll_rates').delete().eq('id', r.id));
  };

  return (
    <div className="space-y-8 max-w-4xl">
      <section className="border-2 border-ink bg-paper p-4">
        <h2 className="font-mincho text-xl font-bold mb-3">支払いの設定</h2>
        <div className="flex flex-wrap gap-4 items-end">
          <label className={LABEL}>会社名(明細に印刷)
            <input value={s.company_name} onChange={(e) => set({ company_name: e.target.value })} className={`${INPUT} w-64`} />
          </label>
          <label className={LABEL}>支給月(月末締め)
            <select value={s.pay_month_offset} className={INPUT} onChange={(e) => set({ pay_month_offset: Number(e.target.value) })}>
              <option value={0}>当月</option><option value={1}>翌月</option><option value={2}>翌々月</option>
            </select>
          </label>
          <label className={LABEL}>支給日(31=末日)
            <input type="number" min={1} max={31} value={s.pay_day || ''} className={`${INPUT} w-24 text-right font-mono`}
              onChange={(e) => set({ pay_day: Number(e.target.value) })} />
          </label>
          <label className={LABEL}>社会保険料
            <select value={s.social_month_offset} className={INPUT} onChange={(e) => set({ social_month_offset: Number(e.target.value) })}>
              <option value={1}>支給月の前月分を引く(原則)</option><option value={0}>支給月の当月分を引く</option>
            </select>
          </label>
          <label className={LABEL}>週の法定労働時間
            <select value={s.weekly_limit_minutes} className={INPUT} onChange={(e) => set({ weekly_limit_minutes: Number(e.target.value) })}>
              <option value={2400}>40時間</option><option value={2640}>44時間(10人未満の小売業の特例)</option>
            </select>
          </label>
          <button onClick={saveSettings} className="border-2 border-ink bg-ink text-paper px-4 py-1.5 text-sm font-bold">設定を保存</button>
        </div>
        <p className="text-xs text-muted mt-3">支給日が土日祝のときは、月次計算の画面で月ごとに変更してください。</p>
      </section>

      <section>
        <h2 className="font-mincho text-xl font-bold mb-1">料率</h2>
        <p className="text-sm mb-3">
          雇用保険は本人負担分、それ以外は会社と本人の合計の率です。期限が切れた料率では計算せず、エラーで止まります。
          所得税の税額表は {withholdingYears().join('年・')}年分が入っています。
        </p>
        {!master.rates.some((r) => r.kind === 'health') && (
          <div className="border-2 border-red-700 bg-red-50 p-3 mb-4 flex flex-wrap gap-3 items-center text-sm">
            <b className="text-red-800">健康保険料率が未登録です。</b>
            <label>協会けんぽの場合、都道府県を選択:{' '}
              <select value={pref} onChange={(e) => setPref(e.target.value)} className="border-2 border-ink bg-paper px-2 py-1">
                <option value="">選択</option>
                {Object.entries(HEALTH_RATES).map(([k, v]) => <option key={k} value={k}>{k} {v}%</option>)}
              </select>
            </label>
            <button disabled={!pref} className={`${BTN} disabled:opacity-40`}
              onClick={() => addRate('health', HEALTH_RATE_FROM, HEALTH_RATE_TO, HEALTH_RATES[pref])}>
              令和8年度の料率を登録
            </button>
          </div>
        )}
        <table className="w-full border-2 border-ink bg-paper text-sm">
          <thead className="bg-ink text-paper">
            <tr>{['種類', '料率', '開始', '終了', ''].map((h, i) => <th key={i} className="p-2 text-left">{h}</th>)}</tr>
          </thead>
          <tbody>
            {master.rates.map((r) => (
              <tr key={r.id} className="border-t border-ink/40">
                <td className="p-2">{RATE_LABEL[r.kind]}</td>
                <td className="p-2 font-mono">{Number(r.rate)}%</td>
                <td className="p-2 font-mono">{r.valid_from}</td>
                <td className="p-2">
                  <input key={r.valid_to ?? ''} type="date" aria-label="終了日" defaultValue={r.valid_to ?? ''}
                    onBlur={(e) => e.target.value !== (r.valid_to ?? '') && setEnd(r, e.target.value)}
                    className="border-2 border-ink bg-paper px-2 py-0.5 font-mono" />
                </td>
                <td className="p-2"><button className="text-xs underline" onClick={() => remove(r)}>削除</button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex flex-wrap gap-3 items-end mt-4">
          <label className={LABEL}>種類
            <select value={n.kind} onChange={(e) => setN({ ...n, kind: e.target.value as RateKind })} className={INPUT}>
              {Object.entries(RATE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <label className={LABEL}>料率(%)
            <input type="number" step={0.001} min={0} value={n.rate} onChange={(e) => setN({ ...n, rate: e.target.value })} className={`${INPUT} w-24 text-right font-mono`} />
          </label>
          <label className={LABEL}>開始
            <input type="date" value={n.from} onChange={(e) => setN({ ...n, from: e.target.value })} className={INPUT} />
          </label>
          <label className={LABEL}>終了
            <input type="date" value={n.to} onChange={(e) => setN({ ...n, to: e.target.value })} className={INPUT} />
          </label>
          <button className={BTN} onClick={() => n.rate === '' ? alert('料率を入力してください') : addRate(n.kind, n.from, n.to || null, Number(n.rate))}>
            料率を追加
          </button>
        </div>
      </section>
    </div>
  );
}
