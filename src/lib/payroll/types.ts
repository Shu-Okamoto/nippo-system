// 給与計算で使う型。金額はすべて円の整数、時間はすべて分の整数で持つ。

export type PayType = 'hourly' | 'monthly' | 'fixed';
export type CommuteType = 'none' | 'monthly' | 'daily';

// 毎月決まって付く手当(役職手当など)
export type Allowance = {
  name: string;
  amount: number;
  // 割増賃金の単価に含めるか。家族手当・住宅手当など法令で除外できるもの以外は含める
  in_overtime_base: boolean;
};

// 毎月決まって引くもの(所得補償保険など)。税・保険料を計算したあとに引く
export type MonthlyDeduction = { name: string; amount: number };

// 人ごとの給与条件。適用開始月ごとに履歴を持つ
export type PayTerms = {
  staff_id: number;
  effective_month: string; // YYYY-MM-01
  pay_type: PayType;
  // hourly=時給 / monthly=月給 / fixed=固定額
  base_amount: number;
  // 月平均の所定労働時間(分)。月給の残業単価を出すのに使う
  monthly_minutes: number | null;
  // 管理監督者は false。時間外・休日の割増が付かない(深夜は付く)
  overtime_eligible: boolean;
  allowances: Allowance[];
  // 39_payroll_deductions.sql が未実行だと列が無く undefined になる
  deductions?: MonthlyDeduction[];
  commute_type: CommuteType;
  commute_amount: number;
  // 通勤手当の1か月の非課税限度額。超えた分は課税される
  commute_nontax_limit: number;
  // 甲欄=扶養控除等申告書あり / 乙欄=なし
  tax_table: 'kou' | 'otsu';
  dependents: number;
  // 標準報酬月額。0なら未加入
  health_standard: number;
  pension_standard: number;
  // 40〜64歳
  care_insured: boolean;
  employment_insured: boolean;
};

export type ResidentTax = {
  staff_id: number;
  // 6月〜翌5月を1年度とする
  fiscal_year: number;
  june_amount: number;
  monthly_amount: number;
};

export type RateKind = 'health' | 'care' | 'child' | 'pension' | 'employment';

// 料率(%)。employment は労働者負担分、それ以外は労使合計
export type PayrollRate = {
  id: number;
  kind: RateKind;
  valid_from: string;
  valid_to: string | null;
  rate: number;
};

export type PayrollSettings = {
  company_name: string;
  pay_month_offset: number;
  pay_day: number;
  social_month_offset: number;
  weekly_limit_minutes: number;
};

// 1日分の勤怠。時刻は15分丸め後の、0時からの分
export type AttendanceDay = {
  staff_id: number;
  date: string;
  start_min: number | null;
  end_min: number | null;
  break_min: number;
  work_min: number | null;
  // 出勤か退勤の打刻が2回以上ある
  multiple?: boolean;
  breaks: { begin: string; end: string | null }[];
};

export type AdjustmentKind = 'earning' | 'absence' | 'reimburse' | 'deduction';

// その月だけの増減
export type Adjustment = { kind: AdjustmentKind; name: string; amount: number };

export type SlipInput = {
  adjustments: Adjustment[];
  // 社会保険料を何か月分引くか。入社・退職の月に 0 や 2 にする
  social_months: number;
  memo: string;
};

export type SlipLine = { name: string; amount: number; detail?: string };

export type SlipMinutes = {
  days: number;
  total: number;
  normal: number;
  overtime: number;
  overtime60: number;
  holiday: number;
  night: number;
};

export type SlipResult = {
  pay_date: string;
  insurance_month: string;
  minutes: SlipMinutes;
  earnings: SlipLine[];
  deductions: SlipLine[];
  gross: number;
  taxable: number;
  social_total: number;
  income_tax_base: number;
  deduction_total: number;
  net: number;
  memo: string;
  // 残っていると確定できないもの
  errors: string[];
  // 確定はできるが確認してほしいもの
  warnings: string[];
};
