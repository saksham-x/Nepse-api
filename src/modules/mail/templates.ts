import { env } from '../../config/env.js';
import type { MailMessage } from './mailer.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

interface Body {
  heading: string;
  paragraphs: string[];
  button?: { label: string; url: string };
  footnote?: string;
}

/** One simple, email-client-safe layout (tables and inline styles) plus a plain-text twin. */
function render(to: string | string[], subject: string, b: Body): MailMessage {
  const html = `<!doctype html>
<html><body style="margin:0;background:#f4f4f2;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#0b0b0b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fcfcfb;border:1px solid #e2e1dc;border-radius:12px">
<tr><td style="padding:24px 24px 8px;font-size:13px;font-weight:600;color:#52514e">NEPSE Portfolio</td></tr>
<tr><td style="padding:0 24px"><h1 style="margin:8px 0 12px;font-size:20px;line-height:1.3">${esc(b.heading)}</h1>
${b.paragraphs.map((p) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#2b2b29">${esc(p)}</p>`).join('\n')}
${b.button ? `<p style="margin:20px 0"><a href="${esc(b.button.url)}" style="display:inline-block;background:#2a78d6;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:10px 18px;border-radius:8px">${esc(b.button.label)}</a></p>
<p style="margin:0 0 12px;font-size:12px;color:#75746f">Or open this link: <a href="${esc(b.button.url)}" style="color:#2a78d6">${esc(b.button.url)}</a></p>` : ''}
</td></tr>
<tr><td style="padding:12px 24px 24px;font-size:12px;color:#75746f;border-top:1px solid #e2e1dc">${esc(b.footnote ?? "You're getting this because of an action on NEPSE Portfolio. If it wasn't expected, you can ignore it.")}</td></tr>
</table></td></tr></table></body></html>`;
  const text = [b.heading, '', ...b.paragraphs.flatMap((p) => [p, '']), ...(b.button ? [`${b.button.label}: ${b.button.url}`, ''] : []), b.footnote ?? ''].join('\n').trim();
  return { to, subject, html, text };
}

const ROLE_WORD = { ADMIN: 'a manager', LEADER: 'a leader', MEMBER: 'an investor' } as const;

/**
 * Invitation to a group. Someone without an account is sent to sign up with
 * this email (it then waits for admin approval); someone with one goes to
 * their home page, where the invitation is waiting to accept.
 */
export function invitationEmail(o: { to: string; groupName: string; inviterName: string; role: keyof typeof ROLE_WORD; contributionAmount: number; hasAccount: boolean }): MailMessage {
  const monthly = o.contributionAmount > 0 ? ` Members put in Rs ${o.contributionAmount.toLocaleString('en-IN')} a month.` : '';
  return render(o.to, `${o.inviterName} invited you to ${o.groupName}`, {
    heading: `You're invited to join ${o.groupName}`,
    paragraphs: [
      `${o.inviterName} invited you to join the group "${o.groupName}" as ${ROLE_WORD[o.role]}.${monthly}`,
      o.hasAccount
        ? 'Log in and accept the invitation from your home page.'
        : `First create an account with this email address (${o.to}). An admin approves new accounts; once yours is approved, log in and accept the invitation from your home page.`,
    ],
    button: o.hasAccount
      ? { label: 'Log in to accept', url: `${env.MEMBER_APP_URL}/login?next=${encodeURIComponent('/app')}` }
      : { label: 'Create your account', url: `${env.MEMBER_APP_URL}/register?email=${encodeURIComponent(o.to)}&next=${encodeURIComponent('/app')}` },
  });
}

export function signupReceivedEmail(o: { to: string; name: string }): MailMessage {
  return render(o.to, 'We got your sign-up', {
    heading: `Thanks, ${o.name}`,
    paragraphs: ['Your account has been created and is waiting for an admin to approve it.', "We'll email you as soon as it's approved. Until then you won't be able to log in."],
  });
}

export function newSignupEmail(o: { to: string[]; name: string; email: string; phone: string | null }): MailMessage {
  return render(o.to, `New sign-up: ${o.name}`, {
    heading: 'A new sign-up is waiting for approval',
    paragraphs: [`${o.name} (${o.email}${o.phone ? `, ${o.phone}` : ''}) created an account.`, 'Approve it with a role, or reject it, in the admin portal.'],
    button: { label: 'Review sign-ups', url: `${env.ADMIN_APP_URL}/users?status=PENDING` },
    footnote: 'You get this because your role can approve sign-ups.',
  });
}

export function approvedEmail(o: { to: string; name: string; roleName: string; pendingInvites: number }): MailMessage {
  return render(o.to, 'Your account is approved', {
    heading: `Welcome, ${o.name}`,
    paragraphs: [
      `Your account is approved with the ${o.roleName} role. You can log in now.`,
      ...(o.pendingInvites > 0 ? [`You have ${o.pendingInvites} group invitation${o.pendingInvites === 1 ? '' : 's'} waiting on your home page.`] : []),
    ],
    button: { label: 'Log in', url: `${env.MEMBER_APP_URL}/login` },
  });
}

export function rejectedEmail(o: { to: string; name: string; reason: string | null }): MailMessage {
  return render(o.to, 'About your sign-up', {
    heading: `Hi ${o.name}`,
    paragraphs: ["Your sign-up wasn't approved.", ...(o.reason ? [`Reason: ${o.reason}`] : []), 'If you think this is a mistake, reply to the person who invited you.'],
  });
}

export function testEmail(to: string): MailMessage {
  return render(to, 'Test email from NEPSE Portfolio', {
    heading: 'Email is working',
    paragraphs: [`This test was sent at ${new Date().toISOString()}. Invitations and approval emails will arrive the same way.`],
  });
}
