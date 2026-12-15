import { z } from 'zod';
import { parseKathmanduDateTime } from '../../common/utils/time.js';

export type CorporateActionKind = 'BONUS' | 'RIGHT';

export interface MappedCorporateAction {
  nepseActionId: number;
  kind: CorporateActionKind;
  status: string;
  bonusPercent: number | null;
  rightPercent: number | null;
  rightPrice: number | null;
  cashDividend: number | null;
  ratioNum: number | null;
  ratioDen: number | null;
  fiscalYear: string | null;
  submittedAt: Date;
}

const num = z.number().finite().nullish();

const rowSchema = z.object({
  sdId: z.number().int(),
  activeStatus: z.string(),
  submittedDate: z.string(),
  bonusPercentage: num,
  rightPercentage: num,
  rightAmountPerShare: num,
  cashDividend: num,
  ratioNum: num,
  ratioDen: num,
  fiscalYear: z.string().nullish(),
});

const positive = (v: number | null | undefined) => (typeof v === 'number' && v > 0 ? v : null);

/** Maps NEPSE's corporate-action list. Only bonus and right issues move the share price, so anything else is ignored. */
export function mapCorporateActions(data: unknown): MappedCorporateAction[] {
  if (!Array.isArray(data)) return [];
  const out: MappedCorporateAction[] = [];
  for (const raw of data) {
    const parsed = rowSchema.safeParse(raw);
    if (!parsed.success) continue;
    const r = parsed.data;
    const status = r.activeStatus.toUpperCase();
    const kind: CorporateActionKind | null = status.includes('BONUS') ? 'BONUS' : status.includes('RIGHT') ? 'RIGHT' : null;
    if (!kind || status.includes('REJECT')) continue;
    const submittedAt = parseKathmanduDateTime(r.submittedDate);
    if (!submittedAt) continue;

    const ratio = positive(r.ratioNum) && positive(r.ratioDen) ? ((r.ratioNum as number) / (r.ratioDen as number)) * 100 : null;
    const bonusPercent = positive(r.bonusPercentage) ?? (kind === 'BONUS' ? ratio : null);
    const rightPercent = positive(r.rightPercentage) ?? (kind === 'RIGHT' ? ratio : null);
    if (bonusPercent === null && rightPercent === null) continue;

    out.push({
      nepseActionId: r.sdId,
      kind,
      status,
      bonusPercent,
      rightPercent,
      // Right shares are issued at face value (Rs 100) unless NEPSE says otherwise.
      rightPrice: rightPercent !== null ? (positive(r.rightAmountPerShare) ?? 100) : null,
      cashDividend: positive(r.cashDividend),
      ratioNum: r.ratioNum ?? null,
      ratioDen: r.ratioDen ?? null,
      fiscalYear: r.fiscalYear ?? null,
      submittedAt,
    });
  }
  return out;
}
