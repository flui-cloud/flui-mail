import { DnsRecordKind, ObservedRecord, RequiredRecord } from '../types';

/**
 * Writing into a zone the operator controls.
 *
 * Optional on purpose: plenty of users keep DNS somewhere this cannot reach, and
 * that has to degrade to "here are the records, go and add them" rather than to
 * a dead end. Where it *is* available it removes the step people most reliably
 * get wrong — copying three long records by hand.
 *
 * The two hosts implement it differently and cannot share code: the local client
 * has `DnsProviderFactory` from `@flui-cloud/infra`, while the hosted platform
 * carries its own copy from before that package existed. Hence an interface.
 */
export interface DnsWriter {
  /** Idempotent: called repeatedly while waiting for a domain to verify. */
  upsert(record: RequiredRecord): Promise<void>;
  canWrite(domain: string): Promise<boolean>;
  /**
   * Undo what `upsert` published, for a domain being handed back.
   *
   * Optional, and deliberately not the mirror image of `upsert`: some of those
   * records were merged into ones the domain already had, and some may have
   * existed before we arrived. An implementation is expected to remove only
   * what is unambiguously its own and to report the rest as left in place —
   * quietly deleting an MX or a DMARC that predates us is a larger outage than
   * the one being undone.
   */
  retract?(records: readonly RequiredRecord[]): Promise<DnsRetraction>;
}

export interface DnsRetraction {
  /** Names removed or edited back, for the operator to see. */
  removed: string[];
  /** What was left alone, and why — never an empty explanation. */
  kept: Array<{ name: string; kind: DnsRecordKind; reason: string }>;
}

export const DNS_WRITER = Symbol('DNS_WRITER');

/**
 * Reading what the public internet sees.
 *
 * Distinct from `DnsWriter` on purpose. What the zone file says and what the
 * world resolves are not the same thing while a change propagates, and only the
 * second one decides whether mail authenticates. Verification must therefore
 * read through this, never through the zone API that just wrote the record.
 */
export interface DnsLookup {
  txt(name: string): Promise<string[]>;
  mx(name: string): Promise<Array<{ value: string; priority: number }>>;
  /** Some relays hand out DKIM as a CNAME so they can rotate the key themselves. */
  cname(name: string): Promise<string[]>;
}

export const DNS_LOOKUP = Symbol('DNS_LOOKUP');

/** Everything published at a name, however it was observed. */
export type ObservedByName = ReadonlyMap<string, ObservedRecord[]>;
