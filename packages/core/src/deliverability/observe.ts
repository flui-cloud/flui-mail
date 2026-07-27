import { DnsRecordKind, ObservedRecord, RequiredRecord } from '../types';
import { DnsLookup, ObservedByName } from '../seams/dns';
import { RecordCheck, verifyRecords } from './verify';

/**
 * Read back, from the public internet, exactly the names the provider asked for.
 *
 * Deliberately driven by the required list rather than by a zone dump: it is
 * the only way to ask the question that matters — *does what the world resolves
 * satisfy what the provider demanded* — and it works identically whether or not
 * we have any access to the zone at all.
 *
 * A resolver failure is allowed to propagate. Reporting a record as `missing`
 * because we could not ask is the kind of answer that sends someone to re-add a
 * record they already published, and then to wonder why nothing changed.
 */
export async function observeRecords(
  lookup: DnsLookup,
  required: readonly RequiredRecord[],
): Promise<ObservedByName> {
  const wanted = new Map<string, { name: string; kind: DnsRecordKind }>();
  for (const record of required) {
    const name = record.name.replace(/\.$/, '');
    const key = `${record.kind}:${name.toLowerCase()}`;
    if (!wanted.has(key)) wanted.set(key, { name, kind: record.kind });
  }

  const observed = new Map<string, ObservedRecord[]>();
  await Promise.all(
    [...wanted.values()].map(async ({ name, kind }) => {
      const found = await read(lookup, name, kind);
      const key = name.toLowerCase();
      observed.set(key, [...(observed.get(key) ?? []), ...found]);
    }),
  );
  return observed;
}

/** Look up and judge in one step, so nobody verifies against a stale reading. */
export async function verifyPublished(
  lookup: DnsLookup,
  required: readonly RequiredRecord[],
): Promise<RecordCheck[]> {
  return verifyRecords(required, await observeRecords(lookup, required));
}

async function read(lookup: DnsLookup, name: string, kind: DnsRecordKind): Promise<ObservedRecord[]> {
  if (kind === 'MX') {
    const found = await lookup.mx(name);
    return found.map((m) => ({ kind, name, value: m.value, priority: m.priority }));
  }
  const found = kind === 'CNAME' ? await lookup.cname(name) : await lookup.txt(name);
  return found.map((value) => ({ kind, name, value }));
}
