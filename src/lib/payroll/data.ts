import { supabase } from '@/lib/supabase';
import type { Staff, Store } from '@/lib/types';
import { DEFAULT_INPUT, calcSlip, defaultPayDate, monthEnd, termsFor, weekStart } from './calc';
import type {
  AttendanceDay, PayrollRate, PayrollSettings, PayTerms, ResidentTax, SlipInput, SlipResult,
} from './types';

export type PayrollMaster = {
  staff: Staff[];
  stores: Store[];
  terms: PayTerms[];
  residentTaxes: ResidentTax[];
  rates: PayrollRate[];
  settings: PayrollSettings;
};

export type PayrollRun = {
  month: string;
  pay_date: string;
  status: 'draft' | 'confirmed';
  confirmed_at: string | null;
};

type StoredSlip = {
  month: string;
  staff_id: number;
  staff_name: string | null;
  store_name: string | null;
  input: SlipInput | null;
  result: SlipResult | null;
};

export type SlipRow = {
  staff_id: number;
  staff_name: string;
  store_name: string;
  input: SlipInput;
  result: SlipResult;
  // 確定後に勤怠や条件が変わり、今計算すると手取りが違う
  drifted: boolean;
};

export type MonthData = { run: PayrollRun | null; payDate: string; rows: SlipRow[] };

// 1つでも読めなければ計算しない。欠けたまま計算すると誤った金額が出る
function unwrap<T>(r: { data: T | null; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
}

export async function loadMaster(): Promise<PayrollMaster> {
  const [staff, stores, terms, taxes, rates, settings] = await Promise.all([
    supabase.from('staff').select('*').order('store_id').order('sort_order').order('id'),
    supabase.from('stores').select('*').order('id'),
    supabase.from('staff_pay_terms').select('*').order('effective_month', { ascending: false }),
    supabase.from('staff_resident_tax').select('*').order('fiscal_year', { ascending: false }),
    supabase.from('payroll_rates').select('*').order('kind').order('valid_from'),
    supabase.from('payroll_settings').select('*').single(),
  ]);
  return {
    staff: unwrap<Staff[]>(staff),
    stores: unwrap<Store[]>(stores),
    terms: unwrap<PayTerms[]>(terms),
    residentTaxes: unwrap<ResidentTax[]>(taxes),
    rates: unwrap<PayrollRate[]>(rates),
    settings: unwrap<PayrollSettings>(settings),
  };
}

export async function loadMonth(master: PayrollMaster, month: string): Promise<MonthData> {
  const [runRes, slipRes, attRes] = await Promise.all([
    supabase.from('payroll_runs').select('*').eq('month', month).maybeSingle(),
    supabase.from('payroll_slips').select('*').eq('month', month),
    supabase.rpc('get_payroll_attendance', { p_from: weekStart(month), p_month: month }),
  ]);
  const run = unwrap<PayrollRun | null>(runRes);
  const slips = unwrap<StoredSlip[]>(slipRes);
  const att = unwrap<{ days: AttendanceDay[]; missing: { staff_id: number; date: string }[] }>(attRes);

  const payDate = run?.pay_date ?? defaultPayDate(month, master.settings);
  const confirmed = run?.status === 'confirmed';
  const slipOf = new Map(slips.map((s) => [s.staff_id, s]));
  const storeName = new Map(master.stores.map((s) => [s.id, s.name]));

  const worked = new Set<number>();
  for (const d of att.days) if (d.date >= month) worked.add(d.staff_id);
  for (const d of att.missing) worked.add(d.staff_id);

  const rows: SlipRow[] = [];
  for (const s of master.staff) {
    const stored = slipOf.get(s.id);
    const input = stored?.input ?? DEFAULT_INPUT;
    const result = calcSlip({
      staffId: s.id,
      month,
      payDate,
      terms: master.terms,
      residentTaxes: master.residentTaxes,
      rates: master.rates,
      settings: master.settings,
      days: att.days.filter((d) => d.staff_id === s.id),
      missingDays: att.missing.filter((d) => d.staff_id === s.id).map((d) => d.date),
      input,
    });

    if (confirmed) {
      if (!stored?.result) continue;
      rows.push({
        staff_id: s.id,
        staff_name: stored.staff_name ?? s.name,
        store_name: stored.store_name ?? '',
        input,
        result: stored.result,
        drifted: stored.result.net !== result.net || stored.result.gross !== result.gross,
      });
      continue;
    }

    const hasPayable =
      s.is_active &&
      termsFor(master.terms, s.id, month) !== null &&
      (result.gross !== 0 || result.deduction_total !== 0);
    if (!worked.has(s.id) && !hasPayable && input.adjustments.length === 0) continue;
    rows.push({
      staff_id: s.id,
      staff_name: s.name,
      store_name: storeName.get(s.store_id) ?? '',
      input,
      result,
      drifted: false,
    });
  }
  return { run, payDate, rows };
}

export const monthLabel = (month: string) =>
  `${Number(month.slice(0, 4))}年${Number(month.slice(5, 7))}月`;

export const periodLabel = (month: string) =>
  `${month.replace(/-/g, '/')} 〜 ${monthEnd(month).replace(/-/g, '/')}`;

export const yen = (n: number) => n.toLocaleString('ja-JP');

export const hours = (min: number) => (Math.round((min / 60) * 100) / 100).toFixed(2);
