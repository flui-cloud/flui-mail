import { DnsResolverLike, NodeDnsLookup } from './dns-lookup';

/** A DKIM key is always past 255 characters, so it always arrives in pieces. */
const KEY_HEAD = 'v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA';
const KEY_TAIL = 'q7Yl3xVn0Kd8sWpZfR2tGmHbNcJvUxLpQeAiOoSdFgHjKlZxCvBnMaQwErTyUi';

function resolver(answers: Partial<DnsResolverLike>): DnsResolverLike {
  const absent = (code: string) => async () => {
    throw Object.assign(new Error(code), { code });
  };
  return {
    resolveTxt: answers.resolveTxt ?? absent('ENODATA'),
    resolveMx: answers.resolveMx ?? absent('ENODATA'),
    resolveCname: answers.resolveCname ?? absent('ENODATA'),
  };
}

describe('reading TXT', () => {
  it('joins a split record with nothing between the chunks', async () => {
    const lookup = new NodeDnsLookup({
      resolver: resolver({ resolveTxt: async () => [[KEY_HEAD, KEY_TAIL]] }),
    });
    expect(await lookup.txt('sel._domainkey.example.com')).toEqual([KEY_HEAD + KEY_TAIL]);
  });

  it('keeps several records apart', async () => {
    const lookup = new NodeDnsLookup({
      resolver: resolver({ resolveTxt: async () => [['v=spf1 -all'], ['google-site-verification=x']] }),
    });
    expect(await lookup.txt('example.com')).toHaveLength(2);
  });
});

describe('when there is nothing there', () => {
  it('answers empty — a record that is not published is not an error', async () => {
    for (const code of ['ENODATA', 'ENOTFOUND']) {
      const lookup = new NodeDnsLookup({
        resolver: resolver({
          resolveTxt: async () => {
            throw Object.assign(new Error(code), { code });
          },
        }),
      });
      expect(await lookup.txt('example.com')).toEqual([]);
    }
  });

  it('propagates a resolver that failed to answer at all', async () => {
    const lookup = new NodeDnsLookup({
      resolver: resolver({
        resolveTxt: async () => {
          throw Object.assign(new Error('ESERVFAIL'), { code: 'ESERVFAIL' });
        },
      }),
    });
    await expect(lookup.txt('example.com')).rejects.toThrow(/ESERVFAIL/);
  });
});

describe('reading MX and CNAME', () => {
  it('renames `exchange` to the value the rest of the package compares', async () => {
    const lookup = new NodeDnsLookup({
      resolver: resolver({ resolveMx: async () => [{ exchange: 'mx.tem.scw.cloud', priority: 10 }] }),
    });
    expect(await lookup.mx('example.com')).toEqual([{ value: 'mx.tem.scw.cloud', priority: 10 }]);
  });

  it('reads the CNAME some relays use for DKIM', async () => {
    const lookup = new NodeDnsLookup({
      resolver: resolver({ resolveCname: async () => ['sel.dkim.relay.example'] }),
    });
    expect(await lookup.cname('sel._domainkey.example.com')).toEqual(['sel.dkim.relay.example']);
  });
});
