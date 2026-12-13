import { Prisma, type TransactionType } from '@prisma/client';

export type Decimal = Prisma.Decimal;
export const Dec = Prisma.Decimal;
export const ZERO = new Dec(0);

export interface LedgerTx {
  id: number;
  type: TransactionType;
  date: string;
  holdingId: number | null;
  quantity: Decimal | null;
  price: Decimal | null;
  amount: Decimal | null;
  fees: Decimal;
}

export interface Position {
  quantity: Decimal;
  cost: Decimal;
  realized: Decimal;
  income: Decimal;
}

export interface LedgerResult {
  cash: Decimal;
  invested: Decimal;
  positions: Map<number, Position>;
  realized: Decimal;
  income: Decimal;
  expenses: Decimal;
  problems: { txId: number; message: string }[];
}

const q = (v: Decimal | null) => v ?? ZERO;

export const compareTx = (a: Pick<LedgerTx, 'date' | 'id'>, b: Pick<LedgerTx, 'date' | 'id'>) =>
  a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id;

export const NEEDS_HOLDING: ReadonlySet<TransactionType> = new Set(['BUY', 'SELL', 'BONUS_SHARE', 'RIGHT_SHARE']);

export function replay(transactions: readonly LedgerTx[]): LedgerResult {
  const result: LedgerResult = {
    cash: ZERO,
    invested: ZERO,
    positions: new Map(),
    realized: ZERO,
    income: ZERO,
    expenses: ZERO,
    problems: [],
  };
  const position = (id: number) => {
    let p = result.positions.get(id);
    if (!p) result.positions.set(id, (p = { quantity: ZERO, cost: ZERO, realized: ZERO, income: ZERO }));
    return p;
  };

  for (const tx of [...transactions].sort(compareTx)) {
    const qty = q(tx.quantity);
    const gross = qty.mul(q(tx.price));
    switch (tx.type) {
      case 'BUY':
      case 'RIGHT_SHARE': {
        const p = position(tx.holdingId!);
        p.quantity = p.quantity.add(qty);
        p.cost = p.cost.add(gross).add(tx.fees);
        result.cash = result.cash.sub(gross).sub(tx.fees);
        break;
      }
      case 'SELL': {
        const p = position(tx.holdingId!);
        if (qty.gt(p.quantity)) {
          result.problems.push({ txId: tx.id, message: `Sells ${qty.toString()} but only ${p.quantity.toString()} are held at that date` });
        }
        const avg = p.quantity.gt(0) ? p.cost.div(p.quantity) : ZERO;
        const soldCost = avg.mul(Prisma.Decimal.min(qty, p.quantity));
        const gain = gross.sub(tx.fees).sub(soldCost);
        p.quantity = p.quantity.sub(qty);
        p.cost = p.quantity.gt(0) ? p.cost.sub(soldCost) : ZERO;
        p.realized = p.realized.add(gain);
        result.realized = result.realized.add(gain);
        result.cash = result.cash.add(gross).sub(tx.fees);
        break;
      }
      case 'BONUS_SHARE': {
        const p = position(tx.holdingId!);
        p.quantity = p.quantity.add(qty);
        break;
      }
      case 'DIVIDEND': {
        const net = q(tx.amount).sub(tx.fees);
        if (tx.holdingId) position(tx.holdingId).income = position(tx.holdingId).income.add(net);
        result.income = result.income.add(net);
        result.cash = result.cash.add(net);
        break;
      }
      case 'FEE':
      case 'WITHDRAWAL': {
        const out = q(tx.amount).add(tx.fees);
        result.expenses = result.expenses.add(out);
        result.cash = result.cash.sub(out);
        break;
      }
      case 'DEPOSIT':
        result.cash = result.cash.add(q(tx.amount));
        result.invested = result.invested.add(q(tx.amount));
        break;
      case 'EXIT_PAYOUT':
        result.cash = result.cash.sub(q(tx.amount));
        result.invested = result.invested.sub(q(tx.amount));
        break;
      case 'ADJUSTMENT':
        result.cash = result.cash.add(q(tx.amount));
        break;
    }
  }
  return result;
}

export function navPerUnit(totalValue: Decimal, totalUnits: Decimal, initialUnitPrice: Decimal): Decimal {
  return totalUnits.gt(0) ? totalValue.div(totalUnits) : initialUnitPrice;
}

export function unitsFor(amount: Decimal, nav: Decimal): Decimal {
  if (nav.lte(0)) throw new RangeError('NAV must be positive to issue units');
  return amount.div(nav).toDecimalPlaces(6, Prisma.Decimal.ROUND_DOWN);
}

export type ContributionStatus = 'PAID' | 'PENDING' | 'DUE' | 'LATE' | 'NOT_REQUIRED';

export function monthRange(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) {
      m = 1;
      y++;
    }
    if (out.length > 1200) break;
  }
  return out;
}

export const dueDate = (period: string, dueDay: number) => `${period}-${String(dueDay).padStart(2, '0')}`;

export function addDaysTo(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface ContributionInput {
  period: string;
  today: string;
  amount: Decimal;
  dueDay: number;
  graceDays: number;
  lateFee: Decimal;
  paid: Decimal;
  submittedOnTime: Decimal;
  hasPending: boolean;
}

export interface ContributionCell {
  period: string;
  status: ContributionStatus;
  dueDate: string;
  paid: number;
  outstanding: number;
  lateFee: number;
}

export function contributionCell(c: ContributionInput): ContributionCell {
  const due = dueDate(c.period, c.dueDay);
  const cutoff = addDaysTo(due, c.graceDays);
  const pastCutoff = c.today > cutoff;
  const base = { period: c.period, dueDate: due, paid: c.paid.toNumber() };
  if (c.amount.lte(0)) return { ...base, status: 'NOT_REQUIRED', outstanding: 0, lateFee: 0 };
  const fee = pastCutoff && c.submittedOnTime.lt(c.amount) ? c.lateFee : ZERO;
  const owed = c.amount.add(fee);
  if (c.paid.gte(owed)) return { ...base, status: 'PAID', outstanding: 0, lateFee: fee.toNumber() };
  const outstanding = owed.sub(c.paid).toNumber();
  if (c.hasPending) return { ...base, status: 'PENDING', outstanding, lateFee: fee.toNumber() };
  return { ...base, status: pastCutoff ? 'LATE' : 'DUE', outstanding, lateFee: fee.toNumber() };
}

export const lateCutoff = (period: string, dueDay: number, graceDays: number) => addDaysTo(dueDate(period, dueDay), graceDays);

export function kathmanduMonth(instant: Date): string {
  return new Date(instant.getTime() + (5 * 60 + 45) * 60_000).toISOString().slice(0, 7);
}

export function kathmanduMidnight(date: string): Date {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() - (5 * 60 + 45) * 60_000);
}

export function nextMonthStart(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}
