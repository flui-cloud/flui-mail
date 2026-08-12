import {
  DomainStatus,
  MailCapabilities,
  MailObservability,
  SendRequest,
  SendResult,
} from '../types';
import { MailError } from '../errors';
import { ProviderCredentials } from '../seams/credentials';
import { FetchLike, MailDriver, assertSendable, raiseHttp } from './driver';

/**
 * Zoho ZeptoMail.
 *
 * Two things about this provider drive the code below.
 *
 * **The host is the data residency.** `api.zeptomail.eu` is not a mirror of
 * `api.zeptomail.com` — Zoho hosts an account's data in the region it was
 * registered in, and the regional API host is that region. Defaulting it would
 * route an EU account through the US on a missing field, so the driver refuses
 * to construct without one: a compliance mistake must not be reachable by
 * omission.
 *
 * **It is transactional only.** Zoho states plainly that bulk and promotional
 * sending is not supported; this driver is for password resets and
 * notifications, and a newsletter belongs somewhere else.
 */
const PROVIDER = 'zeptomail' as const;

/** The hosts Zoho publishes, one per data-residency region. */
export const ZEPTOMAIL_HOSTS = {
  eu: 'api.zeptomail.eu',
  com: 'api.zeptomail.com',
  in: 'api.zeptomail.in',
  au: 'api.zeptomail.com.au',
  ca: 'api.zeptomail.ca',
} as const;

export class ZeptoMailDriver implements MailDriver {
  readonly id = PROVIDER;
  /** Zoho's terms: transactional only. A newsletter belongs somewhere else. */
  readonly capabilities: MailCapabilities = { transactional: true, bulk: false };

  /**
   * Zoho pushes bounces and feedback-loop reports to a webhook, and nothing
   * else reaches us: there is no delivery notification in the list of events a
   * webhook can subscribe to, and no pull API for message logs that Zoho
   * documents in its API reference. So a message that is not reported as
   * failed is a message that was accepted — which is a weaker statement than
   * "delivered" and must not be displayed as one.
   */
  readonly observability: MailObservability = {
    channel: 'webhook',
    reports: ['sent', 'deferred', 'bounced', 'complained'],
    limitation:
      'ZeptoMail reports bounces and spam complaints, but never confirms delivery — ' +
      'a message with no failure was accepted by ZeptoMail, not necessarily received.',
  };
  private readonly host: string;

  constructor(
    private readonly credentials: ProviderCredentials,
    private readonly http: FetchLike = fetch,
  ) {
    const host = credentials.region?.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
    if (!host) {
      throw new MailError(
        `ZeptoMail needs its regional API host, which is also where the account's data resides: ` +
          `one of ${Object.values(ZEPTOMAIL_HOSTS).join(', ')}.`,
        PROVIDER,
      );
    }
    this.host = host;
  }

  async send(req: SendRequest): Promise<SendResult> {
    assertSendable(req, PROVIDER, this.capabilities);
    const body = {
      from: { address: req.from.email, ...(req.from.name ? { name: req.from.name } : {}) },
      to: req.to.map((t) => ({
        email_address: { address: t.email, ...(t.name ? { name: t.name } : {}) },
      })),
      subject: req.subject,
      ...(req.html ? { htmlbody: req.html } : {}),
      ...(req.text ? { textbody: req.text } : {}),
      ...(req.replyTo
        ? { reply_to: [{ address: req.replyTo.email, ...(req.replyTo.name ? { name: req.replyTo.name } : {}) }] }
        : {}),
      ...(req.reference ? { client_reference: req.reference } : {}),
    };

    const res = await this.http(`https://${this.host}/v1.1/email`, {
      method: 'POST',
      headers: {
        // Zoho's own scheme name, not a Bearer token: the prefix is part of it.
        Authorization: `Zoho-enczapikey ${this.credentials.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) await raiseHttp(res, PROVIDER);

    const payload = (await res.json()) as { request_id?: string; data?: unknown[] };
    return {
      provider: PROVIDER,
      // ZeptoMail returns a request id for the call, not an id per message.
      messageId: payload.request_id ?? null,
      accepted: payload.data?.length ?? req.to.length,
    };
  }

  /**
   * ZeptoMail verifies domains in its console, and the send-mail token is not
   * authorised for the domain-administration API — so this reports what has to
   * be done rather than pretending it can do it.
   *
   * Saying so is the honest answer: a driver that silently returned "verified"
   * would turn a setup step into a delivery failure discovered much later.
   */
  async ensureDomain(domain: string): Promise<DomainStatus> {
    return {
      domain,
      verified: false,
      records: [],
      lastError:
        `ZeptoMail verifies sending domains in its own console. Add ${domain} there, ` +
        `publish the SPF and DKIM records it shows, then send a test message.`,
    };
  }
}
