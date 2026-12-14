import { logger } from '../config/logger.js';
import { prisma } from '../config/prisma.js';
import { seedInstruments } from '../modules/instruments/seed-instruments.js';

try {
  logger.info(await seedInstruments(prisma), 'instruments seeded');
} catch (err) {
  logger.error({ err }, 'seeding failed');
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
