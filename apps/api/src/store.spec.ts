import type { DeliveryEvent } from '@flui-cloud/mail';
import { MailStore } from './store';

function event(over: Partial<DeliveryEvent> = {}): DeliveryEvent {
  return {
    kind: 'delivered',
    provider: 'scaleway-tem',
    messageId: 'm1',
    recipient: 'someone@example.net',
    from: 'app@acme.test',
    at: '2026-08-11T10:00:00.000Z',
    ...over,
  };
}

describe('MailStore — events', () => {
  let store: MailStore;

  beforeEach(() => {
    store = new MailStore(':memory:');
  });

  afterEach(() => store.close());

  it('keeps one row per message and recipient however often it is polled', () => {
    // The poller re-reads a window it has already seen, on purpose. Appending
    // would count the same message once per poll.
    store.recordEvents([event(), event(), event()]);

    expect(store.between(new Date('2026-08-01'), new Date('2026-08-12'))).toHaveLength(1);
  });

  it('moves a message forward when its verdict changes', () => {
    store.recordEvents([event({ kind: 'sent', at: '2026-08-11T10:00:00.000Z' })]);
    store.recordEvents([
      event({ kind: 'bounced', at: '2026-08-11T11:00:00.000Z', reason: '550 5.1.1 no such user' }),
    ]);

    const [row] = store.between(new Date('2026-08-01'), new Date('2026-08-12'));
    expect(row?.kind).toBe('bounced');
    expect(row?.reason).toBe('550 5.1.1 no such user');
  });

  it('refuses to move a verdict backwards', () => {
    // A reply arriving out of order must not overwrite a newer verdict with an
    // older one, or a bounced message sits there reported as delivered.
    store.recordEvents([event({ kind: 'bounced', at: '2026-08-11T11:00:00.000Z' })]);
    store.recordEvents([event({ kind: 'delivered', at: '2026-08-11T10:00:00.000Z' })]);

    expect(store.between(new Date('2026-08-01'), new Date('2026-08-12'))[0]?.kind).toBe('bounced');
  });

  it('normalises addresses, because a mailbox is not case-sensitive in practice', () => {
    store.recordEvents([event({ recipient: 'Someone@Example.NET', from: 'App@Acme.Test' })]);

    const [row] = store.between(new Date('2026-08-01'), new Date('2026-08-12'));
    expect(row?.recipient).toBe('someone@example.net');
    expect(row?.from).toBe('app@acme.test');
  });

  it('drops a row it could never window or deduplicate', () => {
    store.recordEvents([event({ messageId: '' }), event({ recipient: '' })]);

    expect(store.between(new Date('2026-08-01'), new Date('2026-08-12'))).toHaveLength(0);
  });

  it('deletes past retention and leaves the rest', () => {
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const fresh = new Date().toISOString();
    store.recordEvents([
      event({ messageId: 'old', at: old }),
      event({ messageId: 'fresh', at: fresh }),
    ]);

    expect(store.purge(30)).toBe(1);
    const left = store.between(new Date(Date.now() - 60 * 24 * 3600_000), new Date());
    expect(left.map((e) => e.messageId)).toEqual(['fresh']);
  });

  it('filters the activity page by outcome and by either address', () => {
    store.recordEvents([
      event({ messageId: 'a', kind: 'delivered', recipient: 'ok@example.net' }),
      event({ messageId: 'b', kind: 'bounced', recipient: 'gone@example.net' }),
    ]);

    expect(store.page({ kinds: ['bounced'] }).map((e) => e.messageId)).toEqual(['b']);
    expect(store.page({ search: 'gone' }).map((e) => e.messageId)).toEqual(['b']);
    expect(store.page({ sender: 'App@Acme.Test' })).toHaveLength(2);
  });

  it('returns the activity page newest first, which is how it is read', () => {
    store.recordEvents([
      event({ messageId: 'older', at: '2026-08-10T10:00:00.000Z' }),
      event({ messageId: 'newer', at: '2026-08-11T10:00:00.000Z' }),
    ]);

    expect(store.page({}).map((e) => e.messageId)).toEqual(['newer', 'older']);
  });
});

describe('MailStore — suppressions', () => {
  let store: MailStore;

  beforeEach(() => {
    store = new MailStore(':memory:');
  });

  afterEach(() => store.close());

  it('folds a repeated bounce into one entry rather than two', async () => {
    const entry = {
      address: 'gone@example.net',
      reason: 'bounce' as const,
      scope: 'all' as const,
      at: '2026-08-11T10:00:00.000Z',
    };
    await store.add([entry]);
    await store.add([{ ...entry, at: '2026-08-11T12:00:00.000Z' }]);

    const list = await store.list();
    expect(list).toHaveLength(1);
    // The row says when sending stopped, not when it was last retried.
    expect(list[0]?.at).toBe('2026-08-11T10:00:00.000Z');
  });

  it('lets an unsubscribe stop bulk without stopping a password reset', async () => {
    await store.add([
      {
        address: 'left@example.net',
        reason: 'unsubscribe',
        scope: 'bulk',
        at: '2026-08-11T10:00:00.000Z',
      },
    ]);

    expect(await store.suppressed(['left@example.net'], 'transactional')).toHaveLength(0);
    expect(await store.suppressed(['left@example.net'], 'bulk')).toHaveLength(1);
  });

  it('lets a complaint stop everything', async () => {
    await store.add([
      {
        address: 'angry@example.net',
        reason: 'complaint',
        scope: 'all',
        at: '2026-08-11T10:00:00.000Z',
      },
    ]);

    expect(await store.suppressed(['angry@example.net'], 'transactional')).toHaveLength(1);
  });

  it('has a way out of the list', async () => {
    // A mailbox that was full in March exists again in April, and a list with
    // no exit eventually suppresses the operator's own address.
    await store.add([
      { address: 'full@example.net', reason: 'bounce', scope: 'all', at: '2026-03-01T00:00:00.000Z' },
    ]);
    await store.remove('Full@Example.NET');

    expect(await store.list()).toHaveLength(0);
  });
});
