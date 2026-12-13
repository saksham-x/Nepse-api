import type { Prisma } from '@prisma/client';

export function decimalToNumber(value: Prisma.Decimal): number;
export function decimalToNumber(value: Prisma.Decimal | null): number | null;
export function decimalToNumber(value: Prisma.Decimal | null): number | null {
  return value === null ? null : Number(value.toString());
}

export function bigintToNumber(value: bigint): number;
export function bigintToNumber(value: bigint | null): number | null;
export function bigintToNumber(value: bigint | null): number | null {
  if (value === null) return null;
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`Integer ${value} exceeds the safe JSON range`);
  return Number(value);
}

export function round(value: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}
