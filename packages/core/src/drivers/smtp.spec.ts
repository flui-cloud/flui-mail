import { MailAuthError, MailError, MailRejectedError } from '../errors';
import { suppressionFrom } from '../deliverability/suppressions';
import { SmtpDelivery, SmtpMessage, SmtpTransport } from '../seams/smtp';
import { DeliveryEvent, SendRequest, rateIsMeaningful } from '../types';
import { SMTP_REFERENCE_HEADER, SmtpDriver } from './smtp';

const MESSAGE: SendRequest = {
  from: { email: 'noreply@example.com', name: 'Example' },
  to: [{ email: 'user@example.net' }],
  subject: 'Reset your password',
  text: 'Follow the link.',
};

/** A transport that records the envelope and answers with what we tell it to. */
function stubTransport(answer: SmtpDelivery | Error): { transport: SmtpTransport; sent: SmtpMessage[] } {
  const sent: SmtpMessage[] = [];
  const transport: SmtpTransport = {
    async send(message) {
      sent.push(message);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { transport, sent };
}

const ok: SmtpDelivery = { messageId: '<abc@relay>', accepted: ['user@example.net'] };

describe('the SMTP driver', () => {
  it('hands the transport a complete envelope, with the reference as a header', async () => {
    const { transport, sent } = stubTransport(ok);
    const result = await new SmtpDriver(transport).send({
      ...MESSAGE,
      replyTo: { email: 'help@example.com' },
      headers: { 'X-App': 'nextcloud' },
      reference: 'ref-9',
    });

    expect(sent[0]).toEqual({
      from: { email: 'noreply@example.com', name: 'Example' },
      to: [{ email: 'user@example.net' }],
      subject: 'Reset your password',
      text: 'Follow the link.',
      replyTo: { email: 'help@example.com' },
      headers: { 'X-App': 'nextcloud', [SMTP_REFERENCE_HEADER]: 'ref-9' },
    });
    expect(result).toMatchObject({ provider: 'smtp', messageId: '<abc@relay>', accepted: 1 });
  });

  it('always gives the transport a headers object, so an adapter never has to guess', async () => {
    const { transport, sent } = stubTransport(ok);
    await new SmtpDriver(transport).send(MESSAGE);
    expect(sent[0]?.headers).toEqual({});
  });

  it('refuses an empty message before opening a connection', async () => {
    const { transport, sent } = stubTransport(ok);
    await expect(new SmtpDriver(transport).send({ ...MESSAGE, text: undefined })).rejects.toBeInstanceOf(
      MailRejectedError,
    );
    expect(sent).toHaveLength(0);
  });
});

describe('what the relay refused', () => {
  const failing = (error: Partial<{ message: string; code: string; responseCode: number }>) =>
    new SmtpDriver(stubTransport(Object.assign(new Error(error.message ?? 'nope'), error)).transport);

  it('reads 530 and 535 as credentials, not as a bad recipient', async () => {
    await expect(failing({ responseCode: 535, message: 'auth failed' }).send(MESSAGE)).rejects.toBeInstanceOf(
      MailAuthError,
    );
    await expect(failing({ code: 'EAUTH', message: 'no auth' }).send(MESSAGE)).rejects.toBeInstanceOf(MailAuthError);
  });

  it('keeps the relay text and separates a refusal from an outage', async () => {
    await expect(
      failing({ responseCode: 550, message: '550 5.1.1 user unknown' }).send(MESSAGE),
    ).rejects.toThrow(/user unknown/);
    await expect(failing({ responseCode: 550 }).send(MESSAGE)).rejects.toBeInstanceOf(MailRejectedError);

    const outage = failing({ code: 'ECONNECTION', message: 'connect ECONNREFUSED' });
    await expect(outage.send(MESSAGE)).rejects.toBeInstanceOf(MailError);
    await expect(outage.send(MESSAGE)).rejects.not.toBeInstanceOf(MailRejectedError);
  });
});

describe('the domain, for a relay that has no notion of one', () => {
  it('publishes what the operator declared and never invents a selector', async () => {
    const { transport } = stubTransport(ok);
    const driver = new SmtpDriver(transport, {
      spfInclude: 'spf.relay.example',
      dkim: { selector: 'mail2024', value: 'v=DKIM1; k=rsa; p=KEY' },
    });
    const status = await driver.ensureDomain('example.com');

    expect(status.verified).toBe(true);
    expect(status.records.find((r) => r.purpose === 'spf')?.value).toBe('v=spf1 include:spf.relay.example ~all');
    expect(status.records.find((r) => r.purpose === 'dkim')?.name).toBe('mail2024._domainkey.example.com');
    expect(status.records.find((r) => r.purpose === 'dmarc')?.value).toContain('p=none');
  });

  it('demands nothing it was not told, rather than guessing', async () => {
    const { transport } = stubTransport(ok);
    const status = await new SmtpDriver(transport).ensureDomain('example.com');
    expect(status.records.map((r) => r.purpose)).toEqual(['dmarc']);
  });
});

describe('the only outcomes a relay will ever report', () => {
  const twoRecipients: SendRequest = {
    ...MESSAGE,
    to: [{ email: 'good@example.net' }, { email: 'gone@example.net' }],
  };

  it('turns every accepted address into a sent event carrying the grouping axis', async () => {
    const { transport } = stubTransport({ messageId: '<m1@relay>', accepted: ['good@example.net'] });
    const result = await new SmtpDriver(transport).send(MESSAGE);

    expect(result.events).toEqual([
      expect.objectContaining({
        kind: 'sent',
        provider: 'smtp',
        messageId: '<m1@relay>',
        recipient: 'good@example.net',
        // An application is recognised by the address it sends from, so an
        // event without `from` is invisible to every screen that groups.
        from: 'noreply@example.com',
        subject: 'Reset your password',
      }),
    ]);
  });

  it('keeps a partial refusal, which the old count threw away', async () => {
    const { transport } = stubTransport({
      messageId: '<m2@relay>',
      accepted: ['good@example.net'],
      rejected: [{ recipient: 'gone@example.net', code: 550, reason: '5.1.1 user unknown' }],
    });
    const result = await new SmtpDriver(transport).send(twoRecipients);

    expect(result.accepted).toBe(1);
    expect(result.events?.map((e) => [e.kind, e.recipient])).toEqual([
      ['sent', 'good@example.net'],
      ['bounced', 'gone@example.net'],
    ]);
  });

  it('suppresses a 5xx address and refuses to suppress a 4xx one', async () => {
    const permanent = suppressionFrom(
      await eventFor({ recipient: 'gone@example.net', code: 550, reason: 'user unknown' }),
    );
    expect(permanent).toMatchObject({ reason: 'bounce', scope: 'all' });

    // A full mailbox is not a dead address. Suppressing it loses a real person.
    const temporary = await eventFor({ recipient: 'full@example.net', code: 452, reason: 'mailbox full' });
    expect(temporary.kind).toBe('deferred');
    expect(suppressionFrom(temporary)).toBeNull();
  });

  it('records an unexplained refusal without letting it suppress anyone', async () => {
    const event = await eventFor({ recipient: 'mystery@example.net' });
    expect(event.kind).toBe('bounced');
    expect(event.code).toBeUndefined();
    // Recorded so the operator can see it; not acted on, because "we refused it
    // and will not say why" is not evidence that the address is dead.
    expect(suppressionFrom(event)).toBeNull();
  });

  it('emits nothing when the relay named no message, rather than inventing a key', async () => {
    const { transport } = stubTransport({ messageId: null, accepted: ['good@example.net'] });
    const result = await new SmtpDriver(transport).send(MESSAGE);
    expect(result.events).toEqual([]);
  });

  it('declares bounces partial, because half of them never come back here', () => {
    const { transport } = stubTransport(ok);
    const { observability } = new SmtpDriver(transport);

    expect(observability.channel).toBe('none');
    expect(observability.reports).not.toContain('delivered');
    expect(observability.partial).toContain('bounced');
    expect(rateIsMeaningful(observability, 'bounced')).toBe(false);
  });
});

/** One rejected recipient, run through the driver, so the test reads the real mapping. */
async function eventFor(verdict: {
  recipient: string;
  code?: number;
  reason?: string;
}): Promise<DeliveryEvent> {
  const transport: SmtpTransport = {
    async send() {
      return { messageId: '<x@relay>', accepted: [], rejected: [verdict] };
    },
  };
  const result = await new SmtpDriver(transport).send({
    ...MESSAGE,
    to: [{ email: verdict.recipient }],
  });
  const event = result.events?.[0];
  if (!event) throw new Error('the driver reported no event for a rejected recipient');
  return event;
}

describe('what the relay may carry', () => {
  it('refuses bulk until the operator says the relay allows it', async () => {
    // Not knowable from here: the same code reaches a relay that welcomes
    // newsletters and one whose terms forbid them.
    const { transport, sent } = stubTransport({ messageId: '<a@b>', accepted: ['user@example.net'] });
    const guessing = new SmtpDriver(transport);
    expect(guessing.capabilities.bulk).toBe(false);
    await expect(guessing.send({ ...MESSAGE, scope: 'bulk' })).rejects.toThrow(/does not carry bulk/);
    expect(sent).toHaveLength(0);

    const declared = new SmtpDriver(transport, {}, { bulk: true });
    await expect(declared.send({ ...MESSAGE, scope: 'bulk' })).resolves.toMatchObject({ accepted: 1 });
    expect(sent).toHaveLength(1);
  });
});
