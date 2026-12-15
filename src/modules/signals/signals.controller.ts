import type { Request, Response } from 'express';
import { symbolParamsSchema } from '../instruments/instruments.validation.js';
import * as service from './signals.service.js';

export async function getSignals(req: Request, res: Response): Promise<void> {
  const { symbol } = symbolParamsSchema.parse(req.params);
  res.json(await service.getSignals(symbol));
}
