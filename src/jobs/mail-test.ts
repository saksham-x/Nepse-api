import { parseArgs } from 'node:util';
import { logger } from '../config/logger.js';
import { mailMode, sendMail, verifyMail } from '../modules/mail/mailer.js';
import { testEmail } from '../modules/mail/templates.js';

try {
  const { values } = parseArgs({ options: { to: { type: 'string' } } });
  if (!values.to) throw new Error('Pass --to <address>');
  logger.info({ mode: mailMode() }, mailMode() === 'smtp' ? 'checking the SMTP login' : 'SMTP_HOST is empty: saving to the outbox folder');
  await verifyMail();
  const result = await sendMail(testEmail(values.to));
  logger.info(result, 'test email done');
} catch (err) {
  logger.error({ err }, 'test email failed');
  process.exitCode = 1;
}
