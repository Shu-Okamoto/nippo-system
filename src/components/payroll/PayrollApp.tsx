'use client';
import { useCallback, useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { loadMaster, type PayrollMaster } from '@/lib/payroll/data';
import { MonthlyPayroll } from './MonthlyPayroll';
import { RatesSettings } from './RatesSettings';
import { StaffTerms } from './StaffTerms';

type Tab = 'monthly' | 'terms' | 'rates';
const TABS: { key: Tab; label: string }[] = [
  { key: 'monthly', label: '月次計算' },
  { key: 'terms', label: '個人の給与条件' },
  { key: 'rates', label: '料率・設定' },
];

export function PayrollApp() {
  const [tab, setTab] = useState<Tab>('monthly');
  const [master, setMaster] = useState<PayrollMaster | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc('is_payroll_admin');
    if (error) {
      setMessage(error.code === 'PGRST202'
        ? '給与計算の準備がまだです。38_payroll.sql を SQL Editor で実行してください。'
        : `読み込めませんでした: ${error.message}`);
      return;
    }
    if (!data) {
      setMessage('このアカウントは給与担当者に登録されていません。登録方法は MIGRATION.md の Step 35 にあります。');
      return;
    }
    try {
      setMaster(await loadMaster());
      setMessage(null);
    } catch (e) {
      setMessage(`読み込めませんでした: ${(e as Error).message}`);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (message) return <div className="border-2 border-ink bg-paper p-6">{message}</div>;
  if (!master) return <div className="p-8 font-mincho">読み込み中…</div>;

  return (
    <>
      <div className="no-print flex gap-1 mb-6 border-b-2 border-ink" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.key} role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
            className={`px-4 py-2 text-sm font-bold border-2 border-b-0 border-ink ${
              tab === t.key ? 'bg-ink text-paper' : 'bg-paper hover:bg-paper2'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'monthly' && <MonthlyPayroll master={master} />}
      {tab === 'terms' && <StaffTerms master={master} onSaved={load} />}
      {tab === 'rates' && <RatesSettings master={master} onSaved={load} />}
    </>
  );
}
