import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from './server';
import { MailService } from './service';
import { MailStore } from './store';
import type { ApiConfig } from './config';

const TOKEN = 'a-token-of-some-length';

function config(over: Partial<ApiConfig> = {}): ApiConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    databasePath: ':memory:',
    webRoot: null,
    token: TOKEN,
    credentials: null,
    pollIntervalMs: 60_000,
    retentionDays: 30,
    ...over,
  };
}

describe('the HTTP surface', () => {
  let server: Server;
  let origin: string;

  beforeEach(async () => {
    const service = new MailService(new MailStore(':memory:'), null, 30);
    server = createApp(config(), service);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((ok) => server.close(() => ok()));
  });

  const session = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${origin}/api/v1/session`, { method: 'POST', body, headers });

  it('refuses an oversized body on the endpoint that answers before authenticating', async () => {
    // The endpoint where the credential is presented, so it is reached by
    // anyone. Holding this in memory is memory a stranger gets to spend.
    const res = await session('x'.repeat(300 * 1024));

    expect(res.status).toBe(413);
    expect((await res.json()).message).toMatch(/exceeds/);
  });

  it('still answers normally once the body is refused', async () => {
    await session('x'.repeat(300 * 1024)).catch(() => undefined);

    const after = await fetch(`${origin}/healthz`);
    expect(after.status).toBe(200);
  });

  it('marks the cookie Secure when the request arrived over TLS', async () => {
    const res = await session(JSON.stringify({ token: TOKEN }), {
      'x-forwarded-proto': 'https',
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toMatch(/;\s*Secure/);
  });

  it('omits Secure over plain HTTP, which would otherwise drop the cookie', async () => {
    const res = await session(JSON.stringify({ token: TOKEN }));

    expect(res.status).toBe(200);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).not.toMatch(/Secure/);
  });

  it('refuses a token that is not the one it was started with', async () => {
    const res = await session(JSON.stringify({ token: 'not-the-right-token' }));
    expect(res.status).toBe(401);
  });

  it('refuses an API call carrying no credential at all', async () => {
    const res = await fetch(`${origin}/api/v1/mail/suppressions`);
    expect(res.status).toBe(401);
  });
});
