import { MailAuthError, MailRejectedError } from '../errors';
import { ProviderCredentials } from '../seams/credentials';
import { SendRequest } from '../types';
import { FetchLike } from './driver';
import { ScalewayTemDriver } from './scaleway-tem';
import { ZeptoMailDriver } from './zeptomail';

const MESSAGE: SendRequest = {
  from: { email: 'noreply@example.com', name: 'Example' },
  to: [{ email: 'user@example.net', name: 'User' }],
  subject: 'Reset your password',
  text: 'Follow the link.',
};

const HOST = 'api.zeptomail.eu';

interface Call {
  url: string;
  init: RequestInit | undefined;
}

/** A fetch that records the call and answers with what we tell it to. */
function stubFetch(status: number, body: unknown): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { fetch, calls };
}

const body = (call: Call): Record<string, unknown> =>
  JSON.parse(String(call.init?.body)) as Record<string, unknown>;
const header = (call: Call, name: string): string | undefined =>
  (call.init?.headers as Record<string, string> | undefined)?.[name];

describe('Scaleway Transactional Email', () => {
  const creds: ProviderCredentials = {
    provider: 'scaleway-tem',
    token: 'scw-secret',
    projectId: 'proj-1',
  };

  it('refuses to be built without a project id, since every call is scoped to one', () => {
    expect(() => new ScalewayTemDriver({ provider: 'scaleway-tem', token: 't' })).toThrow(/project id/i);
  });

  it('sends the payload the API documents, to the regional path', async () => {
    const { fetch, calls } = stubFetch(200, { emails: [{ id: 'e1', message_id: 'm1' }] });
    const result = await new ScalewayTemDriver(creds, fetch).send(MESSAGE);

    const call = calls[0]!;
    expect(call.url).toBe('https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails');
    expect(header(call, 'X-Auth-Token')).toBe('scw-secret');
    expect(body(call)).toMatchObject({
      from: { email: 'noreply@example.com', name: 'Example' },
      to: [{ email: 'user@example.net', name: 'User' }],
      subject: 'Reset your password',
      text: 'Follow the link.',
      project_id: 'proj-1',
    });
    expect(result).toEqual({ provider: 'scaleway-tem', messageId: 'm1', accepted: 1 });
  });

  it('honours a non-default region in the path', async () => {
    const { fetch, calls } = stubFetch(200, { emails: [] });
    await new ScalewayTemDriver({ ...creds, region: 'nl-ams' }, fetch).send(MESSAGE);
    expect(calls[0]!.url).toContain('/regions/nl-ams/');
  });

  it('carries Reply-To through additional_headers', async () => {
    const { fetch, calls } = stubFetch(200, { emails: [] });
    await new ScalewayTemDriver(creds, fetch).send({ ...MESSAGE, replyTo: { email: 'help@example.com' } });
    expect(body(calls[0]!).additional_headers).toEqual([{ key: 'Reply-To', value: 'help@example.com' }]);
  });

  it('uses the record names the API states, never a guessed DKIM selector', async () => {
    const { fetch } = stubFetch(200, {
      domains: [
        {
          id: 'd1',
          name: 'example.com',
          status: 'checked',
          records: {
            spf: { name: 'example.com', value: 'v=spf1 include:spf.tem.scw.cloud ~all' },
            dkim: { name: 'abc123._domainkey.example.com', value: 'v=DKIM1; p=KEY' },
          },
        },
      ],
    });
    const status = await new ScalewayTemDriver(creds, fetch).ensureDomain('example.com');

    expect(status.verified).toBe(true);
    expect(status.providerDomainId).toBe('d1');
    expect(status.records.find((r) => r.purpose === 'dkim')?.name).toBe('abc123._domainkey.example.com');
    expect(status.records.find((r) => r.purpose === 'dmarc')?.value).toContain('p=none');
  });

  it('treats any status other than `checked` as not yet sending', async () => {
    const { fetch } = stubFetch(200, {
      domains: [{ id: 'd1', name: 'example.com', status: 'pending', last_error: 'SPF not found' }],
    });
    const status = await new ScalewayTemDriver(creds, fetch).ensureDomain('example.com');
    expect(status.verified).toBe(false);
    expect(status.lastError).toBe('SPF not found');
  });
});

describe('ZeptoMail', () => {
  const creds: ProviderCredentials = { provider: 'zeptomail', token: 'zepto-token', region: HOST };

  it('keeps an EU account on the EU host — the host IS the data residency', async () => {
    const { fetch, calls } = stubFetch(200, { request_id: 'r1', data: [{ code: 'success' }] });
    const result = await new ZeptoMailDriver(creds, fetch).send(MESSAGE);

    expect(calls[0]!.url).toBe('https://api.zeptomail.eu/v1.1/email');
    expect(result).toEqual({ provider: 'zeptomail', messageId: 'r1', accepted: 1 });
  });

  it("uses Zoho's own authorization scheme, not Bearer", async () => {
    const { fetch, calls } = stubFetch(200, { request_id: 'r1' });
    await new ZeptoMailDriver(creds, fetch).send(MESSAGE);
    expect(header(calls[0]!, 'Authorization')).toBe('Zoho-enczapikey zepto-token');
  });

  it('nests recipients the way the API expects', async () => {
    const { fetch, calls } = stubFetch(200, { request_id: 'r1' });
    await new ZeptoMailDriver(creds, fetch).send({ ...MESSAGE, html: '<p>Hi</p>', reference: 'ref-9' });
    expect(body(calls[0]!)).toMatchObject({
      from: { address: 'noreply@example.com', name: 'Example' },
      to: [{ email_address: { address: 'user@example.net', name: 'User' } }],
      textbody: 'Follow the link.',
      htmlbody: '<p>Hi</p>',
      client_reference: 'ref-9',
    });
  });

  it('says plainly that domain verification happens in the console', async () => {
    const { fetch } = stubFetch(200, {});
    const status = await new ZeptoMailDriver(creds, fetch).ensureDomain('example.com');
    expect(status.verified).toBe(false);
    expect(status.lastError).toMatch(/console/i);
  });

  it('refuses to construct without a host rather than defaulting to one', () => {
    expect(() => new ZeptoMailDriver({ provider: 'zeptomail', token: 't' })).toThrow(/host/i);
    expect(() => new ZeptoMailDriver({ provider: 'zeptomail', token: 't', region: '  ' })).toThrow(/host/i);
  });

  it('accepts the host with a scheme or a trailing slash', async () => {
    const { fetch, calls } = stubFetch(200, { request_id: 'r1' });
    await new ZeptoMailDriver({ ...creds, region: 'https://api.zeptomail.in/' }, fetch).send(MESSAGE);
    expect(calls[0]!.url).toBe('https://api.zeptomail.in/v1.1/email');
  });
});

describe('failures', () => {
  it('maps 401 to an auth error and 4xx to a rejection, keeping the provider text', async () => {
    const auth = stubFetch(401, { message: 'invalid token' });
    await expect(
      new ZeptoMailDriver({ provider: 'zeptomail', token: 'bad', region: HOST }, auth.fetch).send(MESSAGE),
    ).rejects.toBeInstanceOf(MailAuthError);

    const rejected = stubFetch(422, { message: 'recipient blocklisted' });
    await expect(
      new ZeptoMailDriver({ provider: 'zeptomail', token: 't', region: HOST }, rejected.fetch).send(MESSAGE),
    ).rejects.toThrow(/blocklisted/);
  });

  it('refuses an empty message before spending a request on it', async () => {
    const { fetch, calls } = stubFetch(200, {});
    const driver = new ZeptoMailDriver({ provider: 'zeptomail', token: 't', region: HOST }, fetch);
    await expect(driver.send({ ...MESSAGE, text: undefined })).rejects.toBeInstanceOf(MailRejectedError);
    await expect(driver.send({ ...MESSAGE, to: [] })).rejects.toBeInstanceOf(MailRejectedError);
    expect(calls).toHaveLength(0);
  });

  it('refuses bulk on a provider whose terms forbid it, before it is ever sent', async () => {
    // Both built-in API providers are transactional-only by contract. Accepting
    // the send would work, right up until the suspension that also stops the
    // password resets.
    const zepto = stubFetch(200, {});
    const scaleway = stubFetch(200, { emails: [{ message_id: 'm1' }] });
    const bulk: SendRequest = { ...MESSAGE, scope: 'bulk' };

    for (const [driver, stub] of [
      [new ZeptoMailDriver({ provider: 'zeptomail', token: 't', region: HOST }, zepto.fetch), zepto],
      [
        new ScalewayTemDriver({ provider: 'scaleway-tem', token: 't', projectId: 'p' }, scaleway.fetch),
        scaleway,
      ],
    ] as const) {
      expect(driver.capabilities.bulk).toBe(false);
      await expect(driver.send(bulk)).rejects.toThrow(/does not carry bulk mail/);
      expect(stub.calls).toHaveLength(0);
    }
  });
});

describe('readiness over the wire', () => {
  const creds: ProviderCredentials = { provider: 'scaleway-tem', token: 't', projectId: 'proj' };

  it('reports a refusal instead of throwing it', async () => {
    // The most useful answer this call has to give is "your key is not
    // authorised for Transactional Email". An exception would turn that into a
    // stack trace at the top of an onboarding screen.
    const { fetch } = stubFetch(403, { message: 'insufficient permissions' });
    const readiness = await new ScalewayTemDriver(creds, fetch).readiness('example.com');
    expect(readiness.ready).toBe(false);
    expect(readiness.steps[0]).toMatchObject({ id: 'credential', reason: 'permission_denied' });
  });

  it('scopes the question to the project, which is most of "no domains"', async () => {
    const { fetch, calls } = stubFetch(200, { domains: [] });
    const readiness = await new ScalewayTemDriver(creds, fetch).readiness('example.com');
    expect(calls[0]?.url).toContain('project_id=proj');
    expect(readiness.steps.map((s) => s.id)).toEqual(['credential', 'domain']);
  });
});
