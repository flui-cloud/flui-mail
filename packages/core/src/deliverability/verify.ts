import { ObservedRecord, RequiredRecord } from '../types';
import { ObservedByName } from '../seams/dns';
import { findSpf, hasSpfInclude } from './spf';

/**
 * Does what is published actually satisfy what the provider asked for?
 *
 * Pure: it compares two lists and returns a verdict. Reading DNS is the caller's
 * job through the `DnsLookup` seam — which keeps the part that is easy to get
 * subtly wrong (the comparison) testable without a network.
 *
 * The comparison is not string equality, because the four record types fail
 * differently and a naive match reports healthy domains as broken:
 *
 * - **spf** — the domain's single record must *contain* the provider's
 *   `include:`. Demanding an exact value would fail every domain that also sends
 *   through anything else, and "fix" it by clobbering the other senders.
 * - **dkim** — the published key must match exactly; a key that differs is a key
 *   that does not verify.
 * - **dmarc** — presence of a `v=DMARC1` record is what is being asked for. The
 *   policy inside it (`p=none` vs `p=reject`) is the domain owner's decision and
 *   not something to overwrite.
 * - **mx / verification** — exact value, and for MX the priority too.
 */
export type RecordVerdict = 'ok' | 'missing' | 'mismatch';

export interface RecordCheck {
  record: RequiredRecord;
  verdict: RecordVerdict;
  observed: string[];
  /** Set when the finding needs explaining rather than just showing. */
  note?: string;
}

export function verifyRecords(
  required: readonly RequiredRecord[],
  observed: ObservedByName,
): RecordCheck[] {
  return required.map((record) => check(record, valuesAt(observed, record)));
}

/**
 * SPF and DKIM are what make mail authenticate; DMARC only asks receivers to
 * report on them. So a domain with both of the first two is deliverable even
 * while DMARC is still missing — and saying otherwise would block a setup that
 * works.
 *
 * Both must be *present* as well as satisfied. Without that, a provider that
 * states no requirements at all — a plain relay, or one that verifies domains
 * in its own console — would produce an empty list of checks that passes
 * vacuously, and the answer to "is this domain proven?" would come back yes
 * having proven nothing.
 */
export function isDeliverable(checks: readonly RecordCheck[]): boolean {
  const authenticating = checks.filter((c) => c.record.purpose === 'spf' || c.record.purpose === 'dkim');
  const purposes = new Set(authenticating.map((c) => c.record.purpose));
  return (
    purposes.has('spf') && purposes.has('dkim') && authenticating.every((c) => c.verdict === 'ok')
  );
}

export function outstanding(checks: readonly RecordCheck[]): RecordCheck[] {
  return checks.filter((c) => c.verdict !== 'ok');
}

function check(record: RequiredRecord, observed: ObservedRecord[]): RecordCheck {
  const values = observed.map((o) => o.value);
  if (record.purpose === 'spf') return checkSpf(record, values);
  if (record.purpose === 'dmarc') return checkDmarc(record, values);
  if (record.kind === 'MX') return checkMx(record, observed, values);

  if (!values.length) return { record, verdict: 'missing', observed: values };
  // A CNAME target is a hostname, so the root dot a resolver appends is not a
  // difference; a TXT value is opaque and every character of it counts.
  const normalise = record.kind === 'CNAME' ? (v: string) => collapse(v).replace(/\.$/, '') : collapse;
  const match = values.some((v) => normalise(v) === normalise(record.value));
  return { record, verdict: match ? 'ok' : 'mismatch', observed: values };
}

function checkSpf(record: RequiredRecord, values: string[]): RecordCheck {
  const { record: published, duplicates } = findSpf(values);
  if (!published) return { record, verdict: 'missing', observed: values };

  const include = includeTarget(record.value);
  const satisfied = include ? hasSpfInclude(published, include) : collapse(published) === collapse(record.value);
  const verdict: RecordVerdict = satisfied ? 'ok' : 'mismatch';
  if (duplicates > 0) {
    return {
      record,
      verdict: 'mismatch',
      observed: values,
      note: `${duplicates + 1} SPF records are published; a domain may have only one, and receivers treat several as a permanent error. Merge them into a single record.`,
    };
  }
  return { record, verdict, observed: values };
}

/** Any valid DMARC record satisfies the requirement — the policy is the owner's. */
function checkDmarc(record: RequiredRecord, values: string[]): RecordCheck {
  const published = values.find((v) => v.trim().toLowerCase().startsWith('v=dmarc1'));
  if (!published) return { record, verdict: 'missing', observed: values };
  return {
    record,
    verdict: 'ok',
    observed: values,
    ...(collapse(published) === collapse(record.value)
      ? {}
      : { note: 'A DMARC record is published with a different policy than suggested; kept as-is.' }),
  };
}

function checkMx(record: RequiredRecord, observed: ObservedRecord[], values: string[]): RecordCheck {
  const match = observed.some(
    (o) =>
      collapse(o.value).replace(/\.$/, '') === collapse(record.value).replace(/\.$/, '') &&
      (record.priority === undefined || o.priority === record.priority),
  );
  if (match) return { record, verdict: 'ok', observed: values };
  return { record, verdict: values.length ? 'mismatch' : 'missing', observed: values };
}

/** `v=spf1 include:foo.example ~all` → `foo.example`. */
function includeTarget(value: string): string | null {
  const found = value
    .trim()
    .split(/\s+/)
    .find((term) => term.toLowerCase().startsWith('include:'));
  return found ? found.slice('include:'.length) : null;
}

function valuesAt(observed: ObservedByName, record: RequiredRecord): ObservedRecord[] {
  const key = record.name.replace(/\.$/, '').toLowerCase();
  return (observed.get(key) ?? []).filter((o) => o.kind === record.kind);
}

/** DNS is case-insensitive in names and tolerant of whitespace in TXT chunks. */
function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}
