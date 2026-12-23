import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMonths, calcSlip, classifyMinutes, defaultPayDate, monthEnd, residentTaxFor, roundPremium,
  termsFor, weekStart,
} from './calc';
import { withholdingTax } from './withholding';
import tables from './withholding-tables.json';
import type { AttendanceDay, PayrollRate, PayrollSettings, PayTerms } from './types';

const settings: PayrollSettings = {
  company_name: '', pay_month_offset: 1, pay_day: 25, social_month_offset: 1, weekly_limit_minutes: 2400,
};

// 東京の料率。協会けんぽの保険料額表と突き合わせるため
const rates: PayrollRate[] = [
  { id: 1, kind: 'health', valid_from: '2026-03-01', valid_to: '2027-02-28', rate: 9.85 },
  { id: 2, kind: 'care', valid_from: '2026-03-01', valid_to: '2027-02-28', rate: 1.62 },
  { id: 3, kind: 'child', valid_from: '2026-04-01', valid_to: '2027-03-31', rate: 0.23 },
  { id: 4, kind: 'pension', valid_from: '2017-09-01', valid_to: null, rate: 18.3 },
  { id: 5, kind: 'employment', valid_from: '2026-04-01', valid_to: '2027-03-31', rate: 0.5 },
];

const base: PayTerms = {
  staff_id: 1, effective_month: '2026-01-01', pay_type: 'hourly', base_amount: 1200,
  monthly_minutes: null, overtime_eligible: true, allowances: [], commute_type: 'none',
  commute_amount: 0, commute_nontax_limit: 150000, tax_table: 'kou', dependents: 0,
  health_standard: 0, pension_standard: 0, care_insured: false, employment_insured: false,
};

const day = (date: string, start: number, hours: number, brk = 0): AttendanceDay => ({
  staff_id: 1, date, start_min: start * 60, end_min: (start + hours) * 60 + brk,
  break_min: brk, work_min: hours * 60, breaks: [],
});

const slip = (t: Partial<PayTerms>, days: AttendanceDay[], extra: object = {}) =>
  calcSlip({
    staffId: 1, month: '2027-01-01', payDate: '2027-02-25', terms: [{ ...base, ...t }],
    residentTaxes: [], rates, settings, days, ...extra,
  });

const amountOf = (lines: { name: string; amount: number }[], name: string) =>
  lines.find((l) => l.name === name)?.amount;

// ------------------------------------------------------------
// 源泉徴収税額表
// ------------------------------------------------------------
// 国税庁「電算機計算の特例」の算式。税額表とは別の資料なので、
// 取り込みの誤り(行のずれ・桁落ち)を見つける検算に使える
function byFormula(year: number, a: number, dep: number): number {
  const flat = year === 2027 ? [169444, 57500] : [158333, 54167];
  const basic = year === 2027 ? 51667 : 48334;
  const kyuyo = a <= flat[0] ? flat[1]
    : a < 300000 ? Math.ceil(a * 0.3 + 6667)
    : a < 550000 ? Math.ceil(a * 0.2 + 36667)
    : a <= 708330 ? Math.ceil(a * 0.1 + 91667) : 162500;
  const b = a - kyuyo - 31667 * dep - basic;
  if (b <= 0) return 0;
  const tax = b <= 162500 ? b * 0.05105 : b <= 275000 ? b * 0.1021 - 8296
    : b <= 579166 ? b * 0.2042 - 36374 : b * 0.23483 - 54113;
  return Math.round(tax / 10) * 10;
}

for (const year of [2026, 2027] as const) {
  test(`${year}年の税額表が国税庁の算式と全行で一致する`, () => {
    const rows = tables[String(year) as '2026' | '2027'].rows;
    assert.ok(rows.length > 200);
    rows.forEach((r, i) => {
      const to = i + 1 < rows.length ? rows[i + 1][0] : 740000;
      const mid = (r[0] + to) / 2;
      for (let dep = 0; dep <= 7; dep++) {
        const expected = byFormula(year, mid, dep);
        const diff = Math.abs(r[1 + dep] - expected);
        // 算式で100円以下になる税額は、表では0円とされている
        const zeroed = r[1 + dep] === 0 && expected <= 100;
        assert.ok(diff <= 10 || zeroed, `${year} ${r[0]}円 扶養${dep}人: 表${r[1 + dep]} 差${diff}`);
      }
      if (i > 0) assert.ok(r[9] >= rows[i - 1][9], `乙欄が減っている ${r[0]}`);
    });
  });
}

test('国税庁の計算例', () => {
  assert.equal(withholdingTax(2027, 177000, 'kou', 2), 150);
  assert.equal(withholdingTax(2027, 446000, 'kou', 8), 840);
  assert.equal(withholdingTax(2027, 775200, 'kou', 3), 58787);
  assert.equal(withholdingTax(2026, 775200, 'kou', 3), 59477);
});

test('税額表の境界と乙欄', () => {
  assert.equal(withholdingTax(2027, 110999, 'kou', 0), 0);
  assert.equal(withholdingTax(2027, 111000, 'kou', 0), 140);
  assert.equal(withholdingTax(2027, 112999, 'kou', 0), 140);
  assert.equal(withholdingTax(2027, 113000, 'kou', 0), 250);
  assert.equal(withholdingTax(2027, 740000, 'kou', 0), 71000);
  assert.equal(withholdingTax(2027, 100000, 'otsu', 0), 3063);
  assert.equal(withholdingTax(2027, 111000, 'otsu', 0), 4000);
  assert.equal(withholdingTax(2027, 740000, 'otsu', 0), 259000);
  assert.equal(withholdingTax(2027, 0, 'kou', 0), 0);
});

test('税額表が無い年は前年で代用せずエラーにする', () => {
  assert.equal(withholdingTax(2028, 200000, 'kou', 0), null);
  const r = calcSlip({
    staffId: 1, month: '2027-12-01', payDate: '2028-01-25', terms: [base], residentTaxes: [],
    rates, settings, days: [day('2027-12-01', 9, 8, 60)],
  });
  assert.ok(r.errors.some((e) => e.includes('2028年分の源泉徴収税額表')));
});

// ------------------------------------------------------------
// 日付
// ------------------------------------------------------------
test('日付の計算', () => {
  assert.equal(addMonths('2026-12-01', 1), '2027-01-01');
  assert.equal(addMonths('2027-01-01', -1), '2026-12-01');
  assert.equal(monthEnd('2028-02-01'), '2028-02-29');
  assert.equal(weekStart('2027-01-01'), '2026-12-27');
  assert.equal(defaultPayDate('2027-01-01', { ...settings, pay_day: 31 }), '2027-02-28');
});

// ------------------------------------------------------------
// 労働時間
// ------------------------------------------------------------
test('1日8時間を超えた分だけ時間外になる', () => {
  const m = classifyMinutes([day('2027-01-04', 9, 10, 60)], '2027-01-01', 2400);
  assert.equal(m.normal, 480);
  assert.equal(m.overtime, 120);
});

test('週40時間を超えた分は時間外。日の時間外と二重に数えない', () => {
  // 1/4(月)〜1/9(土) 毎日9時間 → 日の時間外6h + 土曜の8hが週超過
  const days = [4, 5, 6, 7, 8, 9].map((d) => day(`2027-01-0${d}`, 9, 9, 60));
  const m = classifyMinutes(days, '2027-01-01', 2400);
  assert.equal(m.overtime, (6 + 8) * 60);
  assert.equal(m.normal, 40 * 60);
  // 週44時間の特例なら土曜の4hだけが週超過
  assert.equal(classifyMinutes(days, '2027-01-01', 2640).overtime, (6 + 4) * 60);
});

test('月をまたぐ週は前月分も累計に入れるが、前月分の時間は数えない', () => {
  const days = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']
    .map((d) => day(d, 9, 8, 60));
  const m = classifyMinutes(days, '2027-01-01', 2400);
  assert.equal(m.days, 2);
  assert.equal(m.normal, 480);
  assert.equal(m.overtime, 480);
});

test('週7日すべて出勤すると土曜が法定休日労働になる', () => {
  const days = ['03', '04', '05', '06', '07', '08', '09'].map((d) => day(`2027-01-${d}`, 9, 5));
  const m = classifyMinutes(days, '2027-01-01', 2400);
  assert.equal(m.holiday, 300);
  assert.equal(m.overtime, 0);
  assert.equal(m.normal, 1800);
});

test('深夜は22時以降と5時まで。深夜中の休憩は除く', () => {
  const d: AttendanceDay = {
    staff_id: 1, date: '2027-01-04', start_min: 18 * 60, end_min: 23 * 60 + 45, break_min: 30,
    work_min: 315, breaks: [{ begin: '22:00', end: '22:30' }],
  };
  assert.equal(classifyMinutes([d], '2027-01-01', 2400).night, 75);
});

test('月60時間を超えた時間外は分けて数える', () => {
  const days = Array.from({ length: 31 }, (_, i) => i + 1)
    .filter((d) => ![0, 6].includes(new Date(Date.UTC(2027, 0, d)).getUTCDay()))
    .map((d) => day(`2027-01-${String(d).padStart(2, '0')}`, 8, 12, 60));
  const m = classifyMinutes(days, '2027-01-01', 2400);
  assert.equal(m.overtime, 3600);
  assert.equal(m.overtime60, days.length * 240 - 3600);
  assert.equal(m.total, m.normal + m.overtime + m.overtime60 + m.holiday);
});

// ------------------------------------------------------------
// 支給
// ------------------------------------------------------------
test('時給: 基本給と時間外', () => {
  const r = slip({}, [day('2027-01-04', 9, 10, 60), day('2027-01-05', 9, 4)]);
  assert.equal(amountOf(r.earnings, '基本給'), 12 * 1200);
  assert.equal(amountOf(r.earnings, '時間外手当'), 2 * 1500);
  assert.equal(r.gross, 17400);
  assert.equal(r.net, 17400);
  assert.deepEqual(r.errors, []);
});

test('月給: 残業単価は月給と手当を月平均所定労働時間で割る', () => {
  const r = slip(
    {
      pay_type: 'monthly', base_amount: 240000, monthly_minutes: 160 * 60,
      allowances: [
        { name: '役職手当', amount: 16000, in_overtime_base: true },
        { name: '家族手当', amount: 10000, in_overtime_base: false },
      ],
    },
    [day('2027-01-04', 9, 10, 60)]
  );
  // (240000+16000)/160 = 1600円/時 × 1.25 × 2h
  assert.equal(amountOf(r.earnings, '時間外手当'), 4000);
  assert.equal(r.gross, 270000);
});

test('月給で所定労働時間が未設定なら、残業があるときは確定させない', () => {
  const r = slip({ pay_type: 'monthly', base_amount: 240000 }, [day('2027-01-04', 9, 10, 60)]);
  assert.ok(r.errors.some((e) => e.includes('所定労働時間')));
  assert.deepEqual(
    slip({ pay_type: 'monthly', base_amount: 240000 }, [day('2027-01-04', 9, 8, 60)]).errors, []
  );
});

test('管理監督者は時間外が付かず深夜だけ付く', () => {
  const d: AttendanceDay = {
    staff_id: 1, date: '2027-01-04', start_min: 540, end_min: 1380, break_min: 60,
    work_min: 780, breaks: [{ begin: '12:00', end: '13:00' }],
  };
  const r = slip(
    { pay_type: 'monthly', base_amount: 320000, monthly_minutes: 9600, overtime_eligible: false }, [d]
  );
  assert.equal(amountOf(r.earnings, '時間外手当'), undefined);
  assert.equal(amountOf(r.earnings, '深夜手当'), 500);
});

test('役員・固定額は勤怠に左右されず、雇用保険も引かない', () => {
  const open = { ...day('2027-01-04', 9, 10), end_min: null, work_min: null };
  const r = slip({ pay_type: 'fixed', base_amount: 500000, employment_insured: true }, [open]);
  assert.equal(r.gross, 500000);
  assert.equal(amountOf(r.deductions, '雇用保険料'), undefined);
  assert.deepEqual(r.errors, []);
});

test('通勤手当は限度額を超えた分だけ課税し、雇用保険には全額入れる', () => {
  const r = slip(
    {
      commute_type: 'daily', commute_amount: 500, commute_nontax_limit: 700,
      employment_insured: true,
    },
    [day('2027-01-04', 9, 8, 60), day('2027-01-05', 9, 8, 60)]
  );
  assert.equal(amountOf(r.earnings, '通勤手当'), 1000);
  assert.equal(r.taxable, 19200 + 300);
  assert.equal(amountOf(r.deductions, '雇用保険料'), roundPremium(20200 * 500, 100000));
});

test('打刻もれがあると確定できない', () => {
  const noOut = { ...day('2027-01-04', 9, 8), end_min: null, work_min: null };
  const openBreak = { ...day('2027-01-05', 9, 8), breaks: [{ begin: '12:00', end: null }] };
  const r = slip({}, [noOut, openBreak], { missingDays: ['2027-01-06'] });
  assert.ok(r.errors.some((e) => e.startsWith('1/4 退勤')));
  assert.ok(r.errors.some((e) => e.startsWith('1/5 休憩戻り')));
  assert.ok(r.warnings.some((w) => w.startsWith('1/6 日報')));
  assert.ok(r.warnings.some((w) => w.startsWith('1/5 6時間')));
});

// ------------------------------------------------------------
// 控除
// ------------------------------------------------------------
test('保険料の端数: 50銭以下は切り捨て、超えたら切り上げ', () => {
  assert.equal(roundPremium(1005, 10), 100);
  assert.equal(roundPremium(1006, 10), 101);
  assert.equal(roundPremium(1000, 10), 100);
  assert.equal(roundPremium(0, 10), 0);
});

test('社会保険料が協会けんぽの保険料額表(東京・令和8年度)と一致する', () => {
  // 標準報酬126,000円。全額は 健保12,411.00 介護2,041.2 支援金289.8 厚年23,058.00
  const r = slip(
    {
      pay_type: 'monthly', base_amount: 126000, health_standard: 126000,
      pension_standard: 126000, care_insured: true,
    }, []
  );
  // 健保6205.5→6205 / +介護7226.1→7226 / +支援金7371 / 厚年11529
  assert.equal(amountOf(r.deductions, '健康保険料'), 6205);
  assert.equal(amountOf(r.deductions, '介護保険料'), 1021);
  assert.equal(amountOf(r.deductions, '子ども・子育て支援金'), 145);
  assert.equal(amountOf(r.deductions, '厚生年金保険料'), 11529);
  assert.equal(r.social_total, 18900);
});

test('保険料率の期限が切れていたら古い率を使わずエラーにする', () => {
  const t = { ...base, pay_type: 'monthly' as const, base_amount: 200000, health_standard: 200000 };
  const r = calcSlip({
    staffId: 1, month: '2027-03-01', payDate: '2027-04-25', terms: [t], residentTaxes: [],
    rates, settings, days: [],
  });
  assert.ok(r.errors.some((e) => e.includes('健康保険料率が未登録')));
});

test('入社・退職月は社会保険料の月数を変えられる', () => {
  const t = { pay_type: 'monthly' as const, base_amount: 200000, pension_standard: 200000 };
  const at = (n: number) =>
    slip(t, [], { input: { adjustments: [], social_months: n, memo: '' } }).social_total;
  assert.equal(at(0), 0);
  assert.equal(at(1), 18300);
  assert.equal(at(2), 36600);
});

test('住民税は6月だけ別額で、6月始まりの年度で引く', () => {
  const list = [{ staff_id: 1, fiscal_year: 2026, june_amount: 5900, monthly_amount: 5000 }];
  assert.equal(residentTaxFor(list, 1, '2026-06-25'), 5900);
  assert.equal(residentTaxFor(list, 1, '2026-07-25'), 5000);
  assert.equal(residentTaxFor(list, 1, '2027-05-25'), 5000);
  assert.equal(residentTaxFor(list, 1, '2027-06-25'), null);
});

test('昇給しても過去の月は昔の条件のまま', () => {
  const list = [base, { ...base, effective_month: '2027-02-01', base_amount: 1300 }];
  assert.equal(termsFor(list, 1, '2027-01-01')?.base_amount, 1200);
  assert.equal(termsFor(list, 1, '2027-02-01')?.base_amount, 1300);
  assert.equal(termsFor(list, 1, '2025-12-01'), null);
});

test('調整: 欠勤控除は課税額を減らし、立替精算は課税しない', () => {
  const r = slip({ pay_type: 'monthly', base_amount: 200000 }, [], {
    input: {
      social_months: 1, memo: '',
      adjustments: [
        { kind: 'absence', name: '欠勤控除', amount: 10000 },
        { kind: 'reimburse', name: '立替精算', amount: 3000 },
        { kind: 'deduction', name: '社員購入', amount: 2000 },
      ],
    },
  });
  assert.equal(r.taxable, 190000);
  assert.equal(r.gross, 193000);
  const tax = withholdingTax(2027, 190000, 'kou', 0)!;
  assert.equal(r.net, 193000 - tax - 2000);
});

test('毎月の控除は手取りだけを減らし、税や保険料を変えない', () => {
  const t = {
    pay_type: 'monthly' as const, base_amount: 250000, health_standard: 260000,
    pension_standard: 260000, employment_insured: true,
  };
  const before = slip(t, []);
  const after = slip({ ...t, deductions: [{ name: '所得補償保険', amount: 1980 }] }, []);
  assert.equal(amountOf(after.deductions, '所得補償保険'), 1980);
  assert.equal(after.net, before.net - 1980);
  assert.equal(after.gross, before.gross);
  assert.equal(after.social_total, before.social_total);
  assert.equal(amountOf(after.deductions, '所得税'), amountOf(before.deductions, '所得税'));
});

test('支給と控除の合計が手取りと合う', () => {
  const r = slip(
    {
      pay_type: 'monthly', base_amount: 300000, monthly_minutes: 9600, health_standard: 300000,
      pension_standard: 300000, care_insured: true, employment_insured: true, dependents: 1,
      commute_type: 'monthly', commute_amount: 12000,
    },
    [day('2027-01-04', 9, 10, 60)]
  );
  const sum = (l: { amount: number }[]) => l.reduce((s, x) => s + x.amount, 0);
  assert.equal(sum(r.earnings), r.gross);
  assert.equal(sum(r.deductions), r.deduction_total);
  assert.equal(r.net, r.gross - r.deduction_total);
  assert.equal(r.income_tax_base, r.taxable - r.social_total);
  assert.equal(amountOf(r.deductions, '所得税'), withholdingTax(2027, r.income_tax_base, 'kou', 1));
});
