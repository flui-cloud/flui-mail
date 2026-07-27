import { DnsLookup } from '../seams/dns';
import { RequiredRecord } from '../types';
import { observeRecords, verifyPublished } from './observe';
import { isDeliverable } from './verify';

const DOMAIN = 'example.com';
const SPF: RequiredRecord = { purpose: 'spf', kind: 'TXT', name: DOMAIN, value: 'v=spf1 include:spf.tem.scw.cloud ~all' };
const DKIM: RequiredRecord = {
  purpose: 'dkim',
  kind: 'TXT',
  name: `sel._domainkey.${DOMAIN}`,
  value: 'v=DKIM1; k=rsa; p=KEY',
};
const MX: RequiredRecord = { purpose: 'mx', kind: 'MX', name: DOMAIN, value: 'mx.tem.scw.cloud', priority: 10 };

function stubLookup(zone: Record<string, string[]>): { lookup: DnsLookup; asked: string[] } {
  const asked: string[] = [];
  const lookup: DnsLookup = {
    async txt(name) {
      asked.push(`TXT ${name}`);
      return zone[name] ?? [];
    },
    async mx(name) {
      asked.push(`MX ${name}`);
      return (zone[`MX ${name}`] ?? []).map((value) => ({ value, priority: 10 }));
    },
    async cname(name) {
      asked.push(`CNAME ${name}`);
      return zone[`CNAME ${name}`] ?? [];
    },
  };
  return { lookup, asked };
}

describe('observing what is published', () => {
  it('asks for each name once per type, and keys by name', async () => {
    const { lookup, asked } = stubLookup({ [DOMAIN]: [SPF.value] });
    const observed = await observeRecords(lookup, [SPF, MX, { ...SPF, name: 'EXAMPLE.COM.' }]);

    // Same name in three spellings and two types: two questions, not three.
    expect(asked.sort()).toEqual([`MX ${DOMAIN}`, `TXT ${DOMAIN}`]);
    expect(observed.get(DOMAIN)?.map((r) => r.kind).sort()).toEqual(['TXT']);
  });

  it('routes each type to the right query and carries MX priority through', async () => {
    const { lookup, asked } = stubLookup({ [`MX ${DOMAIN}`]: ['mx.tem.scw.cloud'] });
    const observed = await observeRecords(lookup, [MX, { ...DKIM, kind: 'CNAME' }]);

    expect(asked).toContain(`CNAME sel._domainkey.${DOMAIN}`);
    expect(observed.get(DOMAIN)?.[0]).toEqual({
      kind: 'MX',
      name: DOMAIN,
      value: 'mx.tem.scw.cloud',
      priority: 10,
    });
  });

  it('lets a resolver failure through rather than calling the record missing', async () => {
    const lookup: DnsLookup = {
      async txt() {
        throw new Error('ESERVFAIL');
      },
      async mx() {
        return [];
      },
      async cname() {
        return [];
      },
    };
    await expect(observeRecords(lookup, [SPF])).rejects.toThrow(/ESERVFAIL/);
  });
});

describe('looking up and judging in one step', () => {
  it('reaches a verdict from what the world resolves', async () => {
    const { lookup } = stubLookup({
      [DOMAIN]: ['v=spf1 include:mailgun.org include:spf.tem.scw.cloud -all'],
      [DKIM.name]: [DKIM.value],
    });
    const checks = await verifyPublished(lookup, [SPF, DKIM]);
    expect(checks.map((c) => c.verdict)).toEqual(['ok', 'ok']);
    expect(isDeliverable(checks)).toBe(true);
  });

  it('accepts a DKIM CNAME whether or not the resolver appends the root dot', async () => {
    const { lookup } = stubLookup({ [`CNAME ${DKIM.name}`]: ['sel.dkim.relay.example.'] });
    const target: RequiredRecord = { ...DKIM, kind: 'CNAME', value: 'sel.dkim.relay.example' };
    expect((await verifyPublished(lookup, [target]))[0]?.verdict).toBe('ok');
  });
});
