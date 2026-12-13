import { parseArgs } from 'node:util';
import { getIngestionService } from '../modules/ingestion/ingestion.service.js';
import { parseSymbols, runJob } from './run-job.js';

const { values } = parseArgs({ options: { symbols: { type: 'string' } } });

await runJob('history', (signal) => getIngestionService().runHistoryImport({ symbols: parseSymbols(values.symbols), signal }));
