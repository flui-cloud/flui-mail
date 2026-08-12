import type { MailDomainSummary, MailIncident, MailKpi, MailSenderSummary } from './contract';
import { COMPLAINT_CEILING } from './health';

/**
 * One message is a bounce. Two in a row from the same sender is a pattern.
 *
 * Without a floor the banner fires on a single typo'd recipient, and a banner
 * that cries wolf is worse than no banner: the next one, the real one, gets
 * skipped. The Applications table still marks the sender as failing immediately
 * — the floor governs only what is loud enough to sit at the top of the screen.
 */
const INCIDENT_MIN_MESSAGES = 2;

export interface IncidentInput {
  senders: readonly MailSenderSummary[];
  domains: readonly MailDomainSummary[];
  kpis: readonly MailKpi[];
}

/**
 * Pick the one thing to say first, or say nothing.
 *
 * Ordered by consequence, not by severity in the abstract: mail that is not
 * arriving beats mail that is arriving unauthenticated, which beats mail that
 * is arriving and being marked as spam. Returning null is a real answer — a
 * console with nothing wrong should look like a console with nothing wrong,
 * not manufacture a headline to fill the space.
 */
export function selectIncident(input: IncidentInput): MailIncident | null {
  return senderDown(input.senders) ?? domainBroken(input.domains) ?? complaints(input.kpis);
}

function senderDown(senders: readonly MailSenderSummary[]): MailIncident | null {
  const down = senders
    .filter((s) => s.status === 'failing' && s.sent >= INCIDENT_MIN_MESSAGES)
    // Widest blast radius first: the sender losing the most mail is the one to name.
    .sort((a, b) => b.sent - a.sent || a.from.localeCompare(b.from));

  const worst = down[0];
  if (!worst) return null;

  const name = worst.application?.applicationName ?? worst.from;
  const also =
    down.length > 1
      ? ` ${down.length - 1} other sender${down.length > 2 ? 's are' : ' is'} also failing.`
      : '';

  return {
    kind: 'sender-down',
    title: `${name} has stopped delivering`,
    detail: (worst.lastError ?? `${worst.sent} messages sent, none delivered.`) + also,
    subject: worst.from,
    // The last success is the honest start of the outage. With no success in the
    // window, the first refusal we hold is as far back as the data can see.
    since: worst.lastDeliveredAt ?? worst.lastErrorAt,
  };
}

function domainBroken(domains: readonly MailDomainSummary[]): MailIncident | null {
  const broken = domains
    .filter((d) => d.sent > 0 && (d.spf !== 'ok' || d.dkim !== 'ok'))
    .sort((a, b) => b.sent - a.sent || a.domain.localeCompare(b.domain));

  const worst = broken[0];
  if (!worst) return null;

  const missing = [worst.spf !== 'ok' ? 'SPF' : null, worst.dkim !== 'ok' ? 'DKIM' : null]
    .filter(Boolean)
    .join(' and ');

  return {
    kind: 'domain-broken',
    title: `${worst.domain} is sending unauthenticated mail`,
    detail:
      `${missing} ${missing.includes('and') ? 'do' : 'does'} not check out for this domain, ` +
      'and receivers are free to refuse or spam-file anything it sends.',
    subject: worst.domain,
    since: null,
  };
}

function complaints(kpis: readonly MailKpi[]): MailIncident | null {
  const complained = kpis.find((k) => k.id === 'complained');
  if (!complained || complained.tone !== 'bad' || complained.rate === null) return null;

  return {
    kind: 'complaint-rate',
    title: 'Recipients are marking this mail as spam',
    detail:
      `${pct(complained.rate)} of messages drew a complaint. Google asks senders to stay ` +
      `below ${pct(COMPLAINT_CEILING)} and treats crossing it as grounds for filtering.`,
    subject: 'complaint-rate',
    since: null,
  };
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}
