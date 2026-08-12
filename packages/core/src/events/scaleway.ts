import { DeliveryEvent, DeliveryEventKind } from '../types';
import { ProviderCredentials } from '../seams/credentials';
import { DeliveryEventSource } from '../seams/events';
import { MailError } from '../errors';
import { FetchLike, raiseHttp } from '../drivers/driver';

const API_ROOT = 'https://api.scaleway.com/transactional-email/v1alpha1';
const DEFAULT_REGION = 'fr-par';
const PROVIDER = 'scaleway-tem' as const;

const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 20;
/** How far behind the requested `since` to reach. See the note on `since` below. */
const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** Verified from the OpenAPI schema, not from prose. */
interface ScalewayEmail {
  id?: string;
  message_id?: string;
  mail_from?: string;
  mail_rcpt?: string;
  /** Deprecated in the schema; read only as a fallback. */
  rcpt_to?: string;
  subject?: string;
  created_at?: string | null;
  updated_at?: string | null;
  status?: string;
  status_details?: string | null;
  try_count?: number;
  last_tries?: Array<{ rank?: number; tried_at?: string | null; code?: number; message?: string }>;
  flags?: string[];
}

export interface ScalewayEventSourceOptions {
  /**
   * How far before the requested `since` to start reading, in milliseconds.
   *
   * Not a safety margin for clock skew — a correctness requirement. See `poll`.
   */
  lookbackMs?: number;
  pageSize?: number;
  /** A ceiling on one poll, so a long outage cannot turn into an unbounded read. */
  maxPages?: number;
}

/**
 * Delivery outcomes pulled from Scaleway, with no webhook resource involved.
 *
 * `GET /emails` returns each message's current status directly, which is the
 * whole reason the local client can promise that nothing about the user's mail
 * reaches a server of ours: there is nothing to receive, so there is nothing to
 * host. It costs a poll interval of latency and that is the entire price.
 *
 * **This reports state, not history.** Each poll returns what each email *is*
 * now, so the same message will be reported again with a different verdict when
 * it changes — accepted first, refused an hour later. A sink must therefore
 * upsert on `messageId` + `recipient` rather than append, or the same delivery
 * will be counted twice and the older verdict will be the one left showing.
 */
export class ScalewayEventSource implements DeliveryEventSource {
  private readonly region: string;
  private readonly lookbackMs: number;
  private readonly pageSize: number;
  private readonly maxPages: number;

  constructor(
    private readonly credentials: ProviderCredentials,
    private readonly http: FetchLike = fetch,
    options: ScalewayEventSourceOptions = {},
  ) {
    if (!credentials.projectId) {
      throw new MailError('Scaleway Transactional Email needs a project id.', PROVIDER);
    }
    this.region = credentials.region || DEFAULT_REGION;
    this.lookbackMs = options.lookbackMs ?? DEFAULT_LOOKBACK_MS;
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  }

  /**
   * Scaleway's `since` filters on **creation** date, not on last change. A
   * message sent this morning that bounces this afternoon is still a message
   * created this morning, so polling with the time of the last poll would never
   * see it change — the outcomes that matter most are exactly the ones that
   * arrive late.
   *
   * Hence the lookback: the window starts before the caller's `since` and the
   * already-seen results are re-read on purpose. They are cheap, and they are
   * the only way a refusal that lands after the fact is ever noticed.
   */
  async poll(since?: Date): Promise<DeliveryEvent[]> {
    const from = since ? new Date(since.getTime() - this.lookbackMs) : undefined;
    const events: DeliveryEvent[] = [];

    for (let page = 1; page <= this.maxPages; page++) {
      const emails = await this.listPage(page, from);
      for (const email of emails) {
        const event = toEvent(email);
        if (event) events.push(event);
      }
      if (emails.length < this.pageSize) break;
    }
    return events;
  }

  private async listPage(page: number, since?: Date): Promise<ScalewayEmail[]> {
    const query = new URLSearchParams({
      project_id: this.credentials.projectId ?? '',
      page: String(page),
      page_size: String(this.pageSize),
      // Oldest first, so paging forward stays stable while new mail arrives.
      order_by: 'created_at_asc',
      ...(since ? { since: since.toISOString() } : {}),
    });

    const res = await this.http(`${API_ROOT}/regions/${this.region}/emails?${query.toString()}`, {
      method: 'GET',
      headers: { 'X-Auth-Token': this.credentials.token },
    });
    if (!res.ok) await raiseHttp(res, PROVIDER);

    const payload = (await res.json()) as { emails?: ScalewayEmail[] };
    return payload.emails ?? [];
  }
}

function toEvent(email: ScalewayEmail): DeliveryEvent | null {
  const messageId = email.message_id ?? email.id;
  const recipient = email.mail_rcpt ?? email.rcpt_to;
  const at = email.updated_at ?? email.created_at;
  if (!messageId || !recipient || !at) return null;

  const attempt = lastAttempt(email);
  const reason = reasonFor(email, attempt);
  return {
    kind: kindOf(email),
    provider: PROVIDER,
    messageId,
    recipient,
    at,
    ...(email.mail_from ? { from: email.mail_from } : {}),
    ...(email.subject ? { subject: email.subject } : {}),
    ...(reason ? { reason } : {}),
    ...(attempt?.code ? { code: attempt.code } : {}),
  };
}

/**
 * Scaleway's statuses are `new`, `sending`, `sent`, `failed` and `canceled` —
 * there is no separate bounce state, because a refusal is simply what `failed`
 * means once the flags are read.
 *
 * `sent` becomes `delivered`: Scaleway sets it when the receiving server
 * accepted the message, which is as far as delivery is ever knowable over SMTP
 * and what every dashboard means by the word. A refusal that arrives later
 * moves the same email to `failed`, and the next poll reports it as bounced.
 */
function kindOf(email: ScalewayEmail): DeliveryEventKind {
  const flags = email.flags ?? [];
  switch (email.status) {
    case 'sent':
      return 'delivered';
    case 'canceled':
      return 'canceled';
    case 'failed':
      return flags.includes('spam') ? 'complained' : 'bounced';
    case 'sending':
      return 'sent';
    default:
      // Including `unknown`, which is the schema's default for "not set yet":
      // accepted, no outcome — and the next poll corrects it.
      return 'queued';
  }
}

/** The most recent of the three attempts Scaleway keeps. */
function lastAttempt(email: ScalewayEmail): { code?: number; message?: string } | undefined {
  const tries = email.last_tries ?? [];
  return tries.reduce<(typeof tries)[number] | undefined>(
    (latest, attempt) => ((attempt.rank ?? 0) >= (latest?.rank ?? -1) ? attempt : latest),
    undefined,
  );
}

/**
 * The receiving server's own words, kept verbatim and never rewritten:
 * `550 5.7.1 SPF check failed for domain example.com` is the only text that
 * says *why*, and any paraphrase of it loses the part worth reading.
 *
 * The flags are prefixed rather than translated. They carry what the SMTP reply
 * cannot — Scaleway blocking a known-bad address before dialling at all, which
 * reaches us with no reply code and no message.
 */
function reasonFor(email: ScalewayEmail, attempt?: { code?: number; message?: string }): string | undefined {
  const flags = (email.flags ?? []).filter((f) => f && f !== 'unknown_flag');
  const smtp = [attempt?.code || null, attempt?.message?.trim() || null].filter(Boolean).join(' ');
  const detail = smtp || email.status_details?.trim() || '';
  const prefix = flags.join(', ');
  if (prefix && detail) return `${prefix}: ${detail}`;
  return prefix || detail || undefined;
}
