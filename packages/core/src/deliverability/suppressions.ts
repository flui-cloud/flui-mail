import {
  DeliveryEvent,
  MailAddress,
  SendScope,
  SuppressionEntry,
  SuppressionReason,
} from '../types';

/**
 * Not sending, as a deliverability discipline.
 *
 * Retrying an address that answered *no such mailbox*, or one that reported the
 * message as spam, is how a sending reputation is spent — and it is spent on
 * mail that by definition nobody will read. Providers keep their own
 * suppression lists for exactly this reason; this is the same list, kept where
 * the operator can see it and undo it.
 *
 * Everything here is pure. Where the list is stored is the `SuppressionStore`
 * seam's problem, because a laptop and a multi-tenant platform answer it
 * differently.
 */

/** Scaleway's own vocabulary, verified from its OpenAPI schema. */
export const PERMANENT_FLAGS = ['hard_bounce', 'mailbox_not_found', 'blocklisted'] as const;
export const TRANSIENT_FLAGS = ['soft_bounce', 'greylisted', 'mailbox_full'] as const;

export type FailureClass = 'permanent' | 'transient' | 'unknown';

/**
 * Highest wins when the same address arrives twice.
 *
 * `unsubscribe` sits below `bounce` on purpose: an address that unsubscribed
 * and later hard-bounced is a dead mailbox, and the wider entry has to be the
 * one that survives the fold. The reverse order would leave a bulk-only
 * suppression standing over an address nothing can reach.
 */
const SEVERITY: Record<SuppressionReason, number> = {
  complaint: 4,
  bounce: 3,
  unsubscribe: 2,
  manual: 1,
};

/**
 * Case is folded and surrounding space dropped.
 *
 * The local part of an address is formally case-sensitive, and no mail system
 * in service treats it that way. Comparing raw would let `User@example.com`
 * slip past a suppression created for `user@example.com` — which is not a near
 * miss but a full retry against an address already known to be dead.
 */
export function normaliseAddress(address: string): string {
  return address.trim().toLowerCase();
}

/**
 * Was the refusal final, or was it the receiver asking us to come back later?
 *
 * The receiving server's reply code is the authority: 5xx is permanent, 4xx is
 * temporary, and greylisting — the most common 4xx there is — is deliberately
 * designed to look like a failure the first time. Only when no code reached us
 * at all do the provider's own flags decide, which happens when the message was
 * blocked before anything was dialled.
 *
 * A provider that states permanence outright outranks all of it. Brevo and
 * ZeptoMail both distinguish a hard bounce from a soft one and neither passes
 * on a code, so their verdict is the only evidence there is — and it is better
 * evidence than a guess at prose, because they read the reply we never saw.
 */
export function classifyFailure(
  event: Pick<DeliveryEvent, 'code' | 'reason' | 'permanent'>,
): FailureClass {
  if (event.permanent !== undefined) return event.permanent ? 'permanent' : 'transient';
  if (event.code !== undefined && event.code >= 400 && event.code < 600) {
    return event.code >= 500 ? 'permanent' : 'transient';
  }

  const reason = (event.reason ?? '').toLowerCase();
  const enhanced = /\b([45])\.\d{1,3}\.\d{1,3}\b/.exec(reason);
  if (enhanced) return enhanced[1] === '5' ? 'permanent' : 'transient';

  const bare = /\b([45])\d{2}\b/.exec(reason);
  if (bare) return bare[1] === '5' ? 'permanent' : 'transient';

  if (TRANSIENT_FLAGS.some((flag) => reason.includes(flag))) return 'transient';
  if (PERMANENT_FLAGS.some((flag) => reason.includes(flag))) return 'permanent';
  return 'unknown';
}

/**
 * The event that ends correspondence with an address — or nothing.
 *
 * A complaint always ends it. A bounce ends it only when it was permanent, and
 * an unclassifiable failure never does: suppressing wrongly means a real person
 * stops receiving mail with no error anywhere and nobody notices, which is the
 * precise failure this whole system exists to make visible. Erring the other
 * way costs one wasted retry.
 *
 * The scope is where the three part company. A permanent bounce and a complaint
 * are verdicts about the address — the mailbox is gone, or the person does not
 * want to hear from this sender — and reach everything. An unsubscribe is a
 * verdict about a *list*: the mailbox works and the person is still waiting for
 * the password reset they just asked for, so it stops the newsletter and
 * nothing else.
 */
export function suppressionFrom(event: DeliveryEvent): SuppressionEntry | null {
  const base = {
    address: normaliseAddress(event.recipient),
    at: event.at,
    source: event.provider,
    ...(event.reason ? { detail: event.reason } : {}),
  };
  if (event.kind === 'complained') return { ...base, reason: 'complaint', scope: 'all' };
  if (event.kind === 'unsubscribed') return { ...base, reason: 'unsubscribe', scope: 'bulk' };
  if (event.kind === 'bounced' && classifyFailure(event) === 'permanent') {
    return { ...base, reason: 'bounce', scope: 'all' };
  }
  return null;
}

export function suppressionsFrom(events: readonly DeliveryEvent[]): SuppressionEntry[] {
  return mergeSuppressions([], events.map(suppressionFrom).filter((e): e is SuppressionEntry => e !== null));
}

/**
 * Fold two lists into one entry per address.
 *
 * The strongest reason wins, and among equals the earliest — so the record says
 * why sending stopped and when it stopped, rather than restating whichever
 * refusal happened to arrive most recently.
 */
export function mergeSuppressions(
  existing: readonly SuppressionEntry[],
  incoming: readonly SuppressionEntry[],
): SuppressionEntry[] {
  const byAddress = new Map<string, SuppressionEntry>();
  for (const raw of [...existing, ...incoming]) {
    const entry = { ...raw, address: normaliseAddress(raw.address) };
    const held = byAddress.get(entry.address);
    if (!held || outranks(entry, held)) byAddress.set(entry.address, entry);
  }
  return [...byAddress.values()];
}

/**
 * Does this entry stop *this* send?
 *
 * A `bulk` entry is invisible to transactional mail. That asymmetry is the
 * whole point of the scope: the person who unsubscribed from the newsletter
 * must still be able to reset their password.
 */
export function appliesTo(entry: SuppressionEntry, scope: SendScope): boolean {
  return entry.scope === 'all' || scope === 'bulk';
}

/**
 * Defaults to `transactional` — the narrower question, and the one a caller who
 * has not thought about scope is asking.
 */
export function isSuppressed(
  entries: readonly SuppressionEntry[],
  address: string,
  scope: SendScope = 'transactional',
): boolean {
  const wanted = normaliseAddress(address);
  return entries.some(
    (entry) => normaliseAddress(entry.address) === wanted && appliesTo(entry, scope),
  );
}

/**
 * Split recipients before a send rather than dropping the whole message: one
 * dead address in a list of five is no reason to withhold the other four, and
 * the caller still gets told which were held back and why.
 */
export function screenRecipients(
  to: readonly MailAddress[],
  entries: readonly SuppressionEntry[],
  scope: SendScope = 'transactional',
): { deliverable: MailAddress[]; suppressed: SuppressionEntry[] } {
  const held = new Map(
    entries
      .filter((entry) => appliesTo(entry, scope))
      .map((entry) => [normaliseAddress(entry.address), entry]),
  );
  const deliverable: MailAddress[] = [];
  const suppressed: SuppressionEntry[] = [];
  for (const address of to) {
    const entry = held.get(normaliseAddress(address.email));
    if (entry) suppressed.push(entry);
    else deliverable.push(address);
  }
  return { deliverable, suppressed };
}

function outranks(candidate: SuppressionEntry, held: SuppressionEntry): boolean {
  const gap = SEVERITY[candidate.reason] - SEVERITY[held.reason];
  return gap > 0 || (gap === 0 && candidate.at < held.at);
}
