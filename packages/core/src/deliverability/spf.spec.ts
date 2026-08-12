import {
  findSpf,
  hasSpfInclude,
  mergeSpfInclude,
  removeSpfInclude,
  spfLookupCount,
} from './spf';

describe('finding the SPF record', () => {
  it('picks the SPF record out of unrelated TXT values', () => {
    const state = findSpf(['google-site-verification=abc', 'v=spf1 include:a.example ~all']);
    expect(state.record).toBe('v=spf1 include:a.example ~all');
    expect(state.duplicates).toBe(0);
  });

  it('reports duplicates, because two SPF records break the domain', () => {
    const state = findSpf(['v=spf1 include:a.example ~all', 'v=spf1 include:b.example ~all']);
    expect(state.duplicates).toBe(1);
  });

  it('reassembles a value the resolver split into quoted chunks', () => {
    // Anything past 255 characters arrives this way — every DKIM key does.
    expect(findSpf(['"v=spf1 include:a.example" " ~all"']).record).toBe('v=spf1 include:a.example ~all');
  });

  it('returns null rather than throwing when nothing is published', () => {
    expect(findSpf([]).record).toBeNull();
    expect(findSpf(['unrelated']).record).toBeNull();
  });
});

describe('merging an include', () => {
  it('creates a record when the domain has none', () => {
    expect(mergeSpfInclude(null, 'spf.tem.scw.cloud')).toBe('v=spf1 include:spf.tem.scw.cloud ~all');
  });

  it('inserts BEFORE the all mechanism, which would otherwise swallow it', () => {
    expect(mergeSpfInclude('v=spf1 include:other.example -all', 'spf.tem.scw.cloud')).toBe(
      'v=spf1 include:other.example include:spf.tem.scw.cloud -all',
    );
  });

  it('keeps every sender the domain already had', () => {
    const merged = mergeSpfInclude('v=spf1 ip4:198.51.100.0/24 include:mailgun.org ~all', 'spf.tem.scw.cloud');
    expect(merged).toContain('ip4:198.51.100.0/24');
    expect(merged).toContain('include:mailgun.org');
    expect(merged).toContain('include:spf.tem.scw.cloud');
  });

  it('is idempotent — running setup twice must not duplicate the term', () => {
    const once = mergeSpfInclude('v=spf1 ~all', 'spf.tem.scw.cloud');
    expect(mergeSpfInclude(once, 'spf.tem.scw.cloud')).toBe(once);
    expect(mergeSpfInclude(once, 'SPF.TEM.SCW.CLOUD')).toBe(once);
  });

  it('appends when there is no all mechanism at all', () => {
    expect(mergeSpfInclude('v=spf1 mx', 'a.example')).toBe('v=spf1 mx include:a.example');
  });

  it('handles every flavour of the all mechanism', () => {
    for (const all of ['~all', '-all', '?all', '+all', 'all']) {
      expect(mergeSpfInclude(`v=spf1 ${all}`, 'a.example')).toBe(`v=spf1 include:a.example ${all}`);
    }
  });
});

describe('include detection', () => {
  it('matches case-insensitively and ignores lookalikes', () => {
    expect(hasSpfInclude('v=spf1 include:A.Example ~all', 'a.example')).toBe(true);
    expect(hasSpfInclude('v=spf1 include:a.example.net ~all', 'a.example')).toBe(false);
    expect(hasSpfInclude(null, 'a.example')).toBe(false);
  });
});

describe('the ten-lookup limit', () => {
  it('counts only the terms that cost a DNS query', () => {
    const record = 'v=spf1 ip4:198.51.100.1 include:a.example include:b.example a mx ~all';
    // ip4 and ~all are free; the other four are not.
    expect(spfLookupCount(record)).toBe(4);
  });

  it('sees a record that has gone over the limit', () => {
    const includes = Array.from({ length: 11 }, (_, i) => `include:s${i}.example`).join(' ');
    expect(spfLookupCount(`v=spf1 ${includes} ~all`)).toBeGreaterThan(10);
  });
});

describe('removeSpfInclude', () => {
  it('takes out only our term and leaves the rest of the record standing', () => {
    // The record was very likely not ours: we added a term to what the domain
    // already published. Deleting it would deauthorise every other sender.
    const existing = 'v=spf1 include:spf.migadu.com include:_spf.tem.scaleway.com -all';

    expect(removeSpfInclude(existing, '_spf.tem.scaleway.com')).toBe(
      'v=spf1 include:spf.migadu.com -all',
    );
  });

  it('reports nothing to do rather than rewriting a record it did not change', () => {
    expect(removeSpfInclude('v=spf1 include:spf.migadu.com -all', '_spf.tem.scaleway.com')).toBeNull();
    expect(removeSpfInclude(null, '_spf.tem.scaleway.com')).toBeNull();
    expect(removeSpfInclude('   ', '_spf.tem.scaleway.com')).toBeNull();
  });

  it('matches the term however it was cased', () => {
    expect(removeSpfInclude('v=spf1 INCLUDE:_SPF.TEM.SCALEWAY.COM ~all', '_spf.tem.scaleway.com')).toBe(
      'v=spf1 ~all',
    );
  });

  it('keeps a record that our term emptied, rather than deleting it', () => {
    // Whether an SPF saying "nobody sends for this domain" should exist is the
    // operator's call, not a side effect of removing a provider.
    expect(removeSpfInclude('v=spf1 include:_spf.tem.scaleway.com -all', '_spf.tem.scaleway.com')).toBe(
      'v=spf1 -all',
    );
  });

  it('undoes exactly what the merge did', () => {
    const before = 'v=spf1 include:spf.migadu.com -all';
    const merged = mergeSpfInclude(before, '_spf.tem.scaleway.com');

    expect(removeSpfInclude(merged, '_spf.tem.scaleway.com')).toBe(before);
  });
});
