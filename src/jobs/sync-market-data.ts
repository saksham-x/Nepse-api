import { parseArgs } from 'node:util';
import { getIngestionService } from '../modules/ingestion/ingestion.service.js';
import { parseSymbols, runJob } from './run-job.js';

const { values } = parseArgs({
  options: {
    symbols: { type: 'string' },
    force: { type: 'boolean', default: false },
  },
});

await runJob('sync', (signal) =>
  getIngestionService().runSync({ symbols: parseSymbols(values.symbols), force: values.force, signal }),
);
