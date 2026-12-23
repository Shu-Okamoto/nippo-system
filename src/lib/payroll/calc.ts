import type {
  AttendanceDay,
  PayrollRate,
  PayrollSettings,
  PayTerms,
  RateKind,
  ResidentTax,
  SlipInput,
  SlipLine,
  SlipMinutes,
  SlipResult,
} from './types';
import { withholdingTax } from './withholding';

// 給与計算の本体。DBにも画面にも依存しない純粋な関数だけを置く。
// 変更したら npm test を必ず通すこと。

const DAILY_LIMIT = 8 * 60;
const OVERTIME_60H = 60 * 60;
const NIGHT_RANGES: [number, number][] = [
  [0, 5 * 60],
  [22 * 60, 24 * 60],
];

export const DEFAULT_INPUT: SlipInput = { adjustments: [], social_months: 1, memo: '' };

// ------------------------------------------------------------
// 日付。タイムゾーンの影響を受けないよう UTC で計算する
// ------------------------------------------------------------
const pad = (n: number) => String(n).padStart(2, '0');

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function dayOfWeek(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** month は YYYY-MM-01 */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const i = y * 12 + (m - 1) + n;
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}-01`;
}

export function monthEnd(month: string): string {
  return addDays(addMonths(month, 1), -1);
}

/** その日を含む週(日曜始まり)の日曜 */
export function weekStart(date: string): string {
  return addDays(date, -dayOfWeek(date));
}

/** 支給日。31を指定すると末日になる */
export function defaultPayDate(month: string, s: PayrollSettings): string {
  const m = addMonths(month, s.pay_month_offset);
  const last = Number(monthEnd(m).slice(8));
  return `${m.slice(0, 7)}-${pad(Math.min(s.pay_day, last))}`;
}

const monthOf = (date: string) => `${date.slice(0, 7)}-01`;

// ------------------------------------------------------------
// 端数処理
// ------------------------------------------------------------
/** 支給額。1円未満は切り上げる(働いた分を切り捨てない) */
function ceilDiv(num: number, den: number): number {
  return Math.ceil(num / den);
}

/** 保険料の本人負担。50銭以下は切り捨て、50銭を超えたら切り上げ */
export function roundPremium(num: number, den: number): number {
  return num <= 0 ? 0 : Math.ceil((2 * num - den) / (2 * den));
}

// 料率(%)を整数にする。10.15% → 10150 (= 10万分率)
const rateInt = (percent: number) => Math.round(percent * 1000);

// ------------------------------------------------------------
// 適用する条件・料率を選ぶ
// ------------------------------------------------------------
export function termsFor(all: PayTerms[], staffId: number, month: string): PayTerms | null {
  let hit: PayTerms | null = null;
  for (const t of all) {
    if (t.staff_id !== staffId || t.effective_month > month) continue;
    if (!hit || t.effective_month > hit.effective_month) hit = t;
  }
  return hit;
}

export function rateFor(rates: PayrollRate[], kind: RateKind, date: string): number | null {
  const hit = rates.find(
    (r) => r.kind === kind && r.valid_from <= date && (r.valid_to === null || date <= r.valid_to)
  );
  return hit ? Number(hit.rate) : null;
}

export function residentTaxFor(all: ResidentTax[], staffId: number, payDate: string): number | null {
  const y = Number(payDate.slice(0, 4));
  const m = Number(payDate.slice(5, 7));
  const fy = m >= 6 ? y : y - 1;
  const hit = all.find((r) => r.staff_id === staffId && r.fiscal_year === fy);
  if (!hit) return null;
  return m === 6 ? hit.june_amount : hit.monthly_amount;
}

// ------------------------------------------------------------
// 労働時間の区分け
// ------------------------------------------------------------
const overlap = (a: number, b: number, c: number, d: number) =>
  Math.max(0, Math.min(b, d) - Math.max(a, c));

const hm = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

function nightMinutes(d: AttendanceDay): number {
  if (d.start_min === null || d.end_min === null || !d.work_min) return 0;
  let n = 0;
  for (const [a, b] of NIGHT_RANGES) {
    n += overlap(d.start_min, d.end_min, a, b);
    for (const br of d.breaks) {
      if (br.end) n -= overlap(hm(br.begin), hm(br.end), a, b);
    }
  }
  return Math.max(0, Math.min(n, d.work_min));
}

/**
 * 対象月の労働時間を区分けする。
 *
 * ・1日8時間を超えた分は時間外
 * ・週(日曜始まり)の上限を超えた分も時間外。日の時間外と重複して数えない
 * ・週7日すべて出勤した週は、最後の土曜を法定休日労働とする
 *
 * 週は月をまたぐので、days には月初を含む週の日曜からの分を渡す。
 */
export function classifyMinutes(
  days: AttendanceDay[],
  month: string,
  weeklyLimit: number
): SlipMinutes {
  const end = monthEnd(month);
  const byDate = new Map(days.map((d) => [d.date, d]));
  const r: SlipMinutes = {
    days: 0, total: 0, normal: 0, overtime: 0, overtime60: 0, holiday: 0, night: 0,
  };

  for (let sunday = weekStart(month); sunday <= end; sunday = addDays(sunday, 7)) {
    const week = Array.from({ length: 7 }, (_, i) => byDate.get(addDays(sunday, i)));
    const workedAll = week.every((d) => (d?.work_min ?? 0) > 0);
    let cumulative = 0;

    week.forEach((d, i) => {
      const work = d?.work_min ?? 0;
      if (!d || work <= 0) return;
      const inMonth = d.date >= month && d.date <= end;
      const isHoliday = workedAll && i === 6;

      let overtime = 0;
      if (!isHoliday) {
        const daily = Math.max(0, work - DAILY_LIMIT);
        const within = work - daily;
        const before = Math.max(0, cumulative - weeklyLimit);
        cumulative += within;
        overtime = daily + (Math.max(0, cumulative - weeklyLimit) - before);
      }

      // 前月分の日は週の累計に使うだけ
      if (!inMonth) return;
      r.days += 1;
      r.total += work;
      r.night += nightMinutes(d);
      if (isHoliday) r.holiday += work;
      else {
        r.overtime += overtime;
        r.normal += work - overtime;
      }
    });
  }

  if (r.overtime > OVERTIME_60H) {
    r.overtime60 = r.overtime - OVERTIME_60H;
    r.overtime = OVERTIME_60H;
  }
  return r;
}

// ------------------------------------------------------------
// 明細1人分
// ------------------------------------------------------------
export type SlipArgs = {
  staffId: number;
  month: string;
  payDate: string;
  terms: PayTerms[];
  residentTaxes: ResidentTax[];
  rates: PayrollRate[];
  settings: PayrollSettings;
  // 月初を含む週の日曜から月末まで
  days: AttendanceDay[];
  // 日報の実績には居るのに打刻が1つも無い日
  missingDays?: string[];
  input?: SlipInput;
};

const hoursText = (min: number) => `${Math.round((min / 60) * 100) / 100}時間`;
const dayText = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8))}`;

export function calcSlip(a: SlipArgs): SlipResult {
  const input = a.input ?? DEFAULT_INPUT;
  const errors: string[] = [];
  const warnings: string[] = [];
  const earnings: SlipLine[] = [];
  const deductions: SlipLine[] = [];
  const end = monthEnd(a.month);
  const payMonth = monthOf(a.payDate);
  const insuranceMonth = addMonths(payMonth, -a.settings.social_month_offset);

  const days = a.days.filter((d) => d.staff_id === a.staffId);
  const minutes = classifyMinutes(days, a.month, a.settings.weekly_limit_minutes);

  const t = termsFor(a.terms, a.staffId, a.month);
  if (!t) errors.push('給与条件が未登録です');

  const add = (name: string, amount: number, detail?: string) => {
    if (amount !== 0) earnings.push({ name, amount, detail });
    return amount;
  };

  // taxable = 所得税の対象 / wages = 雇用保険の対象(非課税の通勤手当も含む)
  let taxable = 0;
  let wages = 0;
  let gross = 0;

  if (t) {
    // ---- 勤怠の確認。固定額は勤怠を金額に使わない ----
    if (t.pay_type !== 'fixed') {
      for (const d of days) {
        if (d.date > end) continue;
        // 前月末の日も、週の時間外の判定に使うので確認の対象にする
        const label = dayText(d.date);
        if (d.start_min === null) errors.push(`${label} 出勤の打刻がありません`);
        else if (d.end_min === null) errors.push(`${label} 退勤の打刻がありません`);
        else if (d.work_min === null) errors.push(`${label} 出勤と退勤の時刻が逆転しているか、15分未満です`);
        if (d.breaks.some((b) => !b.end)) errors.push(`${label} 休憩戻りの打刻がありません`);
        if (d.date >= a.month && (d.work_min ?? 0) > 360 && d.break_min === 0) {
          warnings.push(`${label} 6時間を超えて休憩なし`);
        }
        if (d.date >= a.month && d.multiple) {
          warnings.push(`${label} 出退勤の打刻が複数回あります(中抜けの時間も勤務に含まれています)`);
        }
      }
      for (const d of a.missingDays ?? []) {
        warnings.push(`${dayText(d)} 日報に勤務の記録がありますが打刻がありません`);
      }
    }

    // ---- 基本給 ----
    const allowanceInBase = t.allowances
      .filter((x) => x.in_overtime_base)
      .reduce((s, x) => s + x.amount, 0);

    if (t.pay_type === 'hourly') {
      taxable += add(
        '基本給',
        ceilDiv(minutes.normal * t.base_amount, 60),
        `${hoursText(minutes.normal)} × ${t.base_amount.toLocaleString('ja-JP')}円`
      );
    } else {
      taxable += add(t.pay_type === 'monthly' ? '基本給' : '役員報酬・固定給', t.base_amount);
    }

    for (const x of t.allowances) taxable += add(x.name, x.amount);

    // ---- 割増 ----
    if (t.pay_type !== 'fixed') {
      const mm = t.monthly_minutes ?? 0;
      const needsMonthlyMinutes = t.pay_type === 'monthly' || allowanceInBase > 0;
      const payable = {
        overtime: t.overtime_eligible ? minutes.overtime : 0,
        overtime60: t.overtime_eligible ? minutes.overtime60 : 0,
        holiday: t.overtime_eligible ? minutes.holiday : 0,
        night: minutes.night,
      };
      const any = payable.overtime + payable.overtime60 + payable.holiday + payable.night > 0;

      if (any && needsMonthlyMinutes && mm <= 0) {
        errors.push('月平均の所定労働時間が未設定のため、割増賃金を計算できません');
      } else {
        // 1分あたりの単価を 分子/分母 の整数で持つ
        let num = t.base_amount;
        let den = 60;
        if (t.pay_type === 'monthly') {
          num = t.base_amount + allowanceInBase;
          den = Math.max(mm, 1);
        } else if (needsMonthlyMinutes) {
          num = t.base_amount * mm + allowanceInBase * 60;
          den = 60 * Math.max(mm, 1);
        }
        const premium = (min: number, pct: number) => ceilDiv(min * num * pct, den * 100);
        const detail = (min: number, pct: number) => `${hoursText(min)} × ${pct}%`;

        taxable += add('時間外手当', premium(payable.overtime, 125), detail(payable.overtime, 125));
        taxable += add(
          '時間外手当(月60時間超)',
          premium(payable.overtime60, 150),
          detail(payable.overtime60, 150)
        );
        taxable += add('休日手当', premium(payable.holiday, 135), detail(payable.holiday, 135));
        taxable += add('深夜手当', premium(payable.night, 25), detail(payable.night, 25));
      }

      // 時給で割増対象外のときも、働いた時間分の賃金は落とさない
      if (t.pay_type === 'hourly' && !t.overtime_eligible) {
        const rest = minutes.overtime + minutes.overtime60 + minutes.holiday;
        taxable += add('基本給(割増対象外)', ceilDiv(rest * t.base_amount, 60), hoursText(rest));
      }
    }
    wages = taxable;
    gross = taxable;

    // ---- 通勤手当 ----
    const commute =
      t.commute_type === 'monthly'
        ? t.commute_amount
        : t.commute_type === 'daily'
          ? t.commute_amount * minutes.days
          : 0;
    if (commute > 0) {
      const excess = Math.max(0, commute - t.commute_nontax_limit);
      const parts = [
        t.commute_type === 'daily' ? `${minutes.days}日` : '',
        excess > 0 ? `うち課税 ${excess.toLocaleString('ja-JP')}円` : '',
      ].filter(Boolean);
      add('通勤手当', commute, parts.join(' / ') || undefined);
      taxable += excess;
      wages += commute;
      gross += commute;
    }
  }

  // ---- その月だけの増減 ----
  for (const x of input.adjustments) {
    if (x.kind === 'deduction') continue;
    const amount = x.kind === 'absence' ? -x.amount : x.amount;
    add(x.name, amount, x.kind === 'reimburse' ? '非課税' : undefined);
    gross += amount;
    if (x.kind !== 'reimburse') {
      taxable += amount;
      wages += amount;
    }
  }

  // ---- 社会保険料。対象の保険月に有効な条件と料率を使う ----
  const needRate = (kind: RateKind, label: string, date: string): number => {
    const r = rateFor(a.rates, kind, date);
    if (r === null) {
      errors.push(`${label}が未登録です(${date.slice(0, 7).replace('-', '年')}月分)`);
      return 0;
    }
    return rateInt(r);
  };
  const deduct = (name: string, amount: number, detail?: string) => {
    if (amount !== 0) deductions.push({ name, amount, detail });
    return amount;
  };

  const ins = termsFor(a.terms, a.staffId, insuranceMonth);
  const months = input.social_months;
  let socialTotal = 0;

  if (ins && months > 0 && ins.health_standard > 0) {
    const std = ins.health_standard;
    const health = needRate('health', '健康保険料率', insuranceMonth);
    const care = ins.care_insured ? needRate('care', '介護保険料率', insuranceMonth) : 0;
    const child = needRate('child', '子ども・子育て支援金率', insuranceMonth);
    // 端数処理は合算した料率に対して1回だけ行い、内訳は差額で出す
    const upTo = (r: number) => roundPremium(std * r, 200000);
    const h = upTo(health);
    const hc = upTo(health + care);
    const hcc = upTo(health + care + child);
    socialTotal += deduct('健康保険料', h * months);
    socialTotal += deduct('介護保険料', (hc - h) * months);
    socialTotal += deduct('子ども・子育て支援金', (hcc - hc) * months);
  }
  if (ins && months > 0 && ins.pension_standard > 0) {
    const pension = needRate('pension', '厚生年金保険料率', insuranceMonth);
    socialTotal += deduct('厚生年金保険料', roundPremium(ins.pension_standard * pension, 200000) * months);
  }

  // ---- 雇用保険料。賃金の締切日で料率が決まる ----
  if (t?.employment_insured && t.pay_type !== 'fixed' && wages > 0) {
    const r = needRate('employment', '雇用保険料率', end);
    socialTotal += deduct('雇用保険料', roundPremium(wages * r, 100000));
  }

  // ---- 所得税。支給日の年の税額表を使う ----
  const taxTerms = termsFor(a.terms, a.staffId, payMonth) ?? t;
  const incomeTaxBase = Math.max(0, taxable - socialTotal);
  if (taxTerms) {
    const year = Number(a.payDate.slice(0, 4));
    const tax = withholdingTax(year, incomeTaxBase, taxTerms.tax_table, taxTerms.dependents);
    if (tax === null) errors.push(`${year}年分の源泉徴収税額表が未登録です`);
    else {
      deduct(
        '所得税',
        tax,
        taxTerms.tax_table === 'kou' ? `甲欄・扶養${taxTerms.dependents}人` : '乙欄'
      );
    }
  }

  // ---- 住民税 ----
  const resident = residentTaxFor(a.residentTaxes, a.staffId, a.payDate);
  if (resident !== null) deduct('住民税', resident);

  // ---- 毎月の控除。税や保険料の計算には影響しない ----
  for (const x of t?.deductions ?? []) deduct(x.name, x.amount);

  for (const x of input.adjustments) {
    if (x.kind === 'deduction') deduct(x.name, x.amount);
  }

  const deductionTotal = deductions.reduce((s, x) => s + x.amount, 0);
  const net = gross - deductionTotal;
  if (net < 0) errors.push('控除が支給額を上回っています');

  return {
    pay_date: a.payDate,
    insurance_month: insuranceMonth,
    minutes,
    earnings,
    deductions,
    gross,
    taxable,
    social_total: socialTotal,
    income_tax_base: incomeTaxBase,
    deduction_total: deductionTotal,
    net,
    memo: input.memo,
    errors,
    warnings,
  };
}
