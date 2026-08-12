import {
  AuthenticationAttempt,
  DomainStatus,
  MailCapabilities,
  MailObservability,
  MailReadiness,
  MailReadinessStep,
  SendRequest,
  SendResult,
} from '../types';
import { ProviderCredentials } from '../seams/credentials';
import type { MailDomainProofs } from '../console/contract';
import { FetchLike, MailDriver, assertSendable, raiseHttp } from './driver';
import {
  BrevoDomain,
  nameOf,
  recordKeysFrom,
  recordsFor,
  verdictFor,
} from './brevo-records';

const PROVIDER = 'brevo' as const;

const BASE = 'https://api.brevo.com/v3';

/**
 * The header Brevo echoes back on every webhook.
 *
 * It exists here for one reason: **Brevo's webhook payload has no sender
 * address.** `DeliveryEvent.from` is the axis this whole control plane groups
 * by — an application is recognised by the address it sends from — so without
 * a way to carry it, every Brevo event would arrive unattributable and the
 * senders table would be permanently empty.
 *
 * Brevo offers exactly one field it returns verbatim, `X-Mailin-custom`, so
 * that is where the envelope sender rides. A caller who sets the header itself
 * keeps it: its own correlation is more important to it than our grouping, and
 * silently overwriting a caller's header to win an argument it does not know
 * it is having is worse than losing the axis for those messages.
 */
export const BREVO_CUSTOM_HEADER = 'X-Mailin-custom';

interface BrevoWebhook {
  id: number;
  url: string;
  type?: string;
}

/**
 * Brevo — the only driver here that may carry a mailing list.
 *
 * Three things make it the best-instrumented of the set, and they are the
 * reasons to reach for it rather than preferences:
 *
 * - **The DKIM selector is declared, never guessed.** `dns_records` returns the
 *   exact host name Brevo issued the key under. A selector that is invented
 *   looks perfectly correct in a zone file and never verifies.
 * - **It publishes no SPF requirement at all** — verification, DKIM and DMARC
 *   only. Anything demanding SPF as proof would call a healthy Brevo domain
 *   broken forever, which is why `isDeliverable` asks for *an* authenticating
 *   record rather than for SPF specifically.
 * - **Webhooks are created over the API**, so connecting an account never sends
 *   an operator to a console to paste a URL.
 *
 * One uncertainty is deliberately left unresolved rather than papered over:
 * Brevo documents `htmlContent` as required when no template is used, so a
 * text-only message may be refused. This driver sends exactly what it was
 * given and lets Brevo's own words explain the refusal — wrapping the text in
 * invented HTML to dodge the error would change the message the caller wrote.
 */
export class BrevoDriver implements MailDriver {
  readonly id = PROVIDER;

  /**
   * The one driver here whose terms allow both. That does *not* mean one Brevo
   * account should carry both: bulk and transactional must not share an
   * account, a credential or a sending domain, or a suspension caused by a
   * newsletter takes the password resets with it. That separation is the
   * host's to enforce over connections; this flag only says what is permitted.
   */
  readonly capabilities: MailCapabilities = { transactional: true, bulk: true };

  /**
   * Push, and complete. Brevo's transactional webhook covers the whole
   * vocabulary including complaints (`spam`) and `unsubscribed`, which is what
   * makes it the only provider here that can feed a bulk suppression list
   * properly.
   *
   * No SMTP code ever arrives — Brevo sends `reason` as prose — so permanence
   * is decided from the event name rather than from a number.
   */
  readonly observability: MailObservability = {
    channel: 'webhook',
    reports: ['queued', 'sent', 'delivered', 'deferred', 'bounced', 'complained', 'unsubscribed'],
  };

  constructor(
    private readonly credentials: ProviderCredentials,
    private readonly http: FetchLike = fetch,
  ) {}

  async send(req: SendRequest): Promise<SendResult> {
    assertSendable(req, PROVIDER, this.capabilities);

    const headers = { ...req.headers };
    headers[BREVO_CUSTOM_HEADER] ??= req.from.email;

    const payload = {
      sender: { email: req.from.email, ...(req.from.name ? { name: req.from.name } : {}) },
      to: req.to.map((t) => ({ email: t.email, ...(t.name ? { name: t.name } : {}) })),
      subject: req.subject,
      ...(req.html ? { htmlContent: req.html } : {}),
      ...(req.text ? { textContent: req.text } : {}),
      ...(req.replyTo
        ? {
            replyTo: {
              email: req.replyTo.email,
              ...(req.replyTo.name ? { name: req.replyTo.name } : {}),
            },
          }
        : {}),
      headers,
      ...(req.reference ? { tags: [req.reference] } : {}),
    };

    const res = await this.post('/smtp/email', payload);
    if (!res.ok) await raiseHttp(res, PROVIDER);

    const body = (await res.json()) as { messageId?: string; messageIds?: string[] };
    return {
      provider: PROVIDER,
      messageId: body.messageId ?? body.messageIds?.[0] ?? null,
      accepted: req.to.length,
    };
  }

  /**
   * Register the domain if Brevo has not seen it, and report what it wants.
   *
   * Idempotent by construction: the read comes first and the create only runs
   * when the read found nothing, so the wait-for-verification loop can call
   * this as often as it likes.
   */
  async ensureDomain(domain: string): Promise<DomainStatus> {
    const existing = await this.findDomain(domain);
    const found = existing ?? (await this.createDomain(domain));
    return {
      domain,
      // `authenticated`, not `verified`: ownership alone does not make mail
      // pass DKIM, and reporting a domain ready on the weaker flag would send
      // real messages that fail authentication at the receiver.
      verified: found.authenticated === true,
      // Both are carried because Brevo gates on them in sequence — it issues
      // the DKIM key only once ownership checks out — so which of the two is
      // false is the difference between "waiting for the TXT to be read" and
      // "waiting for DKIM", and they are waited on in different places.
      ownershipVerified: found.verified === true,
      records: recordsFor(domain, found),
      providerRecordKeys: recordKeysFrom(found),
      ...(found.id === undefined ? {} : { providerDomainId: String(found.id) }),
    };
  }

  /**
   * Ask Brevo to look at the zone again, and report what it said.
   *
   * Discarding the reply would make this the quietest call in the driver: a
   * refused request and a successful one become indistinguishable, so "we asked
   * the provider to re-check" is a claim nothing can falsify — including the
   * case where the request never reached a real endpoint.
   *
   * Best-effort as an outcome: records that have not been read yet are
   * `pending`, not a failure. But the pending state is something Brevo said
   * rather than something we assumed.
   */
  async authenticateDomain(domain: string): Promise<AuthenticationAttempt> {
    const res = await this.request(
      'PUT',
      `/senders/domains/${encodeURIComponent(domain)}/authenticate`,
      {},
    );
    const body = (await res.text().catch(() => '')).trim().slice(0, 300);
    if (res.ok) return { accepted: true, ...(body ? { detail: body } : {}) };
    return {
      accepted: false,
      detail: readable(body) ?? `${res.status} ${res.statusText}`.trim(),
    };
  }

  async readiness(domain?: string): Promise<MailReadiness> {
    const steps: MailReadinessStep[] = [];

    let domains: BrevoDomain[];
    try {
      domains = await this.listDomains();
    } catch (error) {
      // A credential that cannot list domains cannot do anything else either,
      // so this is the whole answer rather than the first of several failures.
      return {
        provider: PROVIDER,
        ready: false,
        steps: [
          {
            id: 'credential',
            status: 'manual',
            reason: (error as Error).message,
            action: 'Check the Brevo API key, then reconnect.',
            consoleUrl: 'https://app.brevo.com/settings/keys/api',
          },
        ],
      };
    }
    steps.push({ id: 'credential', status: 'satisfied' });

    if (!domain) {
      steps.push({
        id: 'domain',
        status: domains.length ? 'satisfied' : 'automatable',
        ...(domains.length ? {} : { reason: 'no_domain' }),
      });
      return { provider: PROVIDER, ready: domains.length > 0, steps };
    }

    const found = domains.find((d) => nameOf(d) === domain);
    if (!found) {
      steps.push(
        { id: 'domain', status: 'automatable', reason: 'domain_not_found' },
        { id: 'dns', status: 'automatable' },
      );
      return { provider: PROVIDER, ready: false, steps };
    }

    // Read the domain on its own before judging it. The list endpoint omits
    // `dns_records` entirely, so a domain taken from it looks as though it were
    // asked for nothing — `dns` can then never be satisfied and `ready` never
    // becomes true, however completely the zone is published. A sender that
    // authenticates and delivers would still be reported as not ready.
    const detailed = (await this.findDomain(domain)) ?? found;
    // Records first, then the provider's verdict: they fail in that order, and
    // reporting "not authenticated" while the records are still missing sends
    // the operator to look at Brevo instead of at their zone.
    const records = recordsFor(domain, detailed);
    const published = records.length > 0 && records.every((r) => r.satisfied);
    steps.push(
      { id: 'domain', status: 'satisfied' },
      { id: 'dns', status: published ? 'satisfied' : 'automatable' },
      {
        id: 'verification',
        status: detailed.authenticated ? 'satisfied' : 'pending',
        ...(detailed.authenticated ? {} : { reason: 'awaiting_authentication' }),
      },
    );

    return {
      provider: PROVIDER,
      ready: steps.every((s) => s.status === 'satisfied'),
      steps,
    };
  }

  /**
   * Point Brevo's transactional webhook at `url`, once.
   *
   * Matching on the URL rather than tracking an id is what makes reconnecting
   * safe: Brevo happily creates a second webhook with identical settings, and
   * two of them means every event is recorded twice.
   *
   * Brevo publishes no signature scheme — the options are an IP allowlist,
   * credentials in the URL, or a token it sends back. A token is the only one
   * that works from here, so the caller mints a secret and this hands it to
   * Brevo; the receiving end compares it and rejects anything else. An
   * unauthenticated events endpoint is a way for a stranger to write into the
   * suppression list.
   */
  async ensureWebhook(url: string, token: string): Promise<{ id: number; created: boolean }> {
    const existing = (await this.listWebhooks()).find((w) => w.url === url);
    if (existing) return { id: existing.id, created: false };

    const res = await this.post('/webhooks', {
      url,
      type: 'transactional',
      // Every event the reader can interpret, and no more. Subscribing to one
      // we cannot parse is noise; **parsing one we never subscribed to is a
      // blind spot that reads as silence** — `error` is how Brevo reports a
      // message it accepted over the API and then refused itself, which is
      // exactly the failure that looks like nothing happening at all.
      events: [
        'sent',
        'delivered',
        'deferred',
        'hardBounce',
        'softBounce',
        'blocked',
        'invalid',
        'error',
        'spam',
        'unsubscribed',
      ],
      description: 'Flui delivery events',
      auth: { type: 'bearer', token },
    });
    if (!res.ok) await raiseHttp(res, PROVIDER);
    const body = (await res.json()) as { id: number };
    return { id: body.id, created: true };
  }

  async listDomains(): Promise<BrevoDomain[]> {
    return this.listOrEmpty<BrevoDomain>('/senders/domains', 'domains');
  }

  /**
   * Every sending domain on this account, with what each record is worth.
   *
   * Its absence is why the Domains page was blank for anyone on Brevo: the host
   * asks each driver for this and treats a driver without it as having nothing
   * to report, so a domain that was registered, authenticated and delivering
   * showed up nowhere — leaving the page a lone button with no list under it.
   *
   * A read per domain, because the list omits `dns_records` entirely and the
   * per-record verdicts live only on the single-domain endpoint.
   */
  async domains(): Promise<MailDomainProofs[]> {
    const domains = await this.listDomains();
    return Promise.all(
      domains.map(async (listed) => {
        const name = nameOf(listed) ?? '';
        const detailed = (await this.findDomain(name)) ?? listed;
        const records = recordsFor(name, detailed);
        return {
          domain: name,
          // No SPF key is reported because Brevo asks for none. Left out
          // rather than called missing — see `MailDomainProofs`.
          ...verdictFor(records, 'dkim', 'dkim'),
          ...verdictFor(records, 'dmarc', 'dmarc'),
          // `authenticated`, not `verified`: ownership alone does not make mail
          // pass DKIM at the receiver.
          verified: detailed.authenticated === true,
        };
      }),
    );
  }

  private listWebhooks(): Promise<BrevoWebhook[]> {
    return this.listOrEmpty<BrevoWebhook>('/webhooks?type=transactional', 'webhooks');
  }

  /**
   * A collection read where **Brevo answers "there are none" with an error**
   * rather than with an empty list.
   *
   * Raised as a failure it aborts the caller before it can create anything, so
   * the first connection to an account — the one case where there is certainly
   * nothing to list — is exactly the one that can never register a webhook or
   * find its domains.
   *
   * Keyed on the error *code*, not on the status. `document_not_found` is the
   * part Brevo documents; which status it arrives with is not, and a guard
   * written for one number goes on failing silently the day it is another.
   */
  private async listOrEmpty<T>(path: string, key: string): Promise<T[]> {
    const res = await this.request('GET', path);
    if (res.ok) {
      const body = (await res.json()) as Record<string, T[] | undefined>;
      return body[key] ?? [];
    }

    // Read once and hand it on: a body is a stream, and `raiseHttp` reading it
    // again would report an empty reason for every failure that passes here.
    const detail = await res.text().catch(() => '');
    if (detail.includes('document_not_found')) return [];
    await raiseHttp(res, PROVIDER, detail);
    return [];
  }

  /**
   * The single-domain read, which carries `dns_records` where the list does not
   * always. Falls back to the list entry when the domain is unknown, so the
   * caller gets `null` rather than an exception it would have to classify.
   */
  private async findDomain(domain: string): Promise<BrevoDomain | null> {
    const res = await this.request('GET', `/senders/domains/${encodeURIComponent(domain)}`);
    if (res.status === 404) return null;
    if (!res.ok) await raiseHttp(res, PROVIDER);
    return (await res.json()) as BrevoDomain;
  }

  private async createDomain(domain: string): Promise<BrevoDomain> {
    const res = await this.post('/senders/domains', { name: domain });
    if (!res.ok) await raiseHttp(res, PROVIDER);
    return (await res.json()) as BrevoDomain;
  }

  private post(path: string, body: unknown): Promise<Response> {
    return this.request('POST', path, body);
  }

  private request(method: string, path: string, body?: unknown): Promise<Response> {
    return this.http(`${BASE}${path}`, {
      method,
      headers: {
        'api-key': this.credentials.token,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
}

/** Brevo's error bodies are JSON; the `message` is the only readable part. */
function readable(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { message?: unknown };
    return typeof parsed.message === 'string' && parsed.message.trim()
      ? parsed.message.trim()
      : null;
  } catch {
    return body || null;
  }
}
