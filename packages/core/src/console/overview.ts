import type {
  DeliveryEvent,
  DeliveryEventKind,
  MailObservability,
  MailProviderId,
} from '../types';
import { rateIsMeaningful, reports } from '../types';
import {
  MailDomainProofs,
  MailDomainSummary,
  MailIdentity,
  MailKpi,
  MailOverview,
  MailSenderStatus,
  MailSenderSummary,
  MailVolumePoint,
  MailWindow,
  WINDOW_HOURS,
} from './contract';
import { SENDER_DEGRADED, bounceTone, complaintTone } from './health';
import { selectIncident } from './incident';

export interface MailOverviewInput {
  window: MailWindow;
  /** End of the window. Passed in rather than read from the clock so this stays pure. */
  now: Date;
  /** Delivery state for the window. */
  events: readonly DeliveryEvent[];
  /** The preceding window of equal length, for the baseline. Absent means no baseline. */
  previous?: readonly DeliveryEvent[];
  /** Proofs for the domains we have registered. Domains absent here are never judged. */
  domains?: readonly MailDomainProofs[];
  /** Which application holds which address. Absent until the `mail:` block lands. */
  identities?: readonly MailIdentity[];
  provider?: MailProviderId | null;

  /**
   * What the sending provider can actually see, so the console reports absence
   * of evidence as absence of evidence.
   *
   * Omitted means "assume it sees everything", which is right for the one
   * provider this was written against and wrong for the others. Without it a
   * relay — which never learns whether anything arrived — reads as 0% delivered
   * and 100% of nothing, and a healthy setup is condemned by a metric its
   * provider was never able to supply.
   */
  observability?: MailObservability;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function buildOverview(input: MailOverviewInput): MailOverview {
  const to = input.now;
  const spanMs = WINDOW_HOURS[input.window] * HOUR_MS;
  const from = new Date(to.getTime() - spanMs);
  const baselineFrom = new Date(from.getTime() - spanMs);

  const events = within(dedupe(input.events), from, to);
  const previous = within(dedupe(input.previous ?? []), baselineFrom, from);

  const observability = input.observability ?? SEES_EVERYTHING;
  const senders = buildSenders(events, input.identities ?? []);
  const domains = buildDomains(input.domains ?? [], senders);
  const kpis = buildKpis(events, previous, observability);

  return {
    provider: input.provider ?? events[0]?.provider ?? null,
    ...(observability.limitation ? { limitation: observability.limitation } : {}),
    window: { from: from.toISOString(), to: to.toISOString(), name: input.window },
    bucket: input.window === '24h' ? 'hour' : 'day',
    incident: selectIncident({ senders, domains, kpis }),
    kpis,
    volume: buildVolume(events, from, to, input.window === '24h' ? HOUR_MS : DAY_MS),
    domains,
    senders,
    unregisteredDomains: unregistered(senders, domains),
  };
}

/* ------------------------------------------------------------------ events */

/**
 * A delivery event is *state*, not history: every poll reports what each message
 * is now, and the poller deliberately re-reads a window it has already seen so a
 * refusal that lands hours late is not missed. Handed that stream raw, counting
 * would report the same message several times and leave the oldest verdict
 * showing — which is the one failure mode the event source explicitly warns
 * about. Last write per message and recipient wins.
 */
function dedupe(events: readonly DeliveryEvent[]): DeliveryEvent[] {
  const latest = new Map<string, DeliveryEvent>();
  for (const event of events) {
    const key = `${event.provider} ${event.messageId} ${event.recipient.toLowerCase()}`;
    const held = latest.get(key);
    if (!held || event.at >= held.at) latest.set(key, event);
  }
  return [...latest.values()];
}

function within(events: DeliveryEvent[], from: Date, to: Date): DeliveryEvent[] {
  const lo = from.toISOString();
  const hi = to.toISOString();
  return events.filter((e) => e.at >= lo && e.at <= hi);
}

type Bucket = 'delivered' | 'failed' | 'pending' | 'excluded';

/**
 * `unsubscribed` is excluded rather than bucketed: it is something a recipient
 * did to a message that already arrived, not an outcome of sending it. Counting
 * it as a delivery would double it, and counting it as a failure would punish a
 * list for working the way the law requires it to.
 */
function bucketOf(kind: DeliveryEventKind): Bucket {
  switch (kind) {
    case 'delivered':
      return 'delivered';
    case 'bounced':
    case 'complained':
    case 'canceled':
      return 'failed';
    case 'unsubscribed':
      return 'excluded';
    default:
      return 'pending';
  }
}

function countable(events: readonly DeliveryEvent[]): DeliveryEvent[] {
  return events.filter((e) => bucketOf(e.kind) !== 'excluded');
}

/* -------------------------------------------------------------------- kpis */

/**
 * Everything a provider that reports nothing back still knows.
 *
 * A driver with no outcome channel is not a broken one, and the console must
 * not read like it is. `sent` survives because the send call itself settled it.
 */
const SEES_EVERYTHING: MailObservability = {
  channel: 'poll',
  reports: ['queued', 'sent', 'delivered', 'deferred', 'bounced', 'complained', 'unsubscribed', 'canceled'],
};

function buildKpis(
  events: readonly DeliveryEvent[],
  previous: readonly DeliveryEvent[],
  observability: MailObservability,
): MailKpi[] {
  const now = countable(events);
  const before = countable(previous);
  const total = now.length;
  const totalBefore = before.length;

  const of = (kind: DeliveryEventKind, set: readonly DeliveryEvent[]) =>
    set.filter((e) => e.kind === kind).length;

  const rate = (count: number, denominator: number) =>
    denominator === 0 ? null : count / denominator;

  const rateKpi = (
    id: 'delivered' | 'bounced' | 'complained',
    tone: (r: number | null) => MailKpi['tone'],
  ): MailKpi => {
    const count = of(id, now);
    const previousCount = of(id, before);
    // A percentage over a sample whose size nobody can see is worse than no
    // percentage: it reads as measured. So a kind this provider reports only
    // in part keeps its count and loses its rate, its baseline and its colour.
    const measurable = rateIsMeaningful(observability, id);
    const r = measurable ? rate(count, total) : null;
    const pr = measurable ? rate(previousCount, totalBefore) : null;
    return {
      id,
      count,
      rate: r,
      previousCount,
      previousRate: pr,
      delta: r === null || pr === null ? null : r - pr,
      tone: measurable ? tone(r) : 'neutral',
    };
  };

  const rateKpis = (['delivered', 'bounced', 'complained'] as const).filter((id) =>
    // Dropped, not zeroed. A metric this provider can never produce is not a
    // measurement of zero, and showing it as one invents a verdict.
    reports(observability, id),
  );

  return [
    {
      id: 'sent',
      count: total,
      rate: null,
      previousCount: totalBefore,
      previousRate: null,
      delta: totalBefore === 0 ? null : (total - totalBefore) / totalBefore,
      tone: 'neutral',
    },
    ...rateKpis.map((id) =>
      rateKpi(id, id === 'bounced' ? bounceTone : id === 'complained' ? complaintTone : () => 'neutral'),
    ),
  ];
}

/* ------------------------------------------------------------------ volume */

/**
 * Every bucket in the range is emitted, empty ones included. Dropping a silent
 * day closes the gap in the chart and turns an outage into a smooth line.
 */
function buildVolume(
  events: readonly DeliveryEvent[],
  from: Date,
  to: Date,
  sizeMs: number,
): MailVolumePoint[] {
  const start = Math.floor(from.getTime() / sizeMs) * sizeMs;
  const points = new Map<number, MailVolumePoint>();
  for (let at = start; at <= to.getTime(); at += sizeMs) {
    points.set(at, { at: new Date(at).toISOString(), delivered: 0, failed: 0, pending: 0 });
  }

  for (const event of events) {
    const bucket = bucketOf(event.kind);
    if (bucket === 'excluded') continue;
    const at = Math.floor(new Date(event.at).getTime() / sizeMs) * sizeMs;
    const point = points.get(at);
    if (point) point[bucket] += 1;
  }

  return [...points.values()];
}

/* ----------------------------------------------------------------- senders */

function buildSenders(
  events: readonly DeliveryEvent[],
  identities: readonly MailIdentity[],
): MailSenderSummary[] {
  const rows = new Map<string, SenderAccumulator>();

  const identityFor = new Map(identities.map((i) => [i.address.toLowerCase(), i]));

  // Seed from the registry first, so an application that has sent nothing still
  // gets a row. That row — and only that row — can be `silent`.
  for (const identity of identities) {
    rows.set(identity.address.toLowerCase(), blank(identity.address, identity));
  }

  for (const event of countable(events)) {
    // Scaleway always reports the envelope sender; a provider that does not
    // leaves us with an event we cannot attribute, and inventing a row for it
    // would put a table on screen that disagrees with the totals above it.
    if (!event.from) continue;
    const key = event.from.toLowerCase();
    const row = rows.get(key) ?? blank(event.from, identityFor.get(key) ?? null);
    rows.set(key, fold(row, event));
  }

  return [...rows.values()]
    .map(finish)
    .sort((a, b) => b.sent - a.sent || a.from.localeCompare(b.from));
}

function blank(address: string, application: MailIdentity | null): SenderAccumulator {
  return {
    reasonAt: null,
    from: address,
    domain: address.split('@').pop() ?? address,
    application,
    sent: 0,
    delivered: 0,
    failed: 0,
    deliveredRate: null,
    lastError: null,
    lastErrorAt: null,
    lastSentAt: null,
    lastDeliveredAt: null,
    status: 'silent',
  };
}

/**
 * When the reason was last spoken, which is not when the sender last failed:
 * a provider that refuses with no message still marks a failure, and dating the
 * outage from the last *explained* failure would move its start every time a
 * silent refusal arrived. Internal — the pair the UI needs is already exported.
 */
type SenderAccumulator = MailSenderSummary & { reasonAt: string | null };

function fold(row: SenderAccumulator, event: DeliveryEvent): SenderAccumulator {
  const bucket = bucketOf(event.kind);
  const next: SenderAccumulator = {
    ...row,
    sent: row.sent + 1,
    delivered: row.delivered + (bucket === 'delivered' ? 1 : 0),
    failed: row.failed + (bucket === 'failed' ? 1 : 0),
    lastSentAt: max(row.lastSentAt, event.at),
  };
  if (bucket === 'delivered') next.lastDeliveredAt = max(row.lastDeliveredAt, event.at);
  if (bucket === 'failed') {
    next.lastErrorAt = max(row.lastErrorAt, event.at);
    // The most recent refusal that said anything, kept verbatim: `550 5.7.1 SPF
    // check failed` is the only text that says why, and any paraphrase of it
    // loses the part worth reading. Compared on its own timestamp, or a failure
    // processed after a later success would be dropped for arriving second.
    if (event.reason && event.at >= (row.reasonAt ?? '')) {
      next.lastError = event.reason;
      next.reasonAt = event.at;
    }
  }
  return next;
}

function finish(row: SenderAccumulator): MailSenderSummary {
  const { reasonAt: _reasonAt, ...summary } = row;
  return { ...summary, deliveredRate: rateOf(row), status: statusOf(row) };
}

function rateOf(row: MailSenderSummary): number | null {
  return row.sent === 0 ? null : row.delivered / row.sent;
}

function statusOf(row: MailSenderSummary): MailSenderStatus {
  if (row.sent === 0) return 'silent';
  if (row.delivered === 0) return 'failing';
  if (row.failed / row.sent >= SENDER_DEGRADED) return 'degraded';
  return 'delivering';
}

function max(held: string | null, candidate: string): string {
  return held === null || candidate > held ? candidate : held;
}

/* ----------------------------------------------------------------- domains */

function buildDomains(
  proofs: readonly MailDomainProofs[],
  senders: readonly MailSenderSummary[],
): MailDomainSummary[] {
  return proofs.map((proof) => ({
    ...proof,
    sent: senders
      .filter((s) => s.domain.toLowerCase() === proof.domain.toLowerCase())
      .reduce((total, s) => total + s.sent, 0),
  }));
}

function unregistered(
  senders: readonly MailSenderSummary[],
  domains: readonly MailDomainSummary[],
): string[] {
  const known = new Set(domains.map((d) => d.domain.toLowerCase()));
  const seen = new Set(
    senders.filter((s) => s.sent > 0).map((s) => s.domain.toLowerCase()),
  );
  return [...seen].filter((d) => !known.has(d)).sort((a, b) => a.localeCompare(b));
}
