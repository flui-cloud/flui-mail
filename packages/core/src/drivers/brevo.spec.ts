import { MailRejectedError } from '../errors';
import { BREVO_CUSTOM_HEADER, BrevoDriver } from './brevo';
import { recordsFor } from './brevo-records';
import { SendRequest } from '../types';

const CREDENTIALS = { provider: 'brevo' as const, token: 'xkeysib-secret' };

const MESSAGE: SendRequest = {
  from: { email: 'noreply@example.com', name: 'Example' },
  to: [{ email: 'user@example.net' }],
  subject: 'Reset your password',
  text: 'Follow the link.',
  html: '<p>Follow the link.</p>',
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
}

/** A fetch that answers from a routing table and records every call. */
function stubFetch(routes: Record<string, { status?: number; body?: unknown }>) {
  const calls: Call[] = [];
  const http = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    calls.push({
      url,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    });
    const key = `${method} ${url.replace('https://api.brevo.com/v3', '')}`;
    const route = routes[key];
    if (!route) throw new Error(`no stub for ${key}`);
    return new Response(JSON.stringify(route.body ?? {}), {
      status: route.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  return { http, calls };
}

describe('sending through Brevo', () => {
  it('authenticates with the api-key header and returns the message id', async () => {
    const { http, calls } = stubFetch({
      'POST /smtp/email': { status: 201, body: { messageId: '<m1@relay.brevo>' } },
    });
    const result = await new BrevoDriver(CREDENTIALS, http).send(MESSAGE);

    expect(calls[0]?.headers['api-key']).toBe('xkeysib-secret');
    expect(result).toEqual({ provider: 'brevo', messageId: '<m1@relay.brevo>', accepted: 1 });
  });

  it('carries the sender in the one header Brevo echoes, because its webhooks drop it', async () => {
    const { http, calls } = stubFetch({ 'POST /smtp/email': { body: { messageId: '<m@b>' } } });
    await new BrevoDriver(CREDENTIALS, http).send(MESSAGE);

    const headers = (calls[0]?.body?.['headers'] ?? {}) as Record<string, string>;
    expect(headers[BREVO_CUSTOM_HEADER]).toBe('noreply@example.com');
  });

  it("leaves a caller's own custom header alone rather than winning a silent argument", async () => {
    const { http, calls } = stubFetch({ 'POST /smtp/email': { body: { messageId: '<m@b>' } } });
    await new BrevoDriver(CREDENTIALS, http).send({
      ...MESSAGE,
      headers: { [BREVO_CUSTOM_HEADER]: 'their-own-correlation' },
    });

    const headers = (calls[0]?.body?.['headers'] ?? {}) as Record<string, string>;
    expect(headers[BREVO_CUSTOM_HEADER]).toBe('their-own-correlation');
  });

  it('is the one driver here that may carry a mailing list', async () => {
    const { http } = stubFetch({ 'POST /smtp/email': { body: { messageId: '<m@b>' } } });
    const driver = new BrevoDriver(CREDENTIALS, http);
    expect(driver.capabilities.bulk).toBe(true);
    await expect(driver.send({ ...MESSAGE, scope: 'bulk' })).resolves.toMatchObject({ accepted: 1 });
  });

  it("keeps Brevo's own words when it refuses", async () => {
    const { http } = stubFetch({
      'POST /smtp/email': { status: 400, body: { message: 'sender not valid' } },
    });
    await expect(new BrevoDriver(CREDENTIALS, http).send(MESSAGE)).rejects.toThrow(/sender not valid/);
    await expect(new BrevoDriver(CREDENTIALS, http).send(MESSAGE)).rejects.toBeInstanceOf(
      MailRejectedError,
    );
  });
});

describe('the domain', () => {
  const dnsRecords = {
    brevo_code: { host_name: '', type: 'TXT', value: 'brevo-code:abc', status: true },
    dkim_record: {
      host_name: 'mail._domainkey.',
      type: 'TXT',
      value: 'k=rsa; p=KEY',
      status: false,
    },
    dmarc_record: {
      host_name: '_dmarc',
      type: 'TXT',
      value: 'v=DMARC1; p=none;',
      status: false,
    },
  };

  it('turns relative host names into fully-qualified ones, trailing dot and all', () => {
    const records = recordsFor('example.com', { dns_records: dnsRecords });

    expect(records.map((r) => [r.purpose, r.name])).toEqual([
      ['verification', 'example.com'],
      ['dkim', 'mail._domainkey.example.com'],
      ['dmarc', '_dmarc.example.com'],
    ]);
  });

  it('does not repeat the subdomain Brevo has already named', () => {
    // Registering a subdomain, Brevo names records relative to the registrable
    // domain: `mail` and `_dmarc.mail` for mail.example.com. Concatenating
    // produces mail.mail.example.com — a name that writes into the zone without
    // complaint, resolves to nothing, and leaves the domain unverified for
    // ever while every message is refused for an unrelated-sounding reason.
    const records = recordsFor('mail.example.com', {
      dns_records: {
        brevo_code: { host_name: 'mail', type: 'TXT', value: 'brevo-code:abc', status: false },
        dmarc_record: { host_name: '_dmarc.mail', type: 'TXT', value: 'v=DMARC1;', status: false },
        dkim_record: {
          host_name: 'mail._domainkey.mail',
          type: 'TXT',
          value: 'k=rsa; p=KEY',
          status: false,
        },
      },
    });

    expect(records.map((r) => [r.purpose, r.name])).toEqual([
      ['verification', 'mail.example.com'],
      ['dkim', 'mail._domainkey.mail.example.com'],
      ['dmarc', '_dmarc.mail.example.com'],
    ]);
  });

  it('leaves a selector alone when its label only looks like the domain', () => {
    // `mail._domainkey` shares a label with mail.example.com and overlaps with
    // none of it: the DKIM record really does live one level further down.
    const records = recordsFor('mail.example.com', {
      dns_records: {
        dkim_record: {
          host_name: 'mail._domainkey',
          type: 'TXT',
          value: 'k=rsa; p=KEY',
          status: false,
        },
      },
    });

    expect(records[0]?.name).toBe('mail._domainkey.mail.example.com');
  });

  it('keeps a host name that is already fully qualified', () => {
    const records = recordsFor('mail.example.com', {
      dns_records: {
        brevo_code: {
          host_name: 'mail.example.com',
          type: 'TXT',
          value: 'brevo-code:abc',
          status: true,
        },
      },
    });

    expect(records[0]?.name).toBe('mail.example.com');
  });

  it('takes both CNAME halves of the DKIM key and ignores the null legacy one', () => {
    // Brevo's live shape, verbatim: `dkim_record` is still emitted and is
    // always null, the key itself arriving as a pair of CNAMEs. Honouring only
    // the legacy name publishes verification and DMARC, satisfies both, and the
    // domain is refused anyway for a missing DKIM nobody was asked to add.
    const records = recordsFor('mail.dawit.blog', {
      dns_records: {
        dkim_record: null as never,
        dkim1Record: {
          host_name: 'brevo1._domainkey',
          type: 'CNAME',
          value: 'b1.mail-dawit-blog.dkim.brevo.com',
          status: false,
        },
        dkim2Record: {
          host_name: 'brevo2._domainkey',
          type: 'CNAME',
          value: 'b2.mail-dawit-blog.dkim.brevo.com',
          status: false,
        },
        brevo_code: { host_name: 'mail', type: 'TXT', value: 'brevo-code:abc', status: true },
        dmarc_record: { host_name: '_dmarc.mail', type: 'TXT', value: 'v=DMARC1;', status: true },
      },
    });

    expect(records.map((r) => [r.purpose, r.kind, r.name])).toEqual([
      ['verification', 'TXT', 'mail.dawit.blog'],
      ['dkim', 'CNAME', 'brevo1._domainkey.mail.dawit.blog'],
      ['dkim', 'CNAME', 'brevo2._domainkey.mail.dawit.blog'],
      ['dmarc', 'TXT', '_dmarc.mail.dawit.blog'],
    ]);
  });

  it('asks for no SPF at all, which is why proof cannot demand one', () => {
    const records = recordsFor('example.com', { dns_records: dnsRecords });
    expect(records.some((r) => r.purpose === 'spf')).toBe(false);
  });

  it('reads before it creates, so the verification loop can call it repeatedly', async () => {
    const { http, calls } = stubFetch({
      'GET /senders/domains/example.com': {
        body: { id: 7, domain_name: 'example.com', authenticated: true, dns_records: dnsRecords },
      },
    });
    const status = await new BrevoDriver(CREDENTIALS, http).ensureDomain('example.com');

    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect(status.verified).toBe(true);
    expect(status.providerDomainId).toBe('7');
  });

  it('creates the domain only when Brevo has never seen it', async () => {
    const { http, calls } = stubFetch({
      'GET /senders/domains/new.example.com': { status: 404, body: { message: 'not found' } },
      'POST /senders/domains': {
        body: { id: 9, domain_name: 'new.example.com', dns_records: dnsRecords },
      },
    });
    const status = await new BrevoDriver(CREDENTIALS, http).ensureDomain('new.example.com');

    expect(calls[1]?.body).toEqual({ name: 'new.example.com' });
    expect(status.verified).toBe(false);
    expect(status.records).toHaveLength(3);
  });

  it('reports ownership alone as not ready, because it does not make DKIM pass', async () => {
    const { http } = stubFetch({
      'GET /senders/domains/example.com': {
        body: { id: 7, verified: true, authenticated: false, dns_records: dnsRecords },
      },
    });
    const status = await new BrevoDriver(CREDENTIALS, http).ensureDomain('example.com');
    expect(status.verified).toBe(false);
  });
});

describe('the webhook', () => {
  it('registers once and finds itself on the second call', async () => {
    const url = 'https://flui.example/api/v1/webhooks/mail/brevo';
    const { http, calls } = stubFetch({
      'GET /webhooks?type=transactional': { body: { webhooks: [] } },
      'POST /webhooks': { status: 201, body: { id: 41 } },
    });
    const driver = new BrevoDriver(CREDENTIALS, http);

    const first = await driver.ensureWebhook(url, 'shared-secret');
    expect(first).toEqual({ id: 41, created: true });
    expect(calls[1]?.body).toMatchObject({
      url,
      type: 'transactional',
      auth: { type: 'bearer', token: 'shared-secret' },
    });
    // `error` above all: it is how Brevo reports a message it took over the API
    // and then refused itself, and without it that failure arrives as silence.
    expect(calls[1]?.body?.['events']).toEqual(
      expect.arrayContaining(['hardBounce', 'spam', 'unsubscribed', 'delivered', 'error']),
    );

    // Brevo will happily create a second identical webhook, and two of them
    // means every event is recorded twice.
    const { http: again } = stubFetch({
      'GET /webhooks?type=transactional': { body: { webhooks: [{ id: 41, url }] } },
    });
    await expect(new BrevoDriver(CREDENTIALS, again).ensureWebhook(url, 'shared-secret')).resolves.toEqual(
      { id: 41, created: false },
    );
  });

  // Whichever status Brevo attaches to it. The documented part is the code;
  // a guard written for one number goes on failing the day it is another.
  it.each([400, 404])(
    'reads an empty collection out of the %i Brevo answers it with',
    async (status) => {
      const url = 'https://flui.example/api/v1/webhooks/mail/brevo';
      const { http } = stubFetch({
        'GET /webhooks?type=transactional': {
          status,
          body: { code: 'document_not_found', message: 'Webhook record does not exist' },
        },
        'POST /webhooks': { status: 201, body: { id: 7 } },
      });

      // An account with no webhook is the only account that needs one created,
      // so treating this as a failure breaks precisely the first connection.
      await expect(
        new BrevoDriver(CREDENTIALS, http).ensureWebhook(url, 'secret'),
      ).resolves.toEqual({ id: 7, created: true });
    },
  );

  it('still reports a real refusal, with the reason intact', async () => {
    const { http } = stubFetch({
      'GET /webhooks?type=transactional': {
        status: 403,
        body: { code: 'permission_denied', message: 'This key cannot manage webhooks' },
      },
    });

    // The body is read once to look for the code, so it has to be handed on —
    // otherwise every genuine failure arrives with an empty explanation.
    await expect(
      new BrevoDriver(CREDENTIALS, http).ensureWebhook('https://flui.example/hook', 'secret'),
    ).rejects.toThrow(/cannot manage webhooks/);
  });
});

describe('readiness', () => {
  it('stops at the credential, because nothing else can be true without it', async () => {
    const { http } = stubFetch({
      'GET /senders/domains': { status: 401, body: { message: 'Key not found' } },
    });
    const readiness = await new BrevoDriver(CREDENTIALS, http).readiness('example.com');

    expect(readiness.ready).toBe(false);
    expect(readiness.steps).toHaveLength(1);
    expect(readiness.steps[0]).toMatchObject({ id: 'credential', status: 'manual' });
  });

  it('calls an unregistered domain automatable, not broken', async () => {
    const { http } = stubFetch({
      'GET /senders/domains': { body: { domains: [{ domain: 'other.com' }] } },
    });
    const readiness = await new BrevoDriver(CREDENTIALS, http).readiness('example.com');

    expect(readiness.steps.map((s) => [s.id, s.status])).toEqual([
      ['credential', 'satisfied'],
      ['domain', 'automatable'],
      ['dns', 'automatable'],
    ]);
  });

  it('waits on the provider rather than calling it ready off our own DNS read', async () => {
    const { http } = stubFetch({
      'GET /senders/domains': { body: { domains: [{ domain: 'example.com' }] } },
      'GET /senders/domains/example.com': {
        body: {
          domain_name: 'example.com',
          authenticated: false,
          dns_records: RECORDS_ALL_SATISFIED,
        },
      },
    });
    const readiness = await new BrevoDriver(CREDENTIALS, http).readiness('example.com');

    expect(readiness.ready).toBe(false);
    expect(readiness.steps.find((s) => s.id === 'dns')?.status).toBe('satisfied');
    expect(readiness.steps.find((s) => s.id === 'verification')?.status).toBe('pending');
  });

  it('reads the domain on its own, because the list carries no records', async () => {
    // The list omits `dns_records`. Judging the zone from it makes every domain
    // look as though it were asked for nothing, so `dns` stays automatable and
    // `ready` stays false however complete the zone is — a sender that
    // authenticates and delivers, reported as unfinished for ever.
    const { http } = stubFetch({
      'GET /senders/domains': { body: { domains: [{ domain: 'example.com' }] } },
      'GET /senders/domains/example.com': {
        body: {
          domain_name: 'example.com',
          verified: true,
          authenticated: true,
          dns_records: RECORDS_ALL_SATISFIED,
        },
      },
    });
    const readiness = await new BrevoDriver(CREDENTIALS, http).readiness('example.com');

    expect(readiness.steps.map((s) => [s.id, s.status])).toEqual([
      ['credential', 'satisfied'],
      ['domain', 'satisfied'],
      ['dns', 'satisfied'],
      ['verification', 'satisfied'],
    ]);
    expect(readiness.ready).toBe(true);
  });
});

describe('the Domains list', () => {
  it('reports a domain at all, which is what made the page blank', async () => {
    // Without this method the host has nothing to show for Brevo, so a domain
    // that is registered, authenticated and delivering appears nowhere — and
    // the page is a lone Publish button above an empty list.
    const { http } = stubFetch({
      'GET /senders/domains': { body: { domains: [{ domain: 'mail.example.com' }] } },
      'GET /senders/domains/mail.example.com': {
        body: {
          domain_name: 'mail.example.com',
          authenticated: true,
          dns_records: RECORDS_ALL_SATISFIED,
        },
      },
    });

    expect(await new BrevoDriver(CREDENTIALS, http).domains()).toEqual([
      { domain: 'mail.example.com', dkim: 'ok', dmarc: 'ok', verified: true },
    ]);
  });

  it('leaves SPF out entirely rather than calling it missing', async () => {
    // Brevo asks for no SPF. A failing SPF mark on a domain it authenticates
    // teaches people that the marks on this page can be ignored.
    const { http } = stubFetch({
      'GET /senders/domains': { body: { domains: [{ domain: 'mail.example.com' }] } },
      'GET /senders/domains/mail.example.com': {
        body: { domain_name: 'mail.example.com', dns_records: RECORDS_ALL_SATISFIED },
      },
    });
    const [proofs] = await new BrevoDriver(CREDENTIALS, http).domains();

    expect(proofs).not.toHaveProperty('spf');
  });

  it('calls a record the provider has not accepted pending, not missing', async () => {
    // The record may be published and simply not re-read yet. "Missing" reads
    // as "add this record" and sends the operator to edit a correct zone.
    const { http } = stubFetch({
      'GET /senders/domains': { body: { domains: [{ domain: 'mail.example.com' }] } },
      'GET /senders/domains/mail.example.com': {
        body: {
          domain_name: 'mail.example.com',
          dns_records: {
            ...RECORDS_ALL_SATISFIED,
            dkim2Record: {
              host_name: 'brevo2._domainkey',
              type: 'CNAME',
              value: 'b2.x',
              status: false,
            },
          },
        },
      },
    });
    const [proofs] = await new BrevoDriver(CREDENTIALS, http).domains();

    // One half of the pair unaccepted is the whole key unaccepted.
    expect(proofs?.dkim).toBe('pending');
  });
});

const RECORDS_ALL_SATISFIED = {
  brevo_code: { host_name: '', type: 'TXT', value: 'v', status: true },
  dkim1Record: { host_name: 'brevo1._domainkey', type: 'CNAME', value: 'b1.x', status: true },
  dkim2Record: { host_name: 'brevo2._domainkey', type: 'CNAME', value: 'b2.x', status: true },
  dmarc_record: { host_name: '_dmarc', type: 'TXT', value: 'v', status: true },
};
