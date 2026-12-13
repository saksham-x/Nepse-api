export const EXCHANGE_TIMEZONE = 'Asia/Kathmandu';
const KATHMANDU_OFFSET_MINUTES = 5 * 60 + 45;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidTradeDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

export function kathmanduDate(now: Date = new Date()): string {
  return new Date(now.getTime() + KATHMANDU_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);
}

export function kathmanduDayOfMonth(now: Date = new Date()): number {
  return Number(kathmanduDate(now).slice(8, 10));
}

export function parseKathmanduDateTime(value: string): Date | null {
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/.test(trimmed)) return null;
  const normalized = trimmed.replace(' ', 'T');
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/.test(normalized);
  const ms = normalized.replace(/(\.\d{3})\d+/, '$1');
  const d = new Date(hasOffset ? ms : `${ms}+05:45`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function tradeDateToDb(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export function tradeDateFromDb(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const d = tradeDateToDb(date);
  d.setUTCDate(d.getUTCDate() + days);
  return tradeDateFromDb(d);
}

export function dayOfWeek(date: string): number {
  return tradeDateToDb(date).getUTCDay();
}
