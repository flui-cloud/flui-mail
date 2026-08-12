import type { RecordVerdict } from '../deliverability/verify';
import type { MailTone } from './contract';

/**
 * Where the lines are, and whose lines they are.
 *
 * The distinction is load-bearing. A number a mailbox provider publishes is
 * something the operator is measured against whether they agree with it or not;
 * a number we chose is advice. Presenting the second as the first is how a
 * dashboard talks someone into a change nobody required.
 */

/**
 * Google's published spam-rate thresholds, verbatim from the Email sender
 * guidelines: keep the rate reported in Postmaster Tools "below 0.10%" and
 * "avoid ever reaching a spam rate of 0.30% or higher".
 *
 * Ours to report, not ours to set.
 */
export const COMPLAINT_CEILING = 0.003;
export const COMPLAINT_TARGET = 0.001;

/**
 * Bounce thresholds are OURS. Google states none — its guidance on bounces is
 * to reduce volume when the SMTP error rate climbs, with no figure attached —
 * and inventing a vendor rule to make a bar turn red would be a lie the operator
 * cannot check.
 *
 * 5% is the conventional industry line for a list in trouble; 2% is where it is
 * worth a look. Both are advisory and the copy must say so.
 */
export const BOUNCE_BAD = 0.05;
export const BOUNCE_WARN = 0.02;

/** A sender delivering nothing is `failing`; above this share of failures it is `degraded`. */
export const SENDER_DEGRADED = 0.2;

export function complaintTone(rate: number | null): MailTone {
  if (rate === null) return 'neutral';
  if (rate >= COMPLAINT_CEILING) return 'bad';
  if (rate >= COMPLAINT_TARGET) return 'warn';
  return 'neutral';
}

export function bounceTone(rate: number | null): MailTone {
  if (rate === null) return 'neutral';
  if (rate >= BOUNCE_BAD) return 'bad';
  if (rate >= BOUNCE_WARN) return 'warn';
  return 'neutral';
}

/**
 * Nothing is ever painted green.
 *
 * A dashboard that celebrates working software trains the reader to skim it,
 * and the one screen that must survive skimming is the one with a red banner on
 * it. Delivered and Sent stay neutral; only what is wrong takes a colour.
 */

/**
 * DMARC absent is amber, never red: it does not block a send, and a red mark on
 * something that is not broken teaches people that red marks can be ignored.
 * Every other record is red — without SPF or DKIM the mail is unauthenticated.
 */
export function proofTone(
  purpose: 'spf' | 'dkim' | 'dmarc',
  verdict: RecordVerdict,
): 'ok' | 'warn' | 'bad' {
  if (verdict === 'ok') return 'ok';
  return purpose === 'dmarc' ? 'warn' : 'bad';
}

export function proofGlyph(tone: 'ok' | 'warn' | 'bad'): string {
  return tone === 'ok' ? '✓' : tone === 'warn' ? '!' : '✕';
}
