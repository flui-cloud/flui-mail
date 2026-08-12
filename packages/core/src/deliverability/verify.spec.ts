import { ObservedRecord, RequiredRecord } from '../types';
import { isDeliverable, outstanding, verifyRecords } from './verify';

const DOMAIN = 'example.com';

const SPF: RequiredRecord = {
  purpose: 'spf',
  kind: 'TXT',
  name: DOMAIN,
  value: 'v=spf1 include:spf.tem.scw.cloud ~all',
};
const DKIM: RequiredRecord = {
  purpose: 'dkim',
  kind: 'TXT',
  name: `sel._domainkey.${DOMAIN}`,
  value: 'v=DKIM1; k=rsa; p=MIGfMA0G',
};
const DMARC: RequiredRecord = {
  purpose: 'dmarc',
  kind: 'TXT',
  name: `_dmarc.${DOMAIN}`,
  value: 'v=DMARC1; p=none',
};

function published(entries: Array<[string, string, ObservedRecord['kind']?, number?]>) {
  const map = new Map<string, ObservedRecord[]>();
  for (const [name, value, kind = 'TXT', priority] of entries) {
    const key = name.toLowerCase();
    const record: ObservedRecord = { kind, name, value, ...(priority === undefined ? {} : { priority }) };
    map.set(key, [...(map.get(key) ?? []), record]);
  }
  return map;
}

describe('SPF verification', () => {
  it('accepts a record that authorises us alongside other senders', () => {
    const observed = published([[DOMAIN, 'v=spf1 include:mailgun.org include:spf.tem.scw.cloud -all']]);
    expect(verifyRecords([SPF], observed)[0]?.verdict).toBe('ok');
  });

  it('rejects a record that does not authorise us', () => {
    const observed = published([[DOMAIN, 'v=spf1 include:mailgun.org -all']]);
    expect(verifyRecords([SPF], observed)[0]?.verdict).toBe('mismatch');
  });

  it('reports missing when nothing is published', () => {
    expect(verifyRecords([SPF], published([]))[0]?.verdict).toBe('missing');
  });

  it('fails a domain with two SPF records even when one of them is right', () => {
    const observed = published([
      [DOMAIN, 'v=spf1 include:spf.tem.scw.cloud ~all'],
      [DOMAIN, 'v=spf1 include:mailgun.org ~all'],
    ]);
    const check = verifyRecords([SPF], observed)[0];
    expect(check?.verdict).toBe('mismatch');
    expect(check?.note).toMatch(/only one/i);
  });
});

describe('DKIM verification', () => {
  it('requires the exact key', () => {
    expect(verifyRecords([DKIM], published([[DKIM.name, DKIM.value]]))[0]?.verdict).toBe('ok');
    expect(
      verifyRecords([DKIM], published([[DKIM.name, 'v=DKIM1; k=rsa; p=SOMETHINGELSE']]))[0]?.verdict,
    ).toBe('mismatch');
  });

  it('tolerates the whitespace a resolver introduces', () => {
    expect(verifyRecords([DKIM], published([[DKIM.name, 'v=DKIM1;  k=rsa;   p=MIGfMA0G ']]))[0]?.verdict).toBe('ok');
  });
});

describe('DMARC verification', () => {
  it("accepts the owner's own policy rather than demanding ours", () => {
    const check = verifyRecords([DMARC], published([[DMARC.name, 'v=DMARC1; p=reject; rua=mailto:x@example.com']]))[0];
    expect(check?.verdict).toBe('ok');
    expect(check?.note).toMatch(/different policy/i);
  });

  it('reports missing when there is no DMARC record', () => {
    expect(verifyRecords([DMARC], published([]))[0]?.verdict).toBe('missing');
  });
});

describe('MX verification', () => {
  const MX: RequiredRecord = { purpose: 'mx', kind: 'MX', name: DOMAIN, value: 'mx.tem.scw.cloud', priority: 10 };

  it('matches on value and priority, ignoring the trailing dot', () => {
    expect(verifyRecords([MX], published([[DOMAIN, 'mx.tem.scw.cloud.', 'MX', 10]]))[0]?.verdict).toBe('ok');
  });

  it('does not accept the right host at the wrong priority', () => {
    expect(verifyRecords([MX], published([[DOMAIN, 'mx.tem.scw.cloud', 'MX', 50]]))[0]?.verdict).toBe('mismatch');
  });
});

describe('the overall verdict', () => {
  it('is deliverable on SPF + DKIM alone — DMARC only asks for reports', () => {
    const observed = published([
      [DOMAIN, SPF.value],
      [DKIM.name, DKIM.value],
    ]);
    const checks = verifyRecords([SPF, DKIM, DMARC], observed);
    expect(isDeliverable(checks)).toBe(true);
    expect(outstanding(checks).map((c) => c.record.purpose)).toEqual(['dmarc']);
  });

  it('is not deliverable while DKIM is missing', () => {
    const checks = verifyRecords([SPF, DKIM], published([[DOMAIN, SPF.value]]));
    expect(isDeliverable(checks)).toBe(false);
  });

  it('refuses to call a domain proven when nothing was ever demanded of it', () => {
    expect(isDeliverable([])).toBe(false);
    expect(isDeliverable(verifyRecords([DMARC], published([[DMARC.name, DMARC.value]])))).toBe(false);
  });

  it('accepts DKIM alone, because some providers never ask for SPF', () => {
    // Brevo's domain configuration returns a verification TXT, a DKIM key and a
    // DMARC suggestion — no SPF record. Demanding one anyway would report a
    // correctly authenticated domain as broken for good.
    const checks = verifyRecords([DKIM, DMARC], published([[DKIM.name, DKIM.value]]));
    expect(isDeliverable(checks)).toBe(true);
  });

  it('still fails when the only authenticating record asked for is missing', () => {
    expect(isDeliverable(verifyRecords([DKIM], published([])))).toBe(false);
  });

  it('ignores a record published under the wrong type', () => {
    const observed = published([[DKIM.name, DKIM.value, 'CNAME']]);
    expect(verifyRecords([DKIM], observed)[0]?.verdict).toBe('missing');
  });
});
