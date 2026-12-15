import { parseArgs } from 'node:util';
import { logger } from '../config/logger.js';
import { runCorporateActionsSync } from '../modules/corporate-actions/corporate-actions.service.js';
import { parseSymbols, runJob } from './run-job.js';

const { values } = parseArgs({ options: { symbols: { type: 'string' }, force: { type: 'boolean', default: false } } });

await runJob('corporate-actions', async (signal) => {
  const run = await runCorporateActionsSync({ symbols: parseSymbols(values.symbols), force: values.force, signal });
  logger.info({ ...run, failures: run.failures.slice(0, 20) }, 'corporate actions complete');
});
