import {
  DeliveryEvent,
  DomainStatus,
  MailCapabilities,
  MailObservability,
  RequiredRecord,
  SendRequest,
  SendResult,
} from '../types';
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
 * translation from `SendRequest` and the package index stays free of anything a
 * browser bundle cannot load.
 */
export class SmtpDriver implements MailDriver {
  readonly id = PROVIDER;
  readonly capabilities: MailCapabilities;

  /**
   * A relay tells you one thing and never speaks again.
   *
   * At `RCPT TO` it accepts or refuses each address to your face, and that is
   * the whole conversation. Whether the message then reached anyone is known
   * only to the relay, which has no way to tell you; a failure discovered
   * afterwards comes back as a *message* addressed to the return path, which
   * this package has no mailbox to read.
   *
   * So `bounced` is declared as partial rather than absent, and the difference
   * is the honest one: some dead addresses announce themselves immediately and
   * do reach the do-not-send list, and the rest never will. Claiming either
   * "we see bounces" or "we see none" would be wrong in a way that costs an
   * operator either a false sense of hygiene or a feature they actually have.
   */
  readonly observability: MailObservability = {
    channel: 'none',
    reports: ['sent', 'deferred', 'bounced'],
    partial: ['deferred', 'bounced'],
    limitation:
      'A relay reports only the addresses it refuses at handover. Delivery is never ' +
      'confirmed, and failures discovered later arrive as bounce messages at the return ' +
      'address, which Flui does not read.',
  };

  constructor(
    private readonly transport: SmtpTransport,
    private readonly authentication: SmtpRelayAuthentication = {},
    capabilities: Partial<MailCapabilities> = {},
  ) {
    // Whether this relay may carry bulk is a property of the relay, not of the
    // protocol — the same code reaches a provider that welcomes newsletters and
    // one whose terms forbid them. So it is the operator's to declare, and the
    // default is the direction whose failure is visible: refusing bulk asks a
    // question, allowing it by default answers one nobody was asked.
    this.capabilities = { transactional: true, bulk: false, ...capabilities };
  }

  async send(req: SendRequest): Promise<SendResult> {
    assertSendable(req, PROVIDER, this.capabilities);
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
      accepted: delivery.accepted.length,
      events: submissionEvents(delivery, req),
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
 * Turn the relay's answer into events, because for this driver there will be
 * no second answer.
 *
 * Two judgements are encoded here. A refusal with a 4xx code is `deferred`,
 * not `bounced`: 4xx is "not now", and treating it as permanent would suppress
 * someone whose mailbox was merely full. A refusal with **no** code stays
 * `bounced` but carries no code onward, which is what keeps it out of the
 * do-not-send list — `classifyFailure` calls an unexplained failure unknown,
 * and suppressing on unknown is how a working address is lost for good.
 *
 * No message id means no events: the store keys on it, and inventing one would
 * make every send look like a distinct message that can never be updated.
 */
function submissionEvents(delivery: SmtpDelivery, req: SendRequest): DeliveryEvent[] {
  if (!delivery.messageId) return [];
  const at = new Date().toISOString();
  const common = {
    provider: PROVIDER,
    messageId: delivery.messageId,
    from: req.from.email,
    subject: req.subject,
    at,
  };
  return [
    ...delivery.accepted.map((recipient) => ({ ...common, kind: 'sent' as const, recipient })),
    ...(delivery.rejected ?? []).map((verdict) => ({
      ...common,
      kind: transient(verdict.code) ? ('deferred' as const) : ('bounced' as const),
      recipient: verdict.recipient,
      ...(verdict.code === undefined ? {} : { code: verdict.code }),
      ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
    })),
  ];
}

function transient(code: number | undefined): boolean {
  return code !== undefined && code >= 400 && code < 500;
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
