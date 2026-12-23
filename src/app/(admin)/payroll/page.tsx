'use client';
import { PayrollApp } from '@/components/payroll/PayrollApp';

export default function PayrollPage() {
  return (
    <div className="p-6 max-w-6xl mx-auto print-area">
      <div className="mb-6 no-print">
        <h1 className="font-mincho text-3xl font-extrabold">給与計算</h1>
        <p className="text-xs text-muted font-mono mt-1 tracking-wider">PAYROLL · 勤怠打刻から給与計算まで</p>
      </div>
      <PayrollApp />
    </div>
  );
}
