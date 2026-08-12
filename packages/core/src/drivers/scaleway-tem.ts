import {
  DomainStatus,
  MailCapabilities,
  MailObservability,
  MailReadiness,
  RequiredRecord,
  SendRequest,
  SendResult,
} from '../types';
import { MailError } from '../errors';
import { ProviderCredentials } from '../seams/credentials';
import { FetchLike, MailDriver, assertSendable, raiseHttp } from './driver';
import {
  ScalewayReadinessInput,
  ScalewayVerification,
  scalewayReadiness,
} from './scaleway-readiness';
import type { MailDomainProofs } from '../console/contract';
import type { RecordVerdict } from '../deliverability/verify';

/**
 * Scaleway Transactional Email.
 *
 * Field names and endpoints come from Scaleway's published OpenAPI schema, not
 * from prose: `CreateEmailResponse.emails[].message_id`, and a domain whose
 * `status` is `checked` is the only one that will send. The API is regional and
 * currently offers `fr-par` alone, but the region sits in the path, so it stays
 * a parameter rather than a constant.
 */
const API_ROOT = 'https://api.scaleway.com/transactional-email/v1alpha1';
const DEFAULT_REGION = 'fr-par';
const PROVIDER = 'scaleway-tem' as const;

interface ScalewaySpec {
  name?: string;
  value?: string;
}

interface ScalewayDomain {
  id: string;
  name: string;
  status: string;
  /** Scaleway states the exact name and value of each record it wants. */
  records?: { spf?: ScalewaySpec; dkim?: ScalewaySpec; dmarc?: ScalewaySpec; mx?: ScalewaySpec };
  /** Older shape: the values alone, without the names to publish them under. */
  spf_config?: string;
  dkim_config?: string;
  last_error?: string | null;
}

export class ScalewayTemDriver implements MailDriver {
  readonly id = PROVIDER;
  /**
   * Scaleway states it plainly: "You cannot use Transactional Email to send
   * marketing emails", and defines transactional as triggered by a user's
   * interaction with an application. A mailing list is not that, whatever the
   * message says.
   */
  readonly capabilities: MailCapabilities = { transactional: true, bulk: false };

  /**
   * The most complete of the three. `GET /emails` carries every message's
   * current status, so polling reconstructs the whole outcome set — including
   * the spam flag that separates a complaint from an ordinary refusal.
   *
   * There is no `unsubscribed`: Scaleway carries transactional mail, which
   * nobody unsubscribes from, and no `deferred` because a retry in progress is
   * still reported as `sending`.
   */
  readonly observability: MailObservability = {
    channel: 'poll',
    reports: ['queued', 'sent', 'delivered', 'bounced', 'complained', 'canceled'],
  };

  private readonly region: string;

  constructor(
    private readonly credentials: ProviderCredentials,
    private readonly http: FetchLike = fetch,
  ) {
    if (!credentials.projectId) {
      throw new MailError('Scaleway Transactional Email needs a project id.', PROVIDER);
    }
    this.region = credentials.region || DEFAULT_REGION;
  }

  async send(req: SendRequest): Promise<SendResult> {
    assertSendable(req, PROVIDER, this.capabilities);
    const body = {
      from: address(req.from),
      to: req.to.map(address),
      subject: req.subject,
      ...(req.text ? { text: req.text } : {}),
      ...(req.html ? { html: req.html } : {}),
      project_id: this.credentials.projectId,
      additional_headers: headersOf(req),
    };

    const res = await this.post('/emails', body);
    const payload = (await res.json()) as { emails?: Array<{ id?: string; message_id?: string }> };
    const first = payload.emails?.[0];
    return {
      provider: PROVIDER,
      messageId: first?.message_id ?? first?.id ?? null,
      accepted: payload.emails?.length ?? 0,
    };
  }

  async ensureDomain(domain: string): Promise<DomainStatus> {
    const found = (await this.listDomains()).find((d) => d.name === domain);
    const record = found ?? (await this.registerDomain(domain));
    return {
      domain,
      // `checked` is Scaleway's own word for "authenticated, will send".
      verified: record.status === 'checked',
      providerDomainId: record.id,
      records: recordsFor(domain, record),
      ...(record.last_error ? { lastError: record.last_error } : {}),
    };
  }

  /** Ask Scaleway to re-read DNS now, instead of waiting for its own schedule. */
  async recheckDomain(domainId: string): Promise<void> {
    await this.post(`/domains/${encodeURIComponent(domainId)}/check`, {});
  }

  /**
   * Hand the domain back to the provider. Scaleway's own words: *"Deleting a
   * domain is permanent and cannot be undone."*
   *
   * Its endpoint is `revoke` and its summary is "Delete a domain" — the same
   * operation under two names, and it is the second one that is accurate. The
   * DKIM private key is destroyed with it, so registering the same domain again
   * issues a **new** key under a new selector: any DKIM record left in the zone
   * becomes dead weight that will never verify again.
   *
   * Returns false when the domain was not registered here, which is not an
   * error — the caller wanted it gone and it is.
   */
  async revokeDomain(domain: string): Promise<{ revoked: boolean; records: RequiredRecord[] }> {
    const found = (await this.listDomains()).find((d) => d.name === domain);
    if (!found) return { revoked: false, records: [] };

    // Read the records before the domain stops existing: afterwards there is
    // nothing left to ask what was published, and the caller may still have a
    // zone to tidy.
    const records = recordsFor(domain, found);
    await this.post(`/domains/${encodeURIComponent(found.id)}/revoke`, {});
    return { revoked: true, records };
  }

  /**
   * What still stands between this credential and a sent message.
   *
   * Deliberately does not throw on a refusal: "the key is not authorised for
   * Transactional Email" is the single most useful thing this can report, and
   * an exception would turn the answer into a stack trace. Hence the raw
   * `http` call rather than `request`, which raises.
   */
  async readiness(domain?: string): Promise<MailReadiness> {
    const query = new URLSearchParams({
      project_id: this.credentials.projectId ?? '',
      page_size: '100',
    });
    const res = await this.http(`${API_ROOT}/regions/${this.region}/domains?${query}`, {
      headers: { 'X-Auth-Token': this.credentials.token },
    });

    const input: ScalewayReadinessInput = {
      listStatus: res.status,
      ...(this.credentials.projectId ? { projectId: this.credentials.projectId } : {}),
      ...(domain ? { domain } : {}),
    };
    if (!res.ok || !domain) return scalewayReadiness(input);

    const payload = (await res.json()) as { domains?: ScalewayDomain[] };
    const found = (payload.domains ?? []).find((d) => d.name === domain);
    if (!found) return scalewayReadiness(input);

    return scalewayReadiness({
      ...input,
      domainStatus: found.status,
      verification: await this.verification(found.id),
    });
  }

  /**
   * Every sending domain on this project, with what each record is worth.
   *
   * One call plus one per domain — the verdicts live on a separate endpoint —
   * which is why this is a deliberate list operation rather than something a
   * page render does per row.
   */
  async domains(): Promise<MailDomainProofs[]> {
    const domains = await this.listDomains();
    return Promise.all(
      domains.map(async (domain) => {
        const verification = await this.verification(domain.id);
        return {
          domain: domain.name,
          spf: verdictOf(verification?.spf_record?.status),
          dkim: verdictOf(verification?.dkim_record?.status),
          dmarc: verdictOf(verification?.dmarc_record?.status),
          // `checked` is Scaleway's word for "authenticated, will send".
          verified: domain.status === 'checked',
        };
      }),
    );
  }

  /**
   * Scaleway's per-record verdict, and whether it will publish the records
   * itself. A missing answer is left undefined rather than defaulted: the
   * caller distinguishes "not configured" from "not asked".
   */
  private async verification(domainId: string): Promise<ScalewayVerification | undefined> {
    const res = await this.http(
      `${API_ROOT}/regions/${this.region}/domains/${encodeURIComponent(domainId)}/verification`,
      { headers: { 'X-Auth-Token': this.credentials.token } },
    );
    return res.ok ? ((await res.json()) as ScalewayVerification) : undefined;
  }

  private async listDomains(): Promise<ScalewayDomain[]> {
    const query = new URLSearchParams({ project_id: this.credentials.projectId ?? '', page_size: '100' });
    const res = await this.request('GET', `/domains?${query.toString()}`);
    const payload = (await res.json()) as { domains?: ScalewayDomain[] };
    return payload.domains ?? [];
  }

  private async registerDomain(domain: string): Promise<ScalewayDomain> {
    const res = await this.post('/domains', {
      project_id: this.credentials.projectId,
      domain_name: domain,
      accept_tos: true,
    });
    return (await res.json()) as ScalewayDomain;
  }

  private post(path: string, body: unknown): Promise<Response> {
    return this.request('POST', path, body);
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await this.http(`${API_ROOT}/regions/${this.region}${path}`, {
      method,
      headers: {
        'X-Auth-Token': this.credentials.token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) await raiseHttp(res, PROVIDER);
    return res;
  }
}

/**
 * Scaleway reports `valid` for a record it is satisfied with. An `invalid` one
 * is published and wrong, which is a different problem from an absent one and
 * sends the operator somewhere different; anything else — including the answer
 * being missing entirely — is reported as not published rather than as wrong,
 * because a record marked broken on the strength of a question nobody asked is
 * how someone ends up re-adding a record that was already there.
 */
function verdictOf(status: string | undefined): RecordVerdict {
  if (status === 'valid') return 'ok';
  return status === 'invalid' ? 'mismatch' : 'missing';
}

/**
 * Scaleway states each record's exact name and value under `records`, including
 * the DKIM selector — which must never be guessed, since a key published under
 * the wrong selector simply never verifies while looking perfectly correct.
 *
 * `spf_config` / `dkim_config` are the older shape, carrying the values without
 * the names; they are used only as a fallback, with the conventional names.
 *
 * DMARC is proposed rather than demanded — Scaleway does not require it. Our
 * *fallback* is `p=none`, the safe way in, where receivers report failures
 * without acting on them while the setup settles. But `pick` prefers whatever
 * the provider states, and Scaleway currently states `p=quarantine` — which
 * starts filtering the moment it is published, and will filter any other sender
 * of the same domain that the SPF and DKIM above do not cover. The value is
 * relayed as given; warning about it is the caller's job, and the console does.
 */
function recordsFor(domain: string, record: ScalewayDomain): RequiredRecord[] {
  const stated = record.records ?? {};
  const spf = pick('spf', 'TXT', stated.spf, domain, record.spf_config);
  const dkim = pick('dkim', 'TXT', stated.dkim, `flui._domainkey.${domain}`, record.dkim_config);
  const mx = pick('mx', 'MX', stated.mx, domain);
  const dmarc = pick(
    'dmarc',
    'TXT',
    stated.dmarc,
    `_dmarc.${domain}`,
    `v=DMARC1; p=none; rua=mailto:postmaster@${domain}`,
  );
  return [spf, dkim, mx, dmarc].filter((r): r is RequiredRecord => r !== null);
}

function pick(
  purpose: RequiredRecord['purpose'],
  kind: RequiredRecord['kind'],
  stated: ScalewaySpec | undefined,
  fallbackName: string,
  fallbackValue?: string,
): RequiredRecord | null {
  const value = stated?.value ?? fallbackValue;
  if (!value) return null;
  return { purpose, kind, name: stated?.name ?? fallbackName, value };
}

function address(a: { email: string; name?: string }): { email: string; name?: string } {
  return a.name ? { email: a.email, name: a.name } : { email: a.email };
}

function headersOf(req: SendRequest): Array<{ key: string; value: string }> {
  const extra = Object.entries(req.headers ?? {}).map(([key, value]) => ({ key, value }));
  return [
    ...(req.replyTo ? [{ key: 'Reply-To', value: req.replyTo.email }] : []),
    ...extra,
  ];
}
