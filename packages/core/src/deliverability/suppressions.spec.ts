import { DeliveryEvent, SuppressionEntry } from '../types';
import {
  classifyFailure,
  isSuppressed,
  mergeSuppressions,
  normaliseAddress,
  screenRecipients,
  suppressionFrom,
  suppressionsFrom,
} from './suppressions';

const EVENT: DeliveryEvent = {
  kind: 'bounced',
  provider: 'scaleway-tem',
  messageId: 'm1',
  recipient: 'User@Example.NET',
  at: '2026-07-25T10:00:00Z',
};

describe('final or not', () => {
  it("takes the receiving server's code as the authority", () => {
    expect(classifyFailure({ code: 550 })).toBe('permanent');
    expect(classifyFailure({ code: 451 })).toBe('transient');
  });

  it('reads the enhanced status when there is no code field', () => {
    expect(classifyFailure({ reason: '550 5.1.1 user unknown' })).toBe('permanent');
    expect(classifyFailure({ reason: '451 4.2.0 greylisted, try later' })).toBe('transient');
  });

  it("falls back to the provider's flag when nothing was ever dialled", () => {
    expect(classifyFailure({ reason: 'blocklisted' })).toBe('permanent');
    expect(classifyFailure({ reason: 'mailbox_full' })).toBe('transient');
  });

  it('says so plainly when it cannot tell', () => {
    expect(classifyFailure({})).toBe('unknown');
    expect(classifyFailure({ reason: 'something went wrong' })).toBe('unknown');
  });
});

describe('what earns a suppression', () => {
  it('suppresses a permanent bounce and a complaint', () => {
    expect(suppressionFrom({ ...EVENT, code: 550, reason: '550 5.1.1 user unknown' })).toEqual({
      address: 'user@example.net',
      reason: 'bounce',
      scope: 'all',
      at: EVENT.at,
      source: 'scaleway-tem',
      detail: '550 5.1.1 user unknown',
    });
    expect(suppressionFrom({ ...EVENT, kind: 'complained' })?.reason).toBe('complaint');
  });

  it('never suppresses on a temporary refusal or on a failure it cannot read', () => {
    expect(suppressionFrom({ ...EVENT, code: 421 })).toBeNull();
    expect(suppressionFrom(EVENT)).toBeNull();
    expect(suppressionFrom({ ...EVENT, kind: 'delivered' })).toBeNull();
  });

  it('folds a batch of events down to one entry per address', () => {
    const events: DeliveryEvent[] = [
      { ...EVENT, code: 550 },
      { ...EVENT, code: 550, at: '2026-07-26T10:00:00Z' },
      { ...EVENT, kind: 'deferred', code: 451 },
    ];
    expect(suppressionsFrom(events)).toEqual([
      expect.objectContaining({ address: 'user@example.net', at: '2026-07-25T10:00:00Z' }),
    ]);
  });
});

describe('merging lists', () => {
  const bounce: SuppressionEntry = { address: 'a@example.com', reason: 'bounce', scope: 'all', at: '2026-07-20T00:00:00Z' };
  const complaint: SuppressionEntry = { address: 'A@Example.com', reason: 'complaint', scope: 'all', at: '2026-07-22T00:00:00Z' };

  it('lets the heavier reason win even when it arrived later', () => {
    expect(mergeSuppressions([bounce], [complaint])).toEqual([{ ...complaint, address: 'a@example.com' }]);
  });

  it('keeps the earliest of equals — when sending stopped, not the latest retry', () => {
    const later: SuppressionEntry = { ...bounce, at: '2026-07-24T00:00:00Z', detail: 'again' };
    expect(mergeSuppressions([bounce], [later])[0]?.at).toBe('2026-07-20T00:00:00Z');
  });

  it('matches across case, which is how a suppression is slipped past', () => {
    expect(mergeSuppressions([bounce], [complaint])).toHaveLength(1);
    expect(isSuppressed([bounce], 'A@EXAMPLE.COM ')).toBe(true);
    expect(normaliseAddress(' User@Example.COM ')).toBe('user@example.com');
  });
});

describe('how far a suppression reaches', () => {
  const unsubscribed: DeliveryEvent = { ...EVENT, kind: 'unsubscribed', recipient: 'reader@example.com' };

  it('scopes an unsubscribe to bulk and a bounce to everything', () => {
    expect(suppressionFrom(unsubscribed)).toMatchObject({ reason: 'unsubscribe', scope: 'bulk' });
    expect(suppressionFrom({ ...EVENT, code: 550 })).toMatchObject({ reason: 'bounce', scope: 'all' });
    expect(suppressionFrom({ ...EVENT, kind: 'complained' })).toMatchObject({
      reason: 'complaint',
      scope: 'all',
    });
  });

  it('lets someone who left the newsletter still receive their password reset', () => {
    const entries = [suppressionFrom(unsubscribed)!];
    expect(isSuppressed(entries, 'reader@example.com')).toBe(false);
    expect(isSuppressed(entries, 'reader@example.com', 'bulk')).toBe(true);
  });

  it('keeps the wider entry when a bulk suppression meets a dead mailbox', () => {
    const left = suppressionFrom(unsubscribed)!;
    const dead: SuppressionEntry = { ...left, reason: 'bounce', scope: 'all', at: '2026-08-01T00:00:00Z' };
    expect(mergeSuppressions([left], [dead])[0]).toMatchObject({ reason: 'bounce', scope: 'all' });
  });
});

describe('screening a send', () => {
  it('holds back the dead addresses and sends to the rest', () => {
    const entries: SuppressionEntry[] = [
      { address: 'dead@example.com', reason: 'bounce', scope: 'all', at: EVENT.at, detail: '550 5.1.1 user unknown' },
    ];
    const { deliverable, suppressed } = screenRecipients(
      [{ email: 'live@example.com' }, { email: 'Dead@example.com' }],
      entries,
    );

    expect(deliverable).toEqual([{ email: 'live@example.com' }]);
    expect(suppressed[0]?.detail).toBe('550 5.1.1 user unknown');
  });
});
