import { MailAuthError, MailError, MailRejectedError } from '../errors';
import { SmtpDelivery, SmtpMessage, SmtpTransport } from '../seams/smtp';
import { SendRequest } from '../types';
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

const ok: SmtpDelivery = { messageId: '<abc@relay>', accepted: 1 };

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
    expect(result).toEqual({ provider: 'smtp', messageId: '<abc@relay>', accepted: 1 });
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
