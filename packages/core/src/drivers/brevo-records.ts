import { RequiredRecord } from '../types';
import type { RecordVerdict } from '../deliverability/verify';

/**
 * Which of our record purposes each key of Brevo's `dns_records` object is.
 *
 * Brevo names DKIM three ways at once and only two of them are real: it still
 * emits `dkim_record`, always `null`, and issues the key as a **pair of CNAMEs**
 * under `dkim1Record` / `dkim2Record`. Reading only the legacy name yields a
 * domain that publishes its verification and DMARC records, satisfies both, and
 * is refused anyway — with a message naming a DKIM record the caller was never
 * told to add. Both halves are required: the second exists so Brevo can rotate
 * the key without a gap, and a domain carrying one of them does not
 * authenticate.
 *
 * Mixed casing across the keys is Brevo's, not a transcription slip.
 */
export const RECORD_PURPOSES = {
  brevo_code: 'verification',
  dkim_record: 'dkim',
  dkim1Record: 'dkim',
  dkim2Record: 'dkim',
  dmarc_record: 'dmarc',
} as const;

export interface BrevoDnsRecord {
  host_name: string;
  type: string;
  value: string;
  status: boolean;
}

export interface BrevoDomain {
  id?: number;
  domain_name?: string;
  /** Present on the list endpoint, where the field is called `domain`. */
  domain?: string;
  verified?: boolean;
  authenticated?: boolean;
  dns_records?: Partial<Record<keyof typeof RECORD_PURPOSES, BrevoDnsRecord>>;
}

/** What Brevo reported for one record, plus whether it says the record is live. */
export interface BrevoRequiredRecord extends RequiredRecord {
  satisfied: boolean;
}

/**
 * What a purpose is worth, or nothing at all when Brevo asked for no such
 * record. Both DKIM halves have to hold: a domain carrying one of the pair does
 * not authenticate, so the weaker of the two is the answer for the set.
 *
 * `pending` rather than `missing` on a negative: Brevo's per-record flag says
 * whether *it* has accepted the record, not whether the record is in DNS.
 */
export function verdictFor(
  records: readonly BrevoRequiredRecord[],
  purpose: RequiredRecord['purpose'],
  key: 'dkim' | 'dmarc',
): { dkim?: RecordVerdict } | { dmarc?: RecordVerdict } {
  const held = records.filter((r) => r.purpose === purpose);
  if (!held.length) return {};
  return { [key]: held.every((r) => r.satisfied) ? 'ok' : 'pending' };
}

/**
 * Every key Brevo actually named, mapped or not.
 *
 * A diagnostic, and an earned one: this driver has already shipped two silent
 * drops — a record published under a doubled name, and a collection read as an
 * error — and both looked from outside like the provider simply being slow. A
 * key Brevo returns and this file has no case for would fail the same way, so
 * the raw list travels with the status and the host can say "it named three
 * records and we understood two" instead of waiting for a refusal to explain it.
 */
export function recordKeysFrom(brevo: BrevoDomain): string[] {
  return Object.keys(brevo.dns_records ?? {});
}

/**
 * Brevo's records, turned into fully-qualified ones.
 *
 * The whole point of this function is `host_name`. Brevo returns it **relative
 * and sometimes with a trailing dot** — `mail._domainkey.` for DKIM, `_dmarc`
 * for DMARC, and the empty string for the apex — while `RequiredRecord.name`
 * is fully qualified everywhere else in this package. Publishing
 * `mail._domainkey.` as written creates a record at the zone root under a name
 * with a dot in it, which resolves to nothing and looks right in a zone file.
 */
export function recordsFor(domain: string, brevo: BrevoDomain): BrevoRequiredRecord[] {
  const records = brevo.dns_records ?? {};
  return (Object.keys(RECORD_PURPOSES) as (keyof typeof RECORD_PURPOSES)[])
    .map((key): BrevoRequiredRecord | null => {
      const record = records[key];
      if (!record) return null;
      return {
        purpose: RECORD_PURPOSES[key],
        kind: (record.type?.toUpperCase() === 'TXT' ? 'TXT' : 'CNAME') as 'TXT' | 'CNAME',
        name: fqdn(record.host_name, domain),
        value: record.value,
        satisfied: record.status === true,
      };
    })
    .filter((r): r is BrevoRequiredRecord => r !== null);
}

/**
 * Brevo's `host_name`, resolved against the domain it belongs to.
 *
 * The subtlety that matters: Brevo names a record relative to the
 * **registrable domain, not to the subdomain being registered.** Register
 * `mail.example.com` and it answers `mail` for the verification TXT and
 * `_dmarc.mail` for DMARC — both already carrying the `mail` label. Appending
 * the whole domain to those yields `mail.mail.example.com`, which publishes
 * without any error, resolves to nothing, and leaves the domain unverified for
 * ever. Nothing downstream can catch it: the zone write succeeds, the provider
 * simply never sees its record, and every message is refused with a reason
 * that talks about the sender rather than about DNS.
 *
 * So the join overlaps rather than concatenates — the longest tail of the host
 * name that is already the head of the domain is counted once.
 */
function fqdn(hostName: string, domain: string): string {
  let relative = (hostName ?? '').trim();
  while (relative.endsWith('.')) relative = relative.slice(0, -1);
  if (!relative || relative === '@') return domain;
  if (relative === domain || relative.endsWith(`.${domain}`)) return relative;

  const host = relative.split('.');
  const target = domain.split('.');
  return [...host, ...target.slice(overlap(host, target))].join('.');
}

/** How many leading labels of `target` the tail of `host` already spells. */
function overlap(host: string[], target: string[]): number {
  for (let n = Math.min(host.length, target.length); n > 0; n -= 1) {
    if (host.slice(-n).every((label, i) => label === target[i])) return n;
  }
  return 0;
}

/** The list endpoint names it `domain`, the single read names it `domain_name`. */
export function nameOf(brevo: BrevoDomain): string | undefined {
  return brevo.domain_name ?? brevo.domain;
}
