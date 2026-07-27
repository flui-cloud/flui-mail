import { DomainStatus, RequiredRecord, SendRequest, SendResult } from '../types';
import { MailError } from '../errors';
import { ProviderCredentials } from '../seams/credentials';
import { FetchLike, MailDriver, assertSendable, raiseHttp } from './driver';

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
    assertSendable(req, PROVIDER);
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
 * Scaleway states each record's exact name and value under `records`, including
 * the DKIM selector — which must never be guessed, since a key published under
 * the wrong selector simply never verifies while looking perfectly correct.
 *
 * `spf_config` / `dkim_config` are the older shape, carrying the values without
 * the names; they are used only as a fallback, with the conventional names.
 *
 * DMARC is proposed rather than demanded — Scaleway does not require it — and
 * `p=none` is the safe way in: receivers report on failures without rejecting
 * anything while the setup settles.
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
