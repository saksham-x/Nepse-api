import { logger } from '../config/logger.js';
import { runMaintenance } from '../modules/maintenance/maintenance.js';
import { runJob } from './run-job.js';

await runJob('maintenance', async (signal) => {
  await runMaintenance({ logger, signal });
});
