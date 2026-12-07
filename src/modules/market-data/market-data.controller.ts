import type { Request, Response } from 'express';
import { z } from 'zod';
import { symbolParamsSchema } from '../instruments/instruments.validation.js';
import { candlesQuerySchema } from './market-data.validation.js';
import * as service from './market-data.service.js';

export async function getQuote(req: Request, res: Response): Promise<void> {
  const { symbol } = symbolParamsSchema.parse(req.params);
  const { refresh } = z.object({ refresh: z.enum(['true', 'false', '1', '0']).optional() }).parse(req.query);
  res.json(await service.getQuote(symbol, { force: refresh === 'true' || refresh === '1' }));
}

export async function getCandles(req: Request, res: Response): Promise<void> {
  const { symbol } = symbolParamsSchema.parse(req.params);
  const query = candlesQuerySchema.parse(req.query);
  res.json(await service.getCandles(symbol, query));
}
