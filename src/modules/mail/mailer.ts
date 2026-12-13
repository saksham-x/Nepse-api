import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

export interface MailMessage {
  to: string | string[];
  subject: string;
  text: string;
  html: string;
}

export type MailMode = 'smtp' | 'outbox';

export const mailMode = (): MailMode => (env.SMTP_HOST ? 'smtp' : 'outbox');

let transporter: Transporter | null = null;

function transport(): Transporter {
  if (transporter) return transporter;
  transporter =
    mailMode() === 'smtp'
      ? nodemailer.createTransport({
          host: env.SMTP_HOST,
          port: env.SMTP_PORT,
          secure: env.SMTP_SECURE,
          ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } } : {}),
        })
      : nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  return transporter;
}

export async function sendMail(msg: MailMessage): Promise<{ mode: MailMode; file?: string }> {
  const to = Array.isArray(msg.to) ? msg.to.join(', ') : msg.to;
  const info = await transport().sendMail({ from: env.MAIL_FROM, to, subject: msg.subject, text: msg.text, html: msg.html });
  if (mailMode() === 'smtp') {
    logger.info({ to, subject: msg.subject, messageId: info.messageId }, 'email sent');
    return { mode: 'smtp' };
  }
  await mkdir(env.MAIL_OUTBOX_DIR, { recursive: true });
  const safe = to.replace(/[^a-z0-9@._-]+/gi, '_').slice(0, 80);
  const file = path.join(env.MAIL_OUTBOX_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}_${safe}.eml`);
  await writeFile(file, info.message as Buffer);
  logger.info({ to, subject: msg.subject, file }, 'email saved to outbox (SMTP_HOST not set)');
  return { mode: 'outbox', file };
}

export function sendMailInBackground(msg: MailMessage | null | undefined): void {
  if (!msg || (Array.isArray(msg.to) && msg.to.length === 0)) return;
  void sendMail(msg).catch((err: unknown) => logger.error({ err, to: msg.to, subject: msg.subject }, 'email failed'));
}

export async function verifyMail(): Promise<void> {
  if (mailMode() === 'smtp') await transport().verify();
}
