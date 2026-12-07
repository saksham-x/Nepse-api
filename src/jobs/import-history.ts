/**
 * Imports the last year of daily candles from NEPSE (POST /api/nots/market/graphdata/{id}).
 * Fills sessions that were missed while the API was not running.
 *
 *   npm run history                      # every active instrument
 *   npm run history -- --symbols PHCL,NABIL
 */
import { parseArgs } from 'node:util';
import { getIngestionService } from '../modules/ingestion/ingestion.service.js';
import { parseSymbols, runJob } from './run-job.js';

const { values } = parseArgs({ options: { symbols: { type: 'string' } } });

await runJob('history', (signal) => getIngestionService().runHistoryImport({ symbols: parseSymbols(values.symbols), signal }));
