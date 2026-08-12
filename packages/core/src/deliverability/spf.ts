/**
 * SPF, which is the record people break most often — and always the same way.
 *
 * A domain may publish exactly **one** SPF record. Adding a second one to
 * authorise a new sender does not add a sender: it makes the whole thing a
 * permanent error and receivers stop trusting any of it. So authorising a new
 * provider means *merging a term into the record that already exists*, never
 * appending a record — which is what this file is for.
 */
export const SPF_PREFIX = 'v=spf1';

/** Beyond ten DNS-querying terms a receiver returns permerror and stops. */
export const SPF_MAX_LOOKUPS = 10;

export interface SpfState {
  record: string | null;
  /**
   * How many extra SPF records are published. Anything above zero is already
   * broken, and merging into one of them will not fix it.
   */
  duplicates: number;
}

export function findSpf(txt: readonly string[]): SpfState {
  const records = txt
    .map(unquote)
    .filter((value) => value.toLowerCase().startsWith(SPF_PREFIX));
  return { record: records[0] ?? null, duplicates: Math.max(0, records.length - 1) };
}

/**
 * Add an `include:` term, preserving everything already there.
 *
 * Idempotent, and careful about position: the `all` mechanism is a catch-all, so
 * any term placed after it is dead. A merge that appends blindly authorises
 * nothing while looking exactly as if it did.
 */
export function mergeSpfInclude(existing: string | null, include: string): string {
  const term = `include:${include}`;
  if (!existing?.trim()) return `${SPF_PREFIX} ${term} ~all`;

  const parts = existing.trim().split(/\s+/);
  if (parts.some((p) => p.toLowerCase() === term.toLowerCase())) {
    return parts.join(' ');
  }
  const allAt = parts.findIndex(isAllMechanism);
  if (allAt < 0) return [...parts, term].join(' ');
  return [...parts.slice(0, allAt), term, ...parts.slice(allAt)].join(' ');
}

/**
 * Take one `include:` term back out, and nothing else.
 *
 * The exact inverse of the merge, and it has to be: the record being edited was
 * very likely not ours to begin with — we added a term to whatever the domain
 * already published. Deleting the record on the way out would deauthorise every
 * other sender the domain has, which is a far larger outage than the one being
 * undone, and it would happen quietly.
 *
 * Returns null when there is nothing to edit. When removing our term empties
 * the record of everything but `all`, the record is still returned rather than
 * deleted: whether an SPF saying "nobody sends for this domain" should exist is
 * the operator's call, and `-all` on a domain with no senders is a defensible
 * thing to keep.
 */
export function removeSpfInclude(existing: string | null, include: string): string | null {
  if (!existing?.trim()) return null;
  const term = `include:${include}`.toLowerCase();
  const parts = existing.trim().split(/\s+/);
  const kept = parts.filter((p) => p.toLowerCase() !== term);
  return kept.length === parts.length ? null : kept.join(' ');
}

export function hasSpfInclude(record: string | null, include: string): boolean {
  if (!record) return false;
  const term = `include:${include}`.toLowerCase();
  return record.trim().toLowerCase().split(/\s+/).includes(term);
}

/**
 * Count the terms that cost a DNS lookup. `include`, `a`, `mx`, `ptr`, `exists`
 * and `redirect` each spend one of the ten a receiver will perform; `ip4`, `ip6`
 * and `all` are free. Crossing the limit fails the domain silently — mail keeps
 * being accepted by lenient receivers and rejected by strict ones.
 */
export function spfLookupCount(record: string): number {
  return record
    .trim()
    .split(/\s+/)
    .filter((term) => {
      const bare = term.replace(/^[+\-~?]/, '').toLowerCase();
      return /^(include:|a$|a:|a\/|mx$|mx:|mx\/|ptr$|ptr:|exists:|redirect=)/.test(bare);
    }).length;
}

function isAllMechanism(term: string): boolean {
  return /^[+\-~?]?all$/i.test(term);
}

/**
 * A TXT value as resolvers hand it over: sometimes quoted, and — past 255
 * characters — split into chunks that must be joined with no separator. A DKIM
 * key is always long enough to hit this.
 */
function unquote(value: string): string {
  return value.replace(/"\s*"/g, '').replace(/^"|"$/g, '').trim();
}
