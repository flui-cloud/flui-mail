import { Resolver } from 'node:dns/promises';
import { DnsLookup } from '../seams/dns';

/**
 * The part of `node:dns` this needs, as a parameter — same reasoning as
 * `FetchLike` in the drivers. The chunk-joining below is where the bug hides,
 * and it should be provable without a network or a real zone.
 */
export interface DnsResolverLike {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<Array<{ exchange: string; priority: number }>>;
  resolveCname(name: string): Promise<string[]>;
}

export interface NodeDnsLookupOptions {
  /**
   * Resolvers to ask instead of the machine's own.
   *
   * Worth setting right after publishing a record: the local resolver has just
   * cached the answer that it does not exist, and will keep saying so for the
   * negative TTL — which reads exactly like a record that was never written.
   */
  servers?: string[];
  resolver?: DnsResolverLike;
}

/** Absent is a normal answer to "is this record published", not a failure. */
const ABSENT = new Set(['ENODATA', 'ENOTFOUND', 'NODATA', 'NOTFOUND']);

/**
 * `DnsLookup` over `node:dns`.
 *
 * Lives under the `/node` entry point rather than in the package index because
 * core is also consumed by a browser component, and a top-level `node:dns`
 * import would break its bundle for a resolver it can never call anyway.
 */
export class NodeDnsLookup implements DnsLookup {
  private readonly resolver: DnsResolverLike;

  constructor(options: NodeDnsLookupOptions = {}) {
    if (options.resolver) {
      this.resolver = options.resolver;
      return;
    }
    const resolver = new Resolver();
    if (options.servers?.length) resolver.setServers(options.servers);
    this.resolver = resolver;
  }

  async txt(name: string): Promise<string[]> {
    const records = await absentAsEmpty(this.resolver.resolveTxt(name));
    return records.map(join);
  }

  async mx(name: string): Promise<Array<{ value: string; priority: number }>> {
    const records = await absentAsEmpty(this.resolver.resolveMx(name));
    return records.map((r) => ({ value: r.exchange, priority: r.priority }));
  }

  async cname(name: string): Promise<string[]> {
    return absentAsEmpty(this.resolver.resolveCname(name));
  }
}

/**
 * A TXT record longer than 255 characters arrives as several strings, and they
 * are one value — concatenated with **nothing** between them. Every DKIM key is
 * long enough to be split this way, so joining on a space (or on anything at
 * all) produces a key that differs from the published one by exactly the
 * separator, and a domain that never verifies for a reason nothing displays.
 */
function join(chunks: string[]): string {
  return chunks.join('');
}

/**
 * Only "there is no such record" becomes an empty answer. A SERVFAIL or a
 * timeout is propagated: it means the question went unanswered, and reporting
 * that as `missing` sends someone to re-publish a record that is already there.
 */
async function absentAsEmpty<T>(query: Promise<T[]>): Promise<T[]> {
  try {
    return await query;
  } catch (error) {
    if (ABSENT.has((error as { code?: string })?.code ?? '')) return [];
    throw error;
  }
}
