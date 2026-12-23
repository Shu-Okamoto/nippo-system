import type { SlipRow } from './data';
import { hours } from './data';

const esc = (v: string | number) => {
  const s = String(v);
  // 氏名や摘要が = や @ で始まると Excel が数式として実行してしまう
  const safe = typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** 支給・控除の項目は人によって違うので、出てきた項目をすべて列にする */
export function buildCsv(rows: SlipRow[]): string {
  const names = (key: 'earnings' | 'deductions') => {
    const set = new Set<string>();
    for (const r of rows) for (const l of r.result[key]) set.add(l.name);
    return Array.from(set);
  };
  const earn = names('earnings');
  const ded = names('deductions');
  const sum = (lines: { name: string; amount: number }[], name: string) =>
    lines.filter((l) => l.name === name).reduce((s, l) => s + l.amount, 0);

  const head = [
    'スタッフID', '氏名', '店舗', '出勤日数', '総労働時間', '時間外', '時間外(60h超)', '法定休日', '深夜',
    ...earn, '総支給額', '課税対象額', ...ded, '控除合計', '差引支給額',
  ];
  const body = rows.map((r) => {
    const m = r.result.minutes;
    return [
      r.staff_id, r.staff_name, r.store_name, m.days,
      ...[m.total, m.overtime, m.overtime60, m.holiday, m.night].map((x) => Number(hours(x))),
      ...earn.map((n) => sum(r.result.earnings, n)), r.result.gross, r.result.taxable,
      ...ded.map((n) => sum(r.result.deductions, n)), r.result.deduction_total, r.result.net,
    ];
  });
  return '\uFEFF' + [head, ...body].map((l) => l.map(esc).join(',')).join('\r\n');
}
