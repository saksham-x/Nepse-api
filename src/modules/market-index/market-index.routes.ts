import { Router } from 'express';
import { getIndexHistory } from './index-history.js';

export const marketIndexRouter = Router();

marketIndexRouter.get('/history', async (_req, res) => {
  res.json(await getIndexHistory());
});
