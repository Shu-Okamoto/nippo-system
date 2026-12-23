'use client';
import { useState } from 'react';
import { supabase } from '@/lib/supabase';
import { addMonths, termsFor } from '@/lib/payroll/calc';
import {
  COMMUTE_LIMITS, HEALTH_GRADES, PAY_TYPE_LABEL, PENSION_GRADES, pensionGradeFor,
} from '@/lib/payroll/constants';
import { monthLabel, yen, type PayrollMaster } from '@/lib/payroll/data';
import type { CommuteType, PayTerms, PayType } from '@/lib/payroll/types';

const INPUT = 'block border-2 border-ink bg-paper px-2 py-1 text-sm font-normal';
const LABEL = 'text-xs font-bold';

const thisMonth = () => `${new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7)}-01`;

export function StaffTerms({ master, onSaved }: { master: PayrollMaster; onSaved: () => Promise<void> }) {
  const [selected, setSelected] = useState<number | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const month = thisMonth();
  const storeName = (id: number) => master.stores.find((s) => s.id === id)?.name ?? '';
  const list = master.staff.filter((s) => s.is_active || showInactive);
  const unset = list.filter((s) => s.is_active && !master.terms.some((t) => t.staff_id === s.id)).length;

  return (
    <div className="grid lg:grid-cols-[320px_1fr] gap-6 items-start">
      <div>
        <div className="flex justify-between items-center mb-2 text-sm">
          <span className="font-bold">{unset > 0 ? `未登録 ${unset}人` : '全員登録済み'}</span>
          <label className="flex gap-1 items-center text-xs">
            <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
            停止中も表示
          </label>
        </div>
        <ul className="border-2 border-ink bg-paper divide-y divide-ink/30 max-h-[70vh] overflow-y-auto">
          {list.map((s) => {
            const t = termsFor(master.terms, s.id, month) ?? master.terms.find((x) => x.staff_id === s.id);
            return (
              <li key={s.id}>
                <button
                  onClick={() => setSelected(s.id)}
                  aria-pressed={selected === s.id}
                  className={`w-full text-left px-3 py-2 text-sm flex justify-between gap-2 ${
                    selected === s.id ? 'bg-ink text-paper' : 'hover:bg-paper2'
                  }`}
                >
                  <span>{s.name}<span className="block text-[11px] opacity-70">{storeName(s.store_id)}</span></span>
                  <span className="text-right text-xs">
                    {t ? <>{PAY_TYPE_LABEL[t.pay_type]}<span className="block font-mono">{yen(t.base_amount)}円</span></>
                      : <b>未登録</b>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      {selected === null
        ? <p className="text-sm text-muted p-4">左の一覧からスタッフを選んでください。</p>
        : <Editor key={selected} staffId={selected} master={master} onSaved={onSaved} />}
    </div>
  );
}

function Editor({ staffId, master, onSaved }: { staffId: number; master: PayrollMaster; onSaved: () => Promise<void> }) {
  const month = thisMonth();
  const history = master.terms.filter((t) => t.staff_id === staffId);
  const current = termsFor(master.terms, staffId, month) ?? history[0];
  const [f, setF] = useState<PayTerms>(() => {
    const blank: PayTerms = {
      staff_id: staffId, effective_month: addMonths(month, -1), pay_type: 'hourly', base_amount: 0,
      monthly_minutes: null, overtime_eligible: true, allowances: [], commute_type: 'none',
      commute_amount: 0, commute_nontax_limit: 150000, tax_table: 'kou', dependents: 0,
      health_standard: 0, pension_standard: 0, care_insured: false, employment_insured: false,
    };
    return current ? { ...current } : blank;
  });
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<PayTerms>) => setF((v) => ({ ...v, ...p }));
  const name = master.staff.find((s) => s.id === staffId)?.name ?? '';
  const isNew = !history.some((h) => h.effective_month === f.effective_month);

  const save = async () => {
    if (f.base_amount <= 0) return alert('金額を入力してください');
    if (f.allowances.some((a) => !a.name.trim() || !Number.isInteger(a.amount) || a.amount <= 0)) {
      return alert('手当の名前と金額を入力してください');
    }
    const deductions = f.deductions ?? [];
    if (deductions.some((d) => !d.name.trim() || !Number.isInteger(d.amount) || d.amount <= 0)) {
      return alert('毎月の控除の名前と金額を入力してください');
    }
    if (!isNew && !confirm(
      `${monthLabel(f.effective_month)}からの条件を上書きします。\n昇給や変更の場合は、適用開始月を変えて保存すると前の条件が残ります。\n\n上書きしますか?`
    )) return;
    setBusy(true);
    const { updated_at: _drop, ...row } = f as PayTerms & { updated_at?: string };
    const { error } = await supabase.from('staff_pay_terms').upsert(row);
    // PGRST204 = 列が無い
    if (error?.code === 'PGRST204') alert('毎月の控除を使うには 39_payroll_deductions.sql を実行してください');
    else if (error) alert(error.message);
    else await onSaved();
    setBusy(false);
  };

  const remove = async (t: PayTerms) => {
    if (!confirm(`${monthLabel(t.effective_month)}からの条件を削除しますか?`)) return;
    const { error } = await supabase.from('staff_pay_terms').delete()
      .eq('staff_id', staffId).eq('effective_month', t.effective_month);
    if (error) alert(error.message);
    else await onSaved();
  };

  const num = (v: string) => Math.max(0, Math.floor(Number(v) || 0));

  return (
    <div className="border-2 border-ink bg-paper p-4 space-y-5">
      <h2 className="font-mincho text-xl font-bold">{name}</h2>

      <div className="flex flex-wrap gap-4">
        <label className={LABEL}>
          適用開始月
          <input type="month" value={f.effective_month.slice(0, 7)} className={INPUT}
            onChange={(e) => e.target.value && set({ effective_month: `${e.target.value}-01` })} />
        </label>
        <label className={LABEL}>
          給与形態
          <select value={f.pay_type} className={INPUT} onChange={(e) => set({ pay_type: e.target.value as PayType })}>
            {Object.entries(PAY_TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className={LABEL}>
          {f.pay_type === 'hourly' ? '時給(円)' : '月額(円)'}
          <input type="number" min={0} value={f.base_amount || ''} className={`${INPUT} w-32 text-right font-mono`}
            onChange={(e) => set({ base_amount: num(e.target.value) })} />
        </label>
        {f.pay_type !== 'fixed' && (
          <label className={LABEL}>
            月平均の所定労働時間
            <input type="number" min={0} step={0.25} value={f.monthly_minutes ? f.monthly_minutes / 60 : ''}
              placeholder={f.pay_type === 'hourly' ? '手当がなければ不要' : '例 160'}
              className={`${INPUT} w-44 text-right font-mono`}
              onChange={(e) => set({ monthly_minutes: Math.round(Number(e.target.value) * 60) || null })} />
          </label>
        )}
      </div>
      {f.pay_type !== 'fixed' && (
        <label className="flex gap-2 items-center text-sm">
          <input type="checkbox" checked={f.overtime_eligible} onChange={(e) => set({ overtime_eligible: e.target.checked })} />
          時間外・休日の割増を付ける(労働基準法上の管理監督者だけ外す)
        </label>
      )}

      <fieldset className="border-t border-ink/40 pt-3 space-y-2">
        <legend className="text-sm font-bold pr-2">毎月の手当</legend>
        {f.allowances.map((a, i) => {
          const upd = (p: Partial<typeof a>) =>
            set({ allowances: f.allowances.map((x, j) => (j === i ? { ...x, ...p } : x)) });
          return (
            <div key={i} className="flex flex-wrap gap-2 items-center text-sm">
              <input aria-label="手当の名前" value={a.name} placeholder="役職手当" className={`${INPUT} w-40`}
                onChange={(e) => upd({ name: e.target.value })} />
              <input aria-label="手当の金額" type="number" min={0} value={a.amount || ''}
                className={`${INPUT} w-28 text-right font-mono`} onChange={(e) => upd({ amount: num(e.target.value) })} />円
              <label className="flex gap-1 items-center text-xs">
                <input type="checkbox" checked={a.in_overtime_base} onChange={(e) => upd({ in_overtime_base: e.target.checked })} />
                残業単価に含める
              </label>
              <button className="text-xs underline"
                onClick={() => set({ allowances: f.allowances.filter((_, j) => j !== i) })}>削除</button>
            </div>
          );
        })}
        <button className="text-sm underline font-bold"
          onClick={() => set({ allowances: [...f.allowances, { name: '', amount: 0, in_overtime_base: true }] })}>
          + 手当を追加
        </button>
      </fieldset>

      <fieldset className="border-t border-ink/40 pt-3 flex flex-wrap gap-4">
        <legend className="text-sm font-bold pr-2">通勤手当</legend>
        <label className={LABEL}>
          支給方法
          <select value={f.commute_type} className={INPUT} onChange={(e) => set({ commute_type: e.target.value as CommuteType })}>
            <option value="none">なし</option><option value="monthly">月額</option><option value="daily">出勤1日ごと</option>
          </select>
        </label>
        {f.commute_type !== 'none' && <>
          <label className={LABEL}>
            金額(円)
            <input type="number" min={0} value={f.commute_amount || ''} className={`${INPUT} w-28 text-right font-mono`}
              onChange={(e) => set({ commute_amount: num(e.target.value) })} />
          </label>
          <label className={LABEL}>
            通勤方法(非課税の上限)
            <select value={f.commute_nontax_limit} className={INPUT}
              onChange={(e) => set({ commute_nontax_limit: Number(e.target.value) })}>
              {COMMUTE_LIMITS.map((c) => <option key={c.label} value={c.limit}>{c.label}({yen(c.limit)}円)</option>)}
            </select>
          </label>
        </>}
      </fieldset>

      <fieldset className="border-t border-ink/40 pt-3 flex flex-wrap gap-4 items-end">
        <legend className="text-sm font-bold pr-2">社会保険・雇用保険</legend>
        <label className={LABEL}>
          健康保険の標準報酬月額
          <select value={f.health_standard} className={INPUT}
            onChange={(e) => {
              const h = Number(e.target.value);
              set({ health_standard: h, pension_standard: pensionGradeFor(h) });
            }}>
            <option value={0}>未加入</option>
            {HEALTH_GRADES.map((g) => <option key={g} value={g}>{yen(g)}円</option>)}
          </select>
        </label>
        <label className={LABEL}>
          厚生年金の標準報酬月額
          <select value={f.pension_standard} className={INPUT} onChange={(e) => set({ pension_standard: Number(e.target.value) })}>
            <option value={0}>未加入(70歳以上など)</option>
            {PENSION_GRADES.map((g) => <option key={g} value={g}>{yen(g)}円</option>)}
          </select>
        </label>
        <label className="flex gap-1 items-center text-sm">
          <input type="checkbox" checked={f.care_insured} onChange={(e) => set({ care_insured: e.target.checked })} />
          介護保険(40〜64歳)
        </label>
        {f.pay_type !== 'fixed' && (
          <label className="flex gap-1 items-center text-sm">
            <input type="checkbox" checked={f.employment_insured} onChange={(e) => set({ employment_insured: e.target.checked })} />
            雇用保険
          </label>
        )}
      </fieldset>

      <fieldset className="border-t border-ink/40 pt-3 flex flex-wrap gap-4">
        <legend className="text-sm font-bold pr-2">所得税</legend>
        <label className={LABEL}>
          扶養控除等申告書
          <select value={f.tax_table} className={INPUT} onChange={(e) => set({ tax_table: e.target.value as 'kou' | 'otsu' })}>
            <option value="kou">提出あり(甲欄)</option><option value="otsu">提出なし(乙欄)</option>
          </select>
        </label>
        {f.tax_table === 'kou' && (
          <label className={LABEL}>
            扶養親族等の数
            <input type="number" min={0} max={20} value={f.dependents} className={`${INPUT} w-24 text-right font-mono`}
              onChange={(e) => set({ dependents: Math.min(20, num(e.target.value)) })} />
          </label>
        )}
      </fieldset>

      <fieldset className="border-t border-ink/40 pt-3 space-y-2">
        <legend className="text-sm font-bold pr-2">毎月の控除(所得補償保険など)</legend>
        {(f.deductions ?? []).map((d, i, all) => {
          const upd = (p: Partial<typeof d>) =>
            set({ deductions: all.map((x, j) => (j === i ? { ...x, ...p } : x)) });
          return (
            <div key={i} className="flex flex-wrap gap-2 items-center text-sm">
              <input aria-label="控除の名前" value={d.name} placeholder="所得補償保険" className={`${INPUT} w-40`}
                onChange={(e) => upd({ name: e.target.value })} />
              <input aria-label="控除の金額" type="number" min={0} value={d.amount || ''}
                className={`${INPUT} w-28 text-right font-mono`} onChange={(e) => upd({ amount: num(e.target.value) })} />円
              <button className="text-xs underline"
                onClick={() => set({ deductions: all.filter((_, j) => j !== i) })}>削除</button>
            </div>
          );
        })}
        <button className="text-sm underline font-bold"
          onClick={() => set({ deductions: [...(f.deductions ?? []), { name: '', amount: 0 }] })}>
          + 控除を追加
        </button>
        <p className="text-xs text-muted">税と社会保険料を計算したあとの手取りから引きます。</p>
      </fieldset>

      <button disabled={busy} onClick={save}
        className="border-2 border-ink bg-ink text-paper px-5 py-2 text-sm font-bold disabled:opacity-40">
        {isNew ? `${monthLabel(f.effective_month)}からの条件として登録` : '条件を上書き保存'}
      </button>

      {history.length > 0 && (
        <div className="border-t border-ink/40 pt-3 text-sm">
          <div className="font-bold mb-1">条件の履歴</div>
          <ul className="space-y-1">
            {history.map((h) => (
              <li key={h.effective_month} className="flex gap-3 items-center">
                <span className="font-mono w-28">{monthLabel(h.effective_month)}〜</span>
                <span>{PAY_TYPE_LABEL[h.pay_type]} {yen(h.base_amount)}円</span>
                <button className="underline text-xs" onClick={() => setF({ ...h })}>開く</button>
                <button className="underline text-xs" onClick={() => remove(h)}>削除</button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <ResidentTaxEditor staffId={staffId} master={master} onSaved={onSaved} />
    </div>
  );
}

function ResidentTaxEditor({ staffId, master, onSaved }: { staffId: number; master: PayrollMaster; onSaved: () => Promise<void> }) {
  const now = thisMonth();
  const list = master.residentTaxes.filter((r) => r.staff_id === staffId);
  const defaultYear = Number(now.slice(0, 4)) - (Number(now.slice(5, 7)) >= 6 ? 0 : 1);
  const at = (y: number) => list.find((r) => r.fiscal_year === y);
  const [year, setYear] = useState(defaultYear);
  const [june, setJune] = useState(String(at(defaultYear)?.june_amount ?? ''));
  const [monthly, setMonthly] = useState(String(at(defaultYear)?.monthly_amount ?? ''));

  const changeYear = (y: number) => {
    setYear(y);
    setJune(String(at(y)?.june_amount ?? ''));
    setMonthly(String(at(y)?.monthly_amount ?? ''));
  };

  const save = async () => {
    const j = Number(june), m = Number(monthly);
    if (june === '' || monthly === '' || !Number.isInteger(j) || !Number.isInteger(m) || j < 0 || m < 0) {
      return alert('6月分と7月以降の金額を入力してください');
    }
    const { error } = await supabase.from('staff_resident_tax')
      .upsert({ staff_id: staffId, fiscal_year: year, june_amount: j, monthly_amount: m });
    if (error) alert(error.message);
    else await onSaved();
  };

  const remove = async () => {
    if (!confirm(`${year}年度の住民税を削除しますか?`)) return;
    const { error } = await supabase.from('staff_resident_tax').delete().eq('staff_id', staffId).eq('fiscal_year', year);
    if (error) return alert(error.message);
    setJune('');
    setMonthly('');
    await onSaved();
  };

  return (
    <div className="border-t border-ink/40 pt-3">
      <div className="text-sm font-bold mb-2">住民税(市区町村の通知書どおりに入力。給与から引かない人は空のまま)</div>
      <div className="flex flex-wrap gap-4 items-end">
        <label className={LABEL}>
          年度
          <select value={year} className={INPUT} onChange={(e) => changeYear(Number(e.target.value))}>
            {[defaultYear - 1, defaultYear, defaultYear + 1].map((y) => (
              <option key={y} value={y}>{y}年6月〜{y + 1}年5月</option>
            ))}
          </select>
        </label>
        <label className={LABEL}>6月分
          <input type="number" min={0} value={june} onChange={(e) => setJune(e.target.value)} className={`${INPUT} w-28 text-right font-mono`} />
        </label>
        <label className={LABEL}>7月〜翌5月(毎月)
          <input type="number" min={0} value={monthly} onChange={(e) => setMonthly(e.target.value)} className={`${INPUT} w-28 text-right font-mono`} />
        </label>
        <button onClick={save} className="border-2 border-ink px-3 py-1 text-sm font-bold hover:bg-paper2">住民税を保存</button>
        {at(year) && <button onClick={remove} className="text-xs underline">削除</button>}
      </div>
    </div>
  );
}
