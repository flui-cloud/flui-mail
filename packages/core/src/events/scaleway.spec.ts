import { ProviderCredentials } from '../seams/credentials';
import { FetchLike } from '../drivers/driver';
import { ScalewayEventSource } from './scaleway';

const CREDS: ProviderCredentials = { provider: 'scaleway-tem', token: 'scw-secret', projectId: 'proj-1' };

/** A fetch that answers each call with the next prepared page. */
function stubFetch(pages: unknown[]): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetch: FetchLike = async (url) => {
    urls.push(url);
    const body = pages[urls.length - 1] ?? { emails: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { fetch, urls };
}

const email = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  message_id: 'm1',
  mail_rcpt: 'user@example.net',
  subject: 'Reset your password',
  created_at: '2026-07-25T10:00:00Z',
  updated_at: '2026-07-25T10:01:00Z',
  status: 'sent',
  ...over,
});

describe('what the poll asks for', () => {
  it('reaches back before `since`, because Scaleway filters on creation date', async () => {
    const { fetch, urls } = stubFetch([{ emails: [] }]);
    const source = new ScalewayEventSource(CREDS, fetch, { lookbackMs: 60_000 });
    await source.poll(new Date('2026-07-25T12:00:00Z'));

    const url = new URL(urls[0]!);
    expect(url.pathname).toBe('/transactional-email/v1alpha1/regions/fr-par/emails');
    expect(url.searchParams.get('since')).toBe('2026-07-25T11:59:00.000Z');
    expect(url.searchParams.get('project_id')).toBe('proj-1');
    expect(url.searchParams.get('order_by')).toBe('created_at_asc');
  });

  it('omits `since` entirely on a first poll', async () => {
    const { fetch, urls } = stubFetch([{ emails: [] }]);
    await new ScalewayEventSource(CREDS, fetch).poll();
    expect(new URL(urls[0]!).searchParams.has('since')).toBe(false);
  });

  it('stops on a short page and refuses to page for ever', async () => {
    const full = { emails: [email(), email({ id: 'e2', message_id: 'm2' })] };
    const { fetch, urls } = stubFetch([full, full, { emails: [email({ id: 'e3', message_id: 'm3' })] }]);
    const events = await new ScalewayEventSource(CREDS, fetch, { pageSize: 2 }).poll();

    expect(urls).toHaveLength(3);
    expect(events).toHaveLength(5);

    const capped = stubFetch([full, full, full, full]);
    await new ScalewayEventSource(CREDS, capped.fetch, { pageSize: 2, maxPages: 2 }).poll();
    expect(capped.urls).toHaveLength(2);
  });

  it('needs a project id, like every other call to this API', () => {
    expect(() => new ScalewayEventSource({ provider: 'scaleway-tem', token: 't' })).toThrow(/project id/i);
  });
});

describe('what a status means', () => {
  const kindOf = async (over: Record<string, unknown>) => {
    const { fetch } = stubFetch([{ emails: [email(over)] }]);
    return (await new ScalewayEventSource(CREDS, fetch).poll())[0]?.kind;
  };

  it('treats `sent` as delivered — the receiving server accepted it', async () => {
    expect(await kindOf({ status: 'sent' })).toBe('delivered');
  });

  it('reads a refusal out of `failed` plus its flags', async () => {
    expect(await kindOf({ status: 'failed', flags: ['hard_bounce'] })).toBe('bounced');
    expect(await kindOf({ status: 'failed', flags: ['soft_bounce'] })).toBe('bounced');
    expect(await kindOf({ status: 'failed', flags: ['spam'] })).toBe('complained');
  });

  it('carries the in-between states without inventing an outcome', async () => {
    expect(await kindOf({ status: 'new' })).toBe('queued');
    expect(await kindOf({ status: 'sending' })).toBe('sent');
    expect(await kindOf({ status: 'canceled' })).toBe('canceled');
    expect(await kindOf({ status: 'unknown' })).toBe('queued');
  });
});

describe('what the event carries', () => {
  it("keeps the receiving server's own words and its code", async () => {
    const { fetch } = stubFetch([
      {
        emails: [
          email({
            status: 'failed',
            flags: ['hard_bounce'],
            last_tries: [
              { rank: 1, code: 451, message: 'greylisted, try later' },
              { rank: 2, code: 550, message: '5.1.1 <user@example.net> user unknown' },
            ],
          }),
        ],
      },
    ]);
    const event = (await new ScalewayEventSource(CREDS, fetch).poll())[0];

    expect(event?.code).toBe(550);
    expect(event?.reason).toBe('hard_bounce: 550 5.1.1 <user@example.net> user unknown');
    expect(event?.subject).toBe('Reset your password');
    expect(event?.at).toBe('2026-07-25T10:01:00Z');
  });

  it('carries the sender through, which is how an outcome finds its application', async () => {
    const { fetch } = stubFetch([{ emails: [email({ mail_from: 'noreply@cloud.example.com' })] }]);
    const event = (await new ScalewayEventSource(CREDS, fetch).poll())[0];
    expect(event?.from).toBe('noreply@cloud.example.com');
  });

  it('leaves the sender unset rather than inventing one', async () => {
    const { fetch } = stubFetch([{ emails: [email()] }]);
    const event = (await new ScalewayEventSource(CREDS, fetch).poll())[0];
    expect(event?.from).toBeUndefined();
  });

  it('still says something when the message never reached a server', async () => {
    // `code: 0` is Scaleway's own marker for "never dialled", so there is no
    // SMTP reply to quote and the flag is all there is.
    const { fetch } = stubFetch([
      { emails: [email({ status: 'failed', flags: ['blocklisted'], last_tries: [{ rank: 1, code: 0, message: '' }] })] },
    ]);
    const event = (await new ScalewayEventSource(CREDS, fetch).poll())[0];
    expect(event?.reason).toBe('blocklisted');
    expect(event?.code).toBeUndefined();
  });

  it('drops a row it cannot identify rather than inventing a recipient', async () => {
    const { fetch } = stubFetch([{ emails: [email({ mail_rcpt: undefined, rcpt_to: undefined }), email()] }]);
    expect(await new ScalewayEventSource(CREDS, fetch).poll()).toHaveLength(1);
  });
});
