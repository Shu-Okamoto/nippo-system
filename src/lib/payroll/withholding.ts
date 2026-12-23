import tables from './withholding-tables.json';

// 給与所得の源泉徴収税額表(月額表)。
// withholding-tables.json は国税庁が公開している Excel から機械的に
// 取り込んだもの。手で書き換えないこと。
// 出典: https://www.nta.go.jp/publication/pamph/gensen/zeigakuhyo2027/01.htm

type YearTable = {
  otsuLowRate: number;
  // [以上, 甲0人..甲7人, 乙]
  rows: number[][];
  // 74万円以上。[基準額, 超過分の率%, 甲0人..甲7人]
  kouOver: number[][];
  // [基準額, 超過分の率%, 税額]
  otsuOver: number[][];
};

const TABLES = tables as Record<string, YearTable>;

// 扶養が7人を超えるとき、1人につき引く額
const PER_EXTRA_DEPENDENT = 1610;

export function withholdingYears(): number[] {
  return Object.keys(TABLES).map(Number).sort((a, b) => a - b);
}

function lastAtOrBelow(rows: number[][], amount: number): number[] | null {
  let hit: number[] | null = null;
  for (const r of rows) {
    if (r[0] > amount) break;
    hit = r;
  }
  return hit;
}

// 小数の率を整数にして計算する。浮動小数の誤差で1円ずれるのを防ぐ
function floorPercent(amount: number, percent: number): number {
  return Math.floor((amount * Math.round(percent * 1000)) / 100000);
}

/**
 * 源泉徴収税額。amount は社会保険料等を引いた後の課税対象額。
 * 税額表が無い年は null を返す。前年の表で代用しない。
 */
export function withholdingTax(
  payYear: number,
  amount: number,
  column: 'kou' | 'otsu',
  dependents: number
): number | null {
  const t = TABLES[String(payYear)];
  if (!t) return null;
  if (amount <= 0) return 0;

  if (column === 'otsu') {
    if (amount < t.rows[0][0]) return floorPercent(amount, t.otsuLowRate);
    const over = lastAtOrBelow(t.otsuOver, amount);
    if (over) return over[2] + floorPercent(amount - over[0], over[1]);
    return lastAtOrBelow(t.rows, amount)![9];
  }

  const n = Math.min(dependents, 7);
  let tax = 0;
  const over = lastAtOrBelow(t.kouOver, amount);
  if (over) {
    tax = over[2 + n] + floorPercent(amount - over[0], over[1]);
  } else {
    const row = lastAtOrBelow(t.rows, amount);
    tax = row ? row[1 + n] : 0;
  }
  return Math.max(0, tax - Math.max(0, dependents - 7) * PER_EXTRA_DEPENDENT);
}
