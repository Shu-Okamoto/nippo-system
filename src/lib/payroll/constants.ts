// 健康保険の標準報酬月額(1〜50等級)
// 出典: 協会けんぽ 令和8年度保険料額表
export const HEALTH_GRADES = [
  58000, 68000, 78000, 88000, 98000, 104000, 110000, 118000, 126000, 134000, 142000, 150000,
  160000, 170000, 180000, 190000, 200000, 220000, 240000, 260000, 280000, 300000, 320000, 340000,
  360000, 380000, 410000, 440000, 470000, 500000, 530000, 560000, 590000, 620000, 650000, 680000,
  710000, 750000, 790000, 830000, 880000, 930000, 980000, 1030000, 1090000, 1150000, 1210000,
  1270000, 1330000, 1390000,
];

// 厚生年金の標準報酬月額には下限と上限がある
export const PENSION_MIN = 88000;
export const PENSION_MAX = 650000;
export const PENSION_GRADES = HEALTH_GRADES.filter((g) => g >= PENSION_MIN && g <= PENSION_MAX);

export function pensionGradeFor(health: number): number {
  return health === 0 ? 0 : Math.min(PENSION_MAX, Math.max(PENSION_MIN, health));
}

// 協会けんぽの健康保険料率(%、労使合計)。令和8年3月分〜令和9年2月分。
// 出典: https://www.kyoukaikenpo.or.jp/about/business/insurance_rate/rate_prefectures/r08/index.html
export const HEALTH_RATE_FROM = '2026-03-01';
export const HEALTH_RATE_TO = '2027-02-28';
export const HEALTH_RATES: Record<string, number> = {
  北海道: 10.28, 青森: 9.85, 岩手: 9.51, 宮城: 10.1, 秋田: 10.01, 山形: 9.75, 福島: 9.5,
  茨城: 9.52, 栃木: 9.82, 群馬: 9.68, 埼玉: 9.67, 千葉: 9.73, 東京: 9.85, 神奈川: 9.92,
  新潟: 9.21, 富山: 9.59, 石川: 9.7, 福井: 9.71, 山梨: 9.55, 長野: 9.63, 岐阜: 9.8,
  静岡: 9.61, 愛知: 9.93, 三重: 9.77, 滋賀: 9.88, 京都: 9.89, 大阪: 10.13, 兵庫: 10.12,
  奈良: 9.91, 和歌山: 10.06, 鳥取: 9.86, 島根: 9.94, 岡山: 10.05, 広島: 9.78, 山口: 10.15,
  徳島: 10.24, 香川: 10.02, 愛媛: 9.98, 高知: 10.05, 福岡: 10.11, 佐賀: 10.55, 長崎: 10.06,
  熊本: 10.08, 大分: 10.08, 宮崎: 9.77, 鹿児島: 10.13, 沖縄: 9.44,
};

// 通勤手当の1か月の非課税限度額。
// 出典: 国税庁 タックスアンサー No.2582 / No.2585(令和8年4月1日現在)
export const COMMUTE_LIMITS: { label: string; limit: number }[] = [
  { label: '電車・バス', limit: 150000 },
  { label: '車・自転車 片道2km未満', limit: 0 },
  { label: '車・自転車 2〜10km', limit: 4200 },
  { label: '車・自転車 10〜15km', limit: 7300 },
  { label: '車・自転車 15〜25km', limit: 13500 },
  { label: '車・自転車 25〜35km', limit: 19700 },
  { label: '車・自転車 35〜45km', limit: 25900 },
  { label: '車・自転車 45〜55km', limit: 32300 },
  { label: '車・自転車 55〜65km', limit: 38700 },
  { label: '車・自転車 65〜75km', limit: 45700 },
  { label: '車・自転車 75〜85km', limit: 52700 },
  { label: '車・自転車 85〜95km', limit: 59600 },
  { label: '車・自転車 95km以上', limit: 66400 },
];

export const PAY_TYPE_LABEL = { hourly: '時給', monthly: '月給', fixed: '役員・固定' } as const;

export const RATE_LABEL = {
  health: '健康保険', care: '介護保険', child: '子ども・子育て支援金',
  pension: '厚生年金', employment: '雇用保険(本人負担)',
} as const;
