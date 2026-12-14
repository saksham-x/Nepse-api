import type { PrismaClient } from '@prisma/client';
import { NEPSE_SECURITIES } from '../ingestion/providers/nepse.securities.js';

export interface SeedResult {
  created: number;
  updated: number;
  total: number;
}

export async function seedInstruments(prisma: PrismaClient): Promise<SeedResult> {
  const existing = await prisma.instrument.findMany({ select: { id: true, symbol: true, nepseSecurityId: true } });
  const bySymbol = new Map(existing.map((i) => [i.symbol, i]));

  const toCreate = Object.entries(NEPSE_SECURITIES)
    .filter(([symbol]) => !bySymbol.has(symbol))
    .map(([symbol, nepseSecurityId]) => ({ symbol, nepseSecurityId }));
  const toUpdate = Object.entries(NEPSE_SECURITIES).filter(([symbol, id]) => {
    const row = bySymbol.get(symbol);
    return row !== undefined && row.nepseSecurityId !== id;
  });

  await prisma.$transaction([
    prisma.instrument.createMany({ data: toCreate }),
    ...toUpdate.map(([symbol, nepseSecurityId]) => prisma.instrument.update({ where: { symbol }, data: { nepseSecurityId } })),
  ]);
  return { created: toCreate.length, updated: toUpdate.length, total: Object.keys(NEPSE_SECURITIES).length };
}
