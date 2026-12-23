import type { SlipLine } from '@/lib/payroll/types';
import { hours, monthLabel, periodLabel, yen, type SlipRow } from '@/lib/payroll/data';

/** 印刷専用の給与明細。1人1ページ */
export function PaySlips({
  rows, month, companyName, draft,
}: { rows: SlipRow[]; month: string; companyName: string; draft: boolean }) {
  return (
    <div className="print-only print-area">
      {rows.map((r) => {
        const m = r.result.minutes;
        const time: [string, string][] = [
          ['出勤日数', `${m.days}日`],
          ['総労働時間', hours(m.total)],
          ['時間外', hours(m.overtime + m.overtime60)],
          ['法定休日', hours(m.holiday)],
          ['深夜', hours(m.night)],
        ];
        return (
          <section key={r.staff_id} className="payslip-page text-ink">
            <div className="flex justify-between items-end border-b-2 border-ink pb-2 mb-4">
              <div>
                <h1 className="font-mincho text-2xl font-extrabold">
                  給与明細書{draft && '(未確定)'}
                </h1>
                <div className="mt-1">{monthLabel(month)}分({periodLabel(month)})</div>
              </div>
              <div className="text-right">
                <div>{companyName}</div>
                <div>支給日 {r.result.pay_date.replace(/-/g, '/')}</div>
              </div>
            </div>
            <div className="flex justify-between items-end mb-4">
              <div>
                <div>{r.store_name}</div>
                <div className="font-mincho text-xl font-bold">{r.staff_name} 様</div>
              </div>
              <div className="border-2 border-ink px-4 py-2 text-right">
                <div>差引支給額</div>
                <div className="font-mono text-2xl font-bold">{yen(r.result.net)}円</div>
              </div>
            </div>
            <table className="w-full border-2 border-ink mb-4 text-center">
              <tbody>
                <tr className="border-b border-ink">
                  {time.map(([k]) => <th key={k} className="p-1.5 font-bold">{k}</th>)}
                </tr>
                <tr>{time.map(([k, v]) => <td key={k} className="p-1.5 font-mono">{v}</td>)}</tr>
              </tbody>
            </table>
            <div className="grid grid-cols-2 gap-4 items-start">
              <Lines title="支給" lines={r.result.earnings} totalLabel="総支給額" total={r.result.gross} />
              <Lines title="控除" lines={r.result.deductions} totalLabel="控除合計" total={r.result.deduction_total} />
            </div>
            <div className="mt-3">
              課税対象額 {yen(r.result.taxable)}円 / 社会保険料等控除後 {yen(r.result.income_tax_base)}円
            </div>
            {r.result.memo && <div className="mt-3 border border-ink p-2 whitespace-pre-wrap">{r.result.memo}</div>}
          </section>
        );
      })}
    </div>
  );
}

export function Lines({
  title, lines, totalLabel, total,
}: { title: string; lines: SlipLine[]; totalLabel: string; total: number }) {
  return (
    <table className="w-full border-2 border-ink bg-paper">
      <thead>
        <tr className="border-b-2 border-ink"><th colSpan={2} className="p-1.5 text-left">{title}</th></tr>
      </thead>
      <tbody>
        {lines.map((l, i) => (
          <tr key={i} className="border-b border-ink/30">
            <td className="p-1.5">
              {l.name}
              {l.detail && <span className="block text-[11px] text-muted">{l.detail}</span>}
            </td>
            <td className="p-1.5 text-right font-mono whitespace-nowrap">{yen(l.amount)}</td>
          </tr>
        ))}
        <tr className="border-t-2 border-ink font-bold">
          <td className="p-1.5">{totalLabel}</td>
          <td className="p-1.5 text-right font-mono">{yen(total)}</td>
        </tr>
      </tbody>
    </table>
  );
}
