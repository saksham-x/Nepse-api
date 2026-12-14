import { parseArgs } from 'node:util';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { prisma } from '../config/prisma.js';
import { seedAdmin } from '../modules/rbac/seed-admin.js';

const MESSAGES = {
  created: 'admin account created',
  updated: 'admin account already existed: made it an active admin (password unchanged; pass --reset-password to reset it)',
  password_reset: 'admin account updated, password reset',
  exists: 'admin account already exists',
} as const;

try {
  const { values } = parseArgs({ options: { 'reset-password': { type: 'boolean', default: false } } });
  if (!env.SEED_ADMIN_EMAIL || !env.SEED_ADMIN_PASSWORD) {
    throw new Error('Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD in .env first');
  }
  const result = await seedAdmin(prisma, {
    email: env.SEED_ADMIN_EMAIL,
    password: env.SEED_ADMIN_PASSWORD,
    name: env.SEED_ADMIN_NAME,
    resetPassword: values['reset-password'],
  });
  logger.info({ email: env.SEED_ADMIN_EMAIL }, MESSAGES[result]);
} catch (err) {
  logger.error({ err }, 'seed-admin failed');
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
