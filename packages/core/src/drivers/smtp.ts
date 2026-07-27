import { DomainStatus, RequiredRecord, SendRequest, SendResult } from '../types';
import { MailAuthError, MailError, MailRejectedError } from '../errors';
import { SmtpDelivery, SmtpMessage, SmtpTransport } from '../seams/smtp';
import { MailDriver, assertSendable } from './driver';

const PROVIDER = 'smtp' as const;

/** Where the caller's correlation id travels, so a bounce report still carries it. */
export const SMTP_REFERENCE_HEADER = 'X-Flui-Reference';

/**
 * What the relay's own documentation says to publish.
 *
 * Supplied rather than derived, because a relay has no API to ask and the two
 * values cannot be guessed: the SPF include is the operator's to read off the
 * relay's setup page, and the DKIM selector is issued with the key. A key
 * published under an invented selector never verifies and looks perfectly
 * correct while failing.
 */
export interface SmtpRelayAuthentication {
  /** Bare hostname from the relay's docs — `spf.mailgun.org`, not the whole record. */
  spfInclude?: string;
  /** Verbatim from the relay: the selector it issued and the key it issued. */
  dkim?: { selector: string; value: string };
}

/**
 * A relay reached over SMTP — the primitive that covers everyone who uses
 * neither Scaleway nor ZeptoMail, and the shape every self-hosted application
 * already understands.
 *
 * The protocol itself is behind `SmtpTransport`, so this class stays a
 * translation from `SendRequest` and core keeps its zero dependencies.
 */
export class SmtpDriver implements MailDriver {
  readonly id = PROVIDER;

  constructor(
    private readonly transport: SmtpTransport,
    private readonly authentication: SmtpRelayAuthentication = {},
  ) {}

  async send(req: SendRequest): Promise<SendResult> {
    assertSendable(req, PROVIDER);
    const message: SmtpMessage = {
      from: req.from,
      to: req.to,
      subject: req.subject,
      ...(req.text ? { text: req.text } : {}),
      ...(req.html ? { html: req.html } : {}),
      ...(req.replyTo ? { replyTo: req.replyTo } : {}),
      headers: {
        ...req.headers,
        ...(req.reference ? { [SMTP_REFERENCE_HEADER]: req.reference } : {}),
      },
    };

    let delivery: SmtpDelivery;
    try {
      delivery = await this.transport.send(message);
    } catch (error) {
      raiseSmtp(error);
    }
    return {
      provider: PROVIDER,
      messageId: delivery.messageId,
      accepted: delivery.accepted,
    };
  }

  /**
   * A relay authenticates the *connection*, not the domain: there is no
   * enrolment step, no queue to wait in and no API to ask — give it credentials
   * and it sends for whatever `From` you hand it. So `verified` is true and
   * means only that, while whether the mail actually authenticates is settled
   * in DNS alone and answered by `verifyRecords`.
   *
   * That is also why a relay with nothing declared yields no SPF or DKIM
   * requirement, and why `isDeliverable` then refuses to call it deliverable:
   * an unproven domain is not a verified one.
   */
  async ensureDomain(domain: string): Promise<DomainStatus> {
    const { spfInclude, dkim } = this.authentication;
    const records: RequiredRecord[] = [
      ...(spfInclude
        ? [{ purpose: 'spf' as const, kind: 'TXT' as const, name: domain, value: `v=spf1 include:${spfInclude} ~all` }]
        : []),
      ...(dkim
        ? [
            {
              purpose: 'dkim' as const,
              kind: 'TXT' as const,
              name: `${dkim.selector}._domainkey.${domain}`,
              value: dkim.value,
            },
          ]
        : []),
      {
        purpose: 'dmarc' as const,
        kind: 'TXT' as const,
        name: `_dmarc.${domain}`,
        value: `v=DMARC1; p=none; rua=mailto:postmaster@${domain}`,
      },
    ];
    return { domain, verified: true, records };
  }
}

/**
 * Turn whatever the transport threw into the same error family the API drivers
 * raise, so a caller branches on what went wrong rather than on how it was sent.
 *
 * `responseCode` is a best-effort read of the convention every SMTP client
 * follows — the server's own reply code. Authentication is checked first
 * because 530 and 535 are 5xx codes that a plain range test would file as a
 * rejected message, sending the operator to look at the recipient instead of at
 * the credentials.
 */
function raiseSmtp(error: unknown): never {
  if (error instanceof MailError) throw error;
  const err = error as { message?: string; code?: string; responseCode?: number };
  const detail = err?.message || 'The SMTP relay refused the message.';
  const code = err?.responseCode;

  if (err?.code === 'EAUTH' || code === 530 || code === 535) {
    throw new MailAuthError(detail, PROVIDER, code);
  }
  if (code !== undefined && code >= 500 && code < 600) {
    throw new MailRejectedError(detail, PROVIDER, code);
  }
  throw new MailError(detail, PROVIDER, code);
}
