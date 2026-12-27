import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ sessions: new Map<string, Record<string, unknown>>() }));

vi.mock('../../src/config/prisma.js', () => {
  const user = (id: number, email: string) => ({
    id, email, name: email, phone: null, status: 'ACTIVE', platformRole: 'USER', role: null, passwordHash: 'x',
    language: 'en', theme: 'system', notificationPrefs: null,
  });
  const users = [user(1, 'admin@example.test'), user(2, 'member@example.test')];
  const byId = (id: unknown) => users.find((u) => u.id === id);
  return {
    prisma: {
      user: {
        findUnique: async ({ where }: { where: { email: string } }) => users.find((u) => u.email === where.email) ?? null,
        update: async ({ where }: { where: { id: number } }) => byId(where.id),
      },
      membership: { findMany: async () => [] },
      session: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const row = { ...data, lastSeenAt: new Date(), adminUntil: null };
          db.sessions.set(data.id as string, row);
          return row;
        },
        findUnique: async ({ where }: { where: { id: string } }) => {
          const row = db.sessions.get(where.id);
          return row ? { ...row, user: byId(row.userId) } : null;
        },
        deleteMany: async ({ where }: { where: { id: string } }) => ({ count: Number(db.sessions.delete(where.id)) }),
      },
    },
  };
});
vi.mock('../../src/modules/auth/password.js', () => ({ DUMMY_HASH: 'x', hashPassword: async () => 'x', verifyPassword: async () => true }));

const { createApp } = await import('../../src/app.js');
const MEMBER = '/api/v1';
const ADMIN = '/api/admin/v1';

describe('member site and admin portal logins', () => {
  let browser: ReturnType<typeof request.agent>;
  const login = (base: string, email: string) => browser.post(`${base}/auth/login`).send({ email, password: 'secret' }).expect(200);
  const whoIs = async (base: string) => (await browser.get(`${base}/auth/session`).expect(200)).body.data?.email ?? null;

  beforeEach(() => {
    db.sessions.clear();
    browser = request.agent(createApp());
  });

  it('does not sign in the member site when the admin portal signs in', async () => {
    const res = await login(ADMIN, 'admin@example.test');
    expect(res.headers['set-cookie']?.[0]).toMatch(/^nepse_admin_sid=.*HttpOnly/);
    expect(await whoIs(ADMIN)).toBe('admin@example.test');
    expect(await whoIs(MEMBER)).toBeNull();
    await browser.get(`${MEMBER}/auth/me`).expect(401);
  });

  it('does not sign in the admin portal when the member site signs in', async () => {
    await login(MEMBER, 'member@example.test');
    expect(await whoIs(MEMBER)).toBe('member@example.test');
    expect(await whoIs(ADMIN)).toBeNull();
    await browser.get(`${ADMIN}/auth/me`).expect(401);
  });

  it('keeps two accounts side by side and signs them out separately', async () => {
    await login(ADMIN, 'admin@example.test');
    await login(MEMBER, 'member@example.test');
    expect(await whoIs(ADMIN)).toBe('admin@example.test');
    await browser.post(`${MEMBER}/auth/logout`).expect(204);
    expect(await whoIs(MEMBER)).toBeNull();
    expect(await whoIs(ADMIN)).toBe('admin@example.test');
    await browser.post(`${ADMIN}/auth/logout`).expect(204);
    expect(await whoIs(ADMIN)).toBeNull();
    expect(db.sessions.size).toBe(0);
  });
});
