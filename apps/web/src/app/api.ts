import type {
  MailKpi,
  MailOverview,
  MailSenderSummary,
  MailWindow,
} from '@flui-cloud/mail';
import type { AppRow, DayVolume, DomainProofs, Incident, Kpi } from './models';

/**
 * Reading the console contract, when the host does not feed it.
 *
 * The element stays usable both ways on purpose: a host with its own API — the
 * Flui dashboard, a CLI serving from a local socket — hands the inputs in, and
 * a host that just wants the console running points `base-url` at a service
 * implementing the contract and gets on with its day. Nothing here computes a
 * rate: every number arrives already decided by `@flui-cloud/mail`, server-side,
 * so the two hosts cannot disagree about what one means.
 */
export interface ConsoleData {
  overview: MailOverview;
}

/** Distinct from any other failure: it is the one the reader can fix themselves. */
export class UnauthorizedError extends Error {
  constructor() {
    super('Unauthorized');
    this.name = 'UnauthorizedError';
  }
}

export async function fetchOverview(
  baseUrl: string,
  window: MailWindow,
  token?: string,
): Promise<MailOverview> {
  const url = `${baseUrl.replace(/\/$/, '')}/overview?window=${encodeURIComponent(window)}`;
  const res = await fetch(url, {
    // The standalone service authenticates the browser with an httpOnly cookie,
    // so the token never touches the page. A host that passes one explicitly
    // gets the header instead.
    credentials: 'same-origin',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (res.status === 401) throw new UnauthorizedError();
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const detail = body ? ` — ${body.slice(0, 200)}` : '';
    throw new Error(`${res.status} ${res.statusText}${detail}`);
  }
  return (await res.json()) as MailOverview;
}

/** Exchange the token for a session cookie once, so the page can read the API. */
export async function openSession(baseUrl: string, token: string): Promise<void> {
  const root = baseUrl.replace(/\/mail\/?$/, '').replace(/\/$/, '');
  const res = await fetch(`${root}/session`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message ?? 'That token was refused.');
  }
}

/* --------------------------------------------------------------- mapping */

const KPI_LABEL: Record<string, string> = {
  sent: 'Sent',
  delivered: 'Delivered',
  bounced: 'Bounced',
  complained: 'Complaints',
};

export function toKpis(overview: MailOverview): Kpi[] {
  return overview.kpis.map((k) => ({
    label: KPI_LABEL[k.id] ?? k.id,
    value: k.rate === null ? k.count.toLocaleString() : pct(k.rate),
    delta: deltaOf(k),
    tone: k.tone === 'neutral' ? 'neutral' : k.tone,
  }));
}

export function toDays(overview: MailOverview): DayVolume[] {
  return overview.volume.map((point) => ({
    label: label(point.at, overview.bucket),
    delivered: point.delivered,
    // The chart has two bands; anything not delivered and not still in flight
    // is a failure, and pending is left out rather than counted as one.
    failed: point.failed,
  }));
}

/** Sparse on purpose: a label under every bar is unreadable past a week. */
export function toTicks(overview: MailOverview): string[] {
  const days = toDays(overview);
  const step = Math.max(1, Math.ceil(days.length / 7));
  return days.filter((_, i) => i % step === 0).map((d) => d.label);
}

export function toDomains(overview: MailOverview): DomainProofs[] {
  return overview.domains.map((d) => ({
    domain: d.domain,
    spf: d.spf,
    dkim: d.dkim,
    dmarc: d.dmarc,
  }));
}

/**
 * Rows are senders until an identity registry exists, and say so: the name
 * column carries the application when Flui knows which one holds the address,
 * and the address itself when it does not. Pretending an address is an
 * application is how a table starts lying.
 */
export function toApps(overview: MailOverview): AppRow[] {
  return overview.senders.map((s: MailSenderSummary) => ({
    name: s.application?.applicationName ?? s.from,
    domain: s.domain,
    sent: s.sent,
    delivered: s.deliveredRate === null ? null : pct(s.deliveredRate),
    lastError: s.lastError,
    status: s.status,
  }));
}

export function toIncident(overview: MailOverview): Incident | null {
  const incident = overview.incident;
  return incident ? { title: incident.title, detail: incident.detail } : null;
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(rate > 0 && rate < 0.01 ? 2 : 1)}%`;
}

function deltaOf(kpi: MailKpi): string {
  // No delta rather than a fabricated one: an empty baseline cannot be compared
  // against, and `+100%` invented from an empty table is worse than a blank.
  if (kpi.delta === null || kpi.delta === 0) return '';
  const sign = kpi.delta > 0 ? '+' : '';
  return kpi.rate === null
    ? `${sign}${(kpi.delta * 100).toFixed(0)}%`
    : `${sign}${(kpi.delta * 100).toFixed(2)}pt`;
}

function label(iso: string, bucket: 'hour' | 'day'): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return bucket === 'hour'
    ? at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
