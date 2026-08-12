import { suppressionFrom } from '../deliverability/suppressions';
import { brevoEvents } from './brevo-webhook';
import { zeptoMailEvents } from './zeptomail-webhook';
import {
  ZEPTOMAIL_SIGNATURE_HEADER,
  bearerToken,
  hmacSha256Hex,
  secretsMatch,
  verifyZeptoMailSignature,
} from './webhook-auth';

const BREVO_BOUNCE = {
  event: 'hard_bounce',
  email: 'gone@example.net',
  'message-id': '<201798300811.5787683@relay.domain.com>',
  subject: 'My first Transactional',
  ts_event: 1604933654,
  reason: 'server is down',
  'X-Mailin-custom': 'noreply@example.com',
};

describe('Brevo webhooks', () => {
  it('recovers the sender from the header, because the payload has none', () => {
    const [event] = brevoEvents(BREVO_BOUNCE);

    expect(event).toMatchObject({
      kind: 'bounced',
      provider: 'brevo',
      messageId: '<201798300811.5787683@relay.domain.com>',
      recipient: 'gone@example.net',
      from: 'noreply@example.com',
      subject: 'My first Transactional',
      reason: 'server is down',
      at: '2020-11-09T14:54:14.000Z',
    });
  });

  it('suppresses a hard bounce that arrives with no SMTP code at all', () => {
    const [event] = brevoEvents(BREVO_BOUNCE);

    // Brevo never sends a code. Without the provider's own permanence verdict
    // this would classify as unexplained and the dead address would stay live.
    expect(event?.code).toBeUndefined();
    expect(event?.permanent).toBe(true);
    expect(suppressionFrom(event!)).toMatchObject({ reason: 'bounce', scope: 'all' });
  });

  it('refuses to suppress a soft bounce', () => {
    const [event] = brevoEvents({ ...BREVO_BOUNCE, event: 'soft_bounce' });

    expect(event?.kind).toBe('deferred');
    expect(event?.permanent).toBe(false);
    expect(suppressionFrom(event!)).toBeNull();
  });

  it('accepts both spellings, because subscribing and receiving disagree', () => {
    // Registered as `hardBounce`, delivered as `hard_bounce`.
    expect(brevoEvents({ ...BREVO_BOUNCE, event: 'hardBounce' })[0]?.kind).toBe('bounced');
    expect(brevoEvents({ ...BREVO_BOUNCE, event: 'hard_bounce' })[0]?.kind).toBe('bounced');
  });

  it('separates a complaint from an unsubscribe by how far each reaches', () => {
    const complaint = brevoEvents({ ...BREVO_BOUNCE, event: 'spam' })[0]!;
    const optOut = brevoEvents({ ...BREVO_BOUNCE, event: 'unsubscribed' })[0]!;

    // Someone who left a mailing list still gets their password reset.
    expect(suppressionFrom(complaint)).toMatchObject({ reason: 'complaint', scope: 'all' });
    expect(suppressionFrom(optOut)).toMatchObject({ reason: 'unsubscribe', scope: 'bulk' });
  });

  it('handles a batch, which is a setting someone can turn on without telling us', () => {
    const events = brevoEvents([BREVO_BOUNCE, { ...BREVO_BOUNCE, event: 'delivered' }]);
    expect(events.map((e) => e.kind)).toEqual(['bounced', 'delivered']);
  });

  it('drops anything it cannot key or act on, rather than storing half a row', () => {
    expect(brevoEvents({ ...BREVO_BOUNCE, 'message-id': undefined })).toEqual([]);
    expect(brevoEvents({ ...BREVO_BOUNCE, email: undefined })).toEqual([]);
    expect(brevoEvents({ ...BREVO_BOUNCE, event: 'opened' })).toEqual([]);
    expect(brevoEvents(null)).toEqual([]);
  });

  it('leaves the sender out when the header carries something that is not an address', () => {
    const [event] = brevoEvents({ ...BREVO_BOUNCE, 'X-Mailin-custom': 'order-4711' });
    expect(event?.from).toBeUndefined();
  });
});

describe('ZeptoMail webhooks', () => {
  const payload = {
    event_name: 'email_hardbounce',
    webhook_request_id: 'wh-1',
    event_message: {
      email_info: {
        email_reference: 'ref-42',
        subject: 'Reset your password',
        from: { address: 'noreply@example.com', name: 'Example' },
        to: [{ email_address: { address: 'gone@example.net' } }],
        processed_time: '2026-08-11T09:00:00Z',
      },
      event_data: [
        {
          details: {
            reason: 'Invalid recipient',
            diagnostic_message: '550 5.1.1 user unknown',
            time: '2026-08-11T09:05:00Z',
          },
        },
      ],
    },
  };

  it('reads the documented nesting, sender included', () => {
    const [event] = zeptoMailEvents(payload);

    expect(event).toMatchObject({
      kind: 'bounced',
      provider: 'zeptomail',
      messageId: 'ref-42',
      recipient: 'gone@example.net',
      // Unlike Brevo, Zoho does send this — no header trick needed.
      from: 'noreply@example.com',
      subject: 'Reset your password',
      reason: 'Invalid recipient',
      permanent: true,
      at: '2026-08-11T09:05:00.000Z',
    });
    expect(suppressionFrom(event!)).toMatchObject({ reason: 'bounce', scope: 'all' });
  });

  it('treats a soft bounce as temporary', () => {
    const [event] = zeptoMailEvents({ ...payload, event_name: 'email_softbounce' });
    expect(event?.kind).toBe('deferred');
    expect(suppressionFrom(event!)).toBeNull();
  });

  it('maps the feedback loop to a complaint, which is the reach that matters', () => {
    const [event] = zeptoMailEvents({ ...payload, event_name: 'fbl' });
    expect(suppressionFrom(event!)).toMatchObject({ reason: 'complaint', scope: 'all' });
  });

  it('returns nothing when it cannot find a recipient, rather than half an event', () => {
    const nested = payload.event_message;
    expect(
      zeptoMailEvents({
        ...payload,
        event_message: { ...nested, email_info: { ...nested.email_info, to: [] } },
      }),
    ).toEqual([]);
    expect(zeptoMailEvents({ event_name: 'unknown_thing' })).toEqual([]);
  });
});

describe('proving the call came from the provider', () => {
  it('compares secrets without letting length or position leak through timing', () => {
    expect(secretsMatch('abc123', 'abc123')).toBe(true);
    expect(secretsMatch('abc124', 'abc123')).toBe(false);
    expect(secretsMatch('abc12', 'abc123')).toBe(false);
    expect(secretsMatch(undefined, 'abc123')).toBe(false);
  });

  it('reads the token out of either header Brevo can be configured to send', () => {
    expect(bearerToken({ authorization: 'Bearer s3cret' })).toBe('s3cret');
    expect(bearerToken({ Authorization: 'bearer s3cret' })).toBe('s3cret');
    expect(bearerToken({ 'x-flui-webhook-token': 's3cret' })).toBe('s3cret');
    expect(bearerToken({})).toBeUndefined();
  });

  describe("ZeptoMail's signature", () => {
    const key = 'signing-key';
    const rawBody = '{"event_name":"email_hardbounce","b":2}';
    const now = 1_754_900_000_000;

    const sign = async (body: string, ts = now) =>
      `ts=${ts};s=${await hmacSha256Hex(key, `${ts}${body}`)};s-algorithm=HmacSHA256`;

    it('accepts a signature over the exact bytes that arrived', async () => {
      const header = await sign(rawBody);
      await expect(verifyZeptoMailSignature(header, rawBody, key, { now })).resolves.toEqual({
        valid: true,
      });
    });

    it('fails when the body is re-serialised, which is the classic false negative', async () => {
      const header = await sign(rawBody);
      // Same object, different bytes: key order and spacing are not preserved.
      const reserialised = JSON.stringify(JSON.parse(rawBody), null, 2);
      await expect(
        verifyZeptoMailSignature(header, reserialised, key, { now }),
      ).resolves.toMatchObject({ valid: false, reason: 'signature_mismatch' });
    });

    it('refuses a replay, because replaying a bounce suppresses a recovered address', async () => {
      const header = await sign(rawBody, now - 30 * 60 * 1000);
      await expect(verifyZeptoMailSignature(header, rawBody, key, { now })).resolves.toMatchObject({
        valid: false,
        reason: 'stale_timestamp',
      });
    });

    it('refuses a missing, malformed or differently-signed header', async () => {
      await expect(verifyZeptoMailSignature(undefined, rawBody, key, { now })).resolves.toMatchObject({
        valid: false,
        reason: 'no_signature',
      });
      await expect(verifyZeptoMailSignature('garbage', rawBody, key, { now })).resolves.toMatchObject({
        valid: false,
        reason: 'malformed_signature',
      });
      await expect(
        verifyZeptoMailSignature(`ts=${now};s=aa;s-algorithm=Md5`, rawBody, key, { now }),
      ).resolves.toMatchObject({ valid: false, reason: 'unsupported_algorithm:md5' });
    });

    it('names the header Zoho actually sends', () => {
      expect(ZEPTOMAIL_SIGNATURE_HEADER).toBe('producer-signature');
    });
  });
});
