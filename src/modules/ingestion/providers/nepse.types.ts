import { z } from 'zod';

const num = z.number();
const optNum = num.nullish();
const optStr = z.string().nullish();

export const proveResponseSchema = z.looseObject({
  accessToken: z.string().min(1),
  salt1: z.number().int(),
  salt2: z.number().int(),
  salt3: z.number().int(),
  salt4: z.number().int(),
  salt5: z.number().int(),
});
export type ProveResponse = z.infer<typeof proveResponseSchema>;

export const marketOpenResponseSchema = z.looseObject({
  isOpen: z.string(),
  asOf: z.string(),
  id: z.number().int().min(0),
});
export type MarketOpenResponse = z.infer<typeof marketOpenResponseSchema>;

export const securityDetailResponseSchema = z.looseObject({
  securityDailyTradeDto: z
    .looseObject({
      securityId: z.union([z.string(), num]).nullish(),
      businessDate: optStr,
      openPrice: optNum,
      highPrice: optNum,
      lowPrice: optNum,
      closePrice: optNum,
      lastTradedPrice: optNum,
      previousClose: optNum,
      totalTradeQuantity: optNum,
      totalTrades: optNum,
      fiftyTwoWeekHigh: optNum,
      fiftyTwoWeekLow: optNum,
      lastUpdatedDateTime: optStr,
    })
    .nullish(),
  security: z
    .looseObject({
      symbol: optStr,
      securityName: optStr,
      companyId: z
        .looseObject({
          companyName: optStr,
          sectorMaster: z.looseObject({ sectorDescription: optStr }).nullish(),
        })
        .nullish(),
      instrumentType: z.looseObject({ description: optStr }).nullish(),
    })
    .nullish(),
});
export type SecurityDetailResponse = z.infer<typeof securityDetailResponseSchema>;

export const securityHistoryEntrySchema = z.looseObject({
  businessDate: optStr,
  openPrice: optNum,
  highPrice: optNum,
  lowPrice: optNum,
  closePrice: optNum,
  lastTradedPrice: optNum,
  previousDayClosePrice: optNum,
  totalTradedQuantity: optNum,
});

export const indexSummaryItemSchema = z.looseObject({
  id: num,
  index: z.string(),
  currentValue: optNum,
  close: optNum,
  high: optNum,
  low: optNum,
  previousClose: optNum,
  change: optNum,
  perChange: optNum,
  fiftyTwoWeekHigh: optNum,
  fiftyTwoWeekLow: optNum,
  generatedTime: optStr,
});
export type IndexSummaryItem = z.infer<typeof indexSummaryItemSchema>;
export const indexSummaryResponseSchema = z.array(z.unknown());

export const indexGraphResponseSchema = z.array(z.unknown());

export interface MarketStatus {
  isOpen: boolean;
  rawStatus: string;
  asOf: Date | null;
  asOfDate: string | null;
}
