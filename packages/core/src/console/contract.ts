import type { RecordVerdict } from '../deliverability/verify';
import type { MailProviderId } from '../types';

/**
 * The control plane's wire vocabulary.
 *
 * Deliberately in core rather than in either UI. Two hosts render this — the
 * Flui dashboard natively, and the standalone console shipped as a vops catalog
 * app — and they must agree on what a number *means*, not merely on its name. A
 * bounce rate computed twice is a bounce rate that eventually disagrees with
 * itself, and the operator has no way to tell which one is lying.
 *
 * Views are not shared and are not meant to be. Rules are.
 */

/** How far back an overview looks. The preceding window of equal length is the baseline. */
export type MailWindow = '24h' | '7d' | '14d' | '30d';

export const WINDOW_HOURS: Readonly<Record<MailWindow, number>> = {
  '24h': 24,
  '7d': 24 * 7,
  '14d': 24 * 14,
  '30d': 24 * 30,
};

export type MailTone = 'neutral' | 'warn' | 'bad';

export type MailKpiId = 'sent' | 'delivered' | 'bounced' | 'complained';

export interface MailKpi {
  id: MailKpiId;
  /** Messages in the window carrying this outcome. `sent` counts them all. */
  count: number;
  /** Share of all messages in the window, 0..1. Null for `sent`, which is the denominator. */
  rate: number | null;
  previousCount: number;
  previousRate: number | null;
  /**
   * Signed change against the preceding window. For a rate KPI it is the
   * arithmetic difference of the two rates (multiply by 100 for percentage
   * points); for `sent` it is the relative change in volume.
   *
   * Null when the baseline window held nothing. A fresh install has no history,
   * and reporting that as `+100%` invents a trend out of an empty table.
   */
  delta: number | null;
  tone: MailTone;
}

/**
 * One bar of the volume chart, bucketed on UTC day boundaries.
 *
 * `at` is the bucket start rather than a rendered label so the view can put it
 * in the reader's timezone; the bucketing itself stays in UTC because a server
 * has no business guessing where the reader is.
 */
export interface MailVolumePoint {
  at: string;
  delivered: number;
  failed: number;
  /** Accepted, no verdict yet. Kept separate so the bar adds up honestly. */
  pending: number;
}

export interface MailDomainSummary {
  domain: string;
  /** Absent where the provider asks for no such record — see `MailDomainProofs`. */
  spf?: RecordVerdict;
  dkim?: RecordVerdict;
  dmarc?: RecordVerdict;
  /**
   * The provider's own verification, which is not what DNS says.
   *
   * Records can be correct and published while the provider has not re-checked
   * them yet, and the operator who cannot see both separately concludes the
   * records are wrong and edits a zone that was already right.
   */
  verified: boolean;
  /** Messages sent from this domain in the window. */
  sent: number;
}

/**
 * `silent` means an application was handed a sending identity and has used it
 * for nothing. It is the state no provider dashboard can report — the provider
 * only knows about mail that exists — and it is where misconfiguration actually
 * hides. Reachable only once an identity registry exists; until then a sender is
 * something we learned about *from* an event, which by definition has sent.
 */
export type MailSenderStatus = 'delivering' | 'degraded' | 'failing' | 'silent';

export interface MailSenderSummary {
  /** The envelope sender. The axis this whole screen is organised around. */
  from: string;
  domain: string;
  /**
   * Set once Flui knows which application was given this address. Null means we
   * only ever saw the address on the wire, so the row is honest about being an
   * address rather than pretending to be an application.
   */
  application: MailIdentity | null;
  sent: number;
  delivered: number;
  failed: number;
  /** Delivered over sent, 0..1. Null when nothing was sent. */
  deliveredRate: number | null;
  /** The receiving server's own words for the most recent refusal. Never paraphrased. */
  lastError: string | null;
  lastErrorAt: string | null;
  lastSentAt: string | null;
  lastDeliveredAt: string | null;
  status: MailSenderStatus;
}

/** Which application was handed which sending address. Produced by the `mail:` block. */
export interface MailIdentity {
  applicationId: string;
  applicationName: string;
  address: string;
}

export type MailIncidentKind = 'sender-down' | 'domain-broken' | 'complaint-rate';

/**
 * The one thing to say first.
 *
 * Singular on purpose. A banner listing five problems is a list, and a list is
 * read as a backlog rather than as something happening right now.
 */
export interface MailIncident {
  kind: MailIncidentKind;
  /** What is wrong, in the operator's terms. */
  title: string;
  /** Why, verbatim from whoever refused. */
  detail: string;
  /** The address, domain or application the incident is about. */
  subject: string;
  /** When it started, as far as the data can tell. */
  since: string | null;
}

export interface MailOverview {
  provider: MailProviderId | null;
  window: { from: string; to: string; name: MailWindow };
  /** Whether `volume` is bucketed hourly or daily. A day has one bar over 24h. */
  bucket: 'hour' | 'day';
  incident: MailIncident | null;

  /**
   * One sentence naming what this provider cannot tell us, or absent when it
   * can tell us everything.
   *
   * Deliberately a single string on the whole overview rather than a flag per
   * card. A console that stamps "not available with this provider" over half
   * its panels reads as broken rather than as limited, and the reader stops
   * seeing any of them — the same reason a confirmation dialog puts its
   * consequences behind one click instead of into a wall of text.
   */
  limitation?: string;

  kpis: MailKpi[];
  volume: MailVolumePoint[];
  domains: MailDomainSummary[];
  senders: MailSenderSummary[];
  /**
   * Domains that sent mail in the window and for which no proofs are held.
   *
   * Reported as a bare list rather than as red rows in the Domains card: we did
   * not check them, and marking a record `missing` because nobody looked is the
   * kind of answer that sends someone to re-add a record that was already there.
   */
  unregisteredDomains: string[];
}

/** What the Domains card needs per domain, before it is folded into a summary. */
export interface MailDomainProofs {
  domain: string;
  /**
   * Absent is not `missing`. A provider that asks for no SPF at all — Brevo
   * authenticates on DKIM and does not publish an SPF requirement — has no
   * verdict to give, and reporting one would put a failing mark on a domain
   * that is fully authenticated and delivering. `missing` means the provider
   * asked and the record is not there; absent means it never asked.
   */
  spf?: RecordVerdict;
  dkim?: RecordVerdict;
  dmarc?: RecordVerdict;
  verified: boolean;
}
