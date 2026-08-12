import { DeliveryEvent, DeliveryEventKind } from '../types';
import { buildOverview } from './overview';
import { MailIdentity } from './contract';

const NOW = new Date('2026-08-11T12:00:00.000Z');

let seq = 0;

function event(
  kind: DeliveryEventKind,
  over: Partial<DeliveryEvent> = {},
): DeliveryEvent {
  seq += 1;
  return {
    kind,
    provider: 'scaleway-tem',
    messageId: `m${seq}`,
    recipient: `r${seq}@example.net`,
    from: 'app@acme.test',
    at: '2026-08-11T10:00:00.000Z',
    ...over,
  };
}

function overview(events: DeliveryEvent[], extra: Parameters<typeof buildOverview>[0] | null = null) {
  return buildOverview({ window: '14d', now: NOW, events, ...(extra ?? {}) });
}

function kpi(events: DeliveryEvent[], id: string) {
  return overview(events).kpis.find((k) => k.id === id)!;
}

describe('buildOverview — counting', () => {
  it('counts a message once when the poller reports it twice', () => {
    // The event source re-reads a window it has already seen so a late refusal
    // is not missed. Counting the raw stream would double every message in the
    // overlap — the exact failure its own docs warn about.
    const first = event('sent', { messageId: 'm-dup', at: '2026-08-11T09:00:00.000Z' });
    const second = { ...first, kind: 'delivered' as const, at: '2026-08-11T09:30:00.000Z' };

    const sent = kpi([first, second], 'sent');
    const delivered = kpi([first, second], 'delivered');

    expect(sent.count).toBe(1);
    expect(delivered.count).toBe(1);
  });

  it('keeps the later verdict, not the first one seen', () => {
    const delivered = event('delivered', { messageId: 'm-late', at: '2026-08-11T09:00:00.000Z' });
    const bounced = { ...delivered, kind: 'bounced' as const, at: '2026-08-11T11:00:00.000Z' };

    // Order reversed on purpose: arrival order must not decide the verdict.
    expect(kpi([bounced, delivered], 'bounced').count).toBe(1);
    expect(kpi([bounced, delivered], 'delivered').count).toBe(0);
  });

  it('leaves an unsubscribe out of the denominator', () => {
    // Someone leaving a list is not an outcome of sending: counted as delivered
    // it doubles the message, counted as failed it punishes the list for
    // obeying the law.
    const events = [event('delivered'), event('unsubscribed')];

    expect(kpi(events, 'sent').count).toBe(1);
    expect(kpi(events, 'delivered').rate).toBe(1);
  });

  it('reports no delta rather than inventing a trend on an empty baseline', () => {
    const sent = kpi([event('delivered')], 'sent');

    expect(sent.previousCount).toBe(0);
    expect(sent.delta).toBeNull();
  });

  it('compares against the window immediately before this one', () => {
    const now = [event('delivered'), event('delivered')];
    const before = [event('delivered', { at: '2026-07-25T10:00:00.000Z' })];

    const result = buildOverview({ window: '14d', now: NOW, events: now, previous: before });

    expect(result.kpis.find((k) => k.id === 'sent')!.delta).toBe(1);
  });
});

describe('buildOverview — tone', () => {
  it('turns the complaint rate bad at the threshold Google publishes, not before', () => {
    const complained = (count: number, total: number) =>
      kpi(
        [
          ...Array.from({ length: count }, () => event('complained')),
          ...Array.from({ length: total - count }, () => event('delivered')),
        ],
        'complained',
      ).tone;

    expect(complained(1, 1000)).toBe('warn'); // 0.10% — Google's stated target
    expect(complained(3, 1000)).toBe('bad'); // 0.30% — Google's stated ceiling
    expect(complained(0, 1000)).toBe('neutral');
  });

  it('never paints a working number green', () => {
    // A dashboard that celebrates working software trains the reader to skim,
    // and the screen that must survive skimming is the one with the red banner.
    const events = Array.from({ length: 100 }, () => event('delivered'));

    for (const k of overview(events).kpis) {
      expect(k.tone).toBe('neutral');
    }
  });
});

describe('buildOverview — volume', () => {
  it('emits a bar for a day with no mail', () => {
    // Dropping the silent day closes the gap and turns an outage into a line.
    const result = overview([event('delivered')]);

    expect(result.volume).toHaveLength(15); // 14 days plus the partial one
    expect(result.volume.filter((p) => p.delivered === 0).length).toBeGreaterThan(10);
  });

  it('buckets by the hour over a 24-hour window', () => {
    const result = buildOverview({ window: '24h', now: NOW, events: [event('delivered')] });

    expect(result.bucket).toBe('hour');
    expect(result.volume).toHaveLength(25);
  });
});

describe('buildOverview — senders', () => {
  const identity: MailIdentity = {
    applicationId: 'app-1',
    applicationName: 'Nextcloud',
    address: 'cloud@acme.test',
  };

  it('marks an application silent only when it was handed an address and used it for nothing', () => {
    const result = buildOverview({
      window: '14d',
      now: NOW,
      events: [event('delivered', { from: 'other@acme.test' })],
      identities: [identity],
    });

    const silent = result.senders.find((s) => s.from === 'cloud@acme.test')!;
    const seen = result.senders.find((s) => s.from === 'other@acme.test')!;

    expect(silent.status).toBe('silent');
    expect(silent.application?.applicationName).toBe('Nextcloud');
    // An address we only ever learned about from an event has, by definition, sent.
    expect(seen.status).not.toBe('silent');
    expect(seen.application).toBeNull();
  });

  it('separates a sender delivering nothing from one merely degraded', () => {
    const failing = [event('bounced', { from: 'down@acme.test' }), event('bounced', { from: 'down@acme.test' })];
    const degraded = [
      event('bounced', { from: 'half@acme.test' }),
      event('delivered', { from: 'half@acme.test' }),
      event('delivered', { from: 'half@acme.test' }),
    ];

    const senders = overview([...failing, ...degraded]).senders;

    expect(senders.find((s) => s.from === 'down@acme.test')!.status).toBe('failing');
    expect(senders.find((s) => s.from === 'half@acme.test')!.status).toBe('degraded');
  });

  it('keeps the newest refusal even when it is processed after a later success', () => {
    const events = [
      event('delivered', { at: '2026-08-11T11:00:00.000Z' }),
      event('bounced', { at: '2026-08-11T10:00:00.000Z', reason: '550 5.1.1 user unknown' }),
    ];

    const sender = overview(events).senders[0]!;

    expect(sender.lastError).toBe('550 5.1.1 user unknown');
  });

  it('quotes the receiving server verbatim', () => {
    const reason = '550 5.7.1 SPF check failed for domain acme.test';
    const sender = overview([event('bounced', { reason })]).senders[0]!;

    expect(sender.lastError).toBe(reason);
  });
});

describe('buildOverview — domains', () => {
  const proofs = [
    { domain: 'acme.test', spf: 'ok' as const, dkim: 'ok' as const, dmarc: 'missing' as const, verified: true },
  ];

  it('attributes volume to the domain that sent it', () => {
    const result = buildOverview({
      window: '14d',
      now: NOW,
      events: [event('delivered'), event('bounced')],
      domains: proofs,
    });

    expect(result.domains[0]!.sent).toBe(2);
  });

  it('lists a sending domain we hold no proofs for instead of marking it broken', () => {
    // We did not check it. Painting a record `missing` because nobody looked
    // sends someone to re-add a record that was already there.
    const result = buildOverview({
      window: '14d',
      now: NOW,
      events: [event('delivered', { from: 'x@stranger.test' })],
      domains: proofs,
    });

    expect(result.unregisteredDomains).toEqual(['stranger.test']);
    expect(result.domains.map((d) => d.domain)).toEqual(['acme.test']);
  });
});

describe('selectIncident', () => {
  it('says nothing when nothing is wrong', () => {
    const events = Array.from({ length: 50 }, () => event('delivered'));

    expect(overview(events).incident).toBeNull();
  });

  it('does not fire on a single bounce', () => {
    // One typo'd address is not an outage, and a banner that cries wolf gets
    // the next one skipped.
    expect(overview([event('bounced', { reason: '550 no such user' })]).incident).toBeNull();
  });

  it('names the sender that is losing the most mail', () => {
    const small = Array.from({ length: 2 }, () => event('bounced', { from: 'small@acme.test' }));
    const big = Array.from({ length: 9 }, () =>
      event('bounced', { from: 'big@acme.test', reason: '550 5.7.1 SPF check failed' }),
    );

    const incident = overview([...small, ...big]).incident!;

    expect(incident.kind).toBe('sender-down');
    expect(incident.subject).toBe('big@acme.test');
    expect(incident.detail).toContain('550 5.7.1 SPF check failed');
    expect(incident.detail).toContain('1 other sender is also failing');
  });

  it('prefers mail that is not arriving over mail that is arriving unauthenticated', () => {
    const result = buildOverview({
      window: '14d',
      now: NOW,
      events: [
        event('bounced', { from: 'down@acme.test' }),
        event('bounced', { from: 'down@acme.test' }),
      ],
      domains: [
        { domain: 'acme.test', spf: 'missing', dkim: 'missing', dmarc: 'missing', verified: false },
      ],
    });

    expect(result.incident!.kind).toBe('sender-down');
  });

  it('falls back to the broken domain when everything is being delivered', () => {
    const result = buildOverview({
      window: '14d',
      now: NOW,
      events: [event('delivered')],
      domains: [
        { domain: 'acme.test', spf: 'missing', dkim: 'ok', dmarc: 'ok', verified: true },
      ],
    });

    const incident = result.incident!;
    expect(incident.kind).toBe('domain-broken');
    expect(incident.detail).toContain('SPF');
    expect(incident.detail).not.toContain('DKIM');
  });

  it('dates a sender outage from its last success', () => {
    const events = [
      event('delivered', { from: 'down@acme.test', at: '2026-08-10T08:00:00.000Z' }),
      event('bounced', { from: 'down@acme.test', at: '2026-08-11T09:00:00.000Z' }),
      event('bounced', { from: 'down@acme.test', at: '2026-08-11T10:00:00.000Z' }),
    ];

    // Two failures out of three is degraded, not failing — so raise it to all-fail.
    const failing = events.slice(1);
    const incident = overview(failing).incident!;

    expect(incident.since).toBe('2026-08-11T10:00:00.000Z');
  });
});

describe('what the console may claim, given what the provider can see', () => {
  const messages = [event('sent'), event('sent'), event('bounced', { code: 550 })];

  it('drops a metric the provider can never produce, instead of showing it as zero', () => {
    // A relay never learns whether anything arrived. "0% delivered" is not a
    // measurement of nothing — it is a verdict on a healthy setup.
    const relay = buildOverview({
      window: '14d',
      now: NOW,
      events: messages,
      observability: { channel: 'none', reports: ['sent', 'bounced'], partial: ['bounced'] },
    });

    expect(relay.kpis.map((k) => k.id)).toEqual(['sent', 'bounced']);
    expect(relay.kpis.find((k) => k.id === 'delivered')).toBeUndefined();
  });

  it('keeps the count but withholds the rate for a kind reported only in part', () => {
    const relay = buildOverview({
      window: '14d',
      now: NOW,
      events: messages,
      observability: { channel: 'none', reports: ['sent', 'bounced'], partial: ['bounced'] },
    });
    const bounced = relay.kpis.find((k) => k.id === 'bounced')!;

    expect(bounced.count).toBe(1);
    // A percentage over a sample nobody can size reads as measured. The count
    // is a fact; the share of an unknown whole is not.
    expect(bounced.rate).toBeNull();
    expect(bounced.tone).toBe('neutral');
  });

  it('surfaces the gap once, in one sentence, rather than per card', () => {
    const relay = buildOverview({
      window: '14d',
      now: NOW,
      events: messages,
      observability: {
        channel: 'none',
        reports: ['sent'],
        limitation: 'A relay reports only the addresses it refuses at handover.',
      },
    });

    expect(relay.limitation).toBe('A relay reports only the addresses it refuses at handover.');
  });

  it('assumes a provider that sees everything when nothing is declared', () => {
    const unchanged = overview(messages);
    expect(unchanged.kpis.map((k) => k.id)).toEqual(['sent', 'delivered', 'bounced', 'complained']);
    expect(unchanged.limitation).toBeUndefined();
  });

  it('never lets one provider overwrite another provider verdict on a shared id', () => {
    // Message ids are provider-assigned and unique to nobody globally.
    const brevo = event('delivered', { messageId: 'shared-1', recipient: 'a@example.net', provider: 'brevo' });
    const relay = event('bounced', {
      messageId: 'shared-1',
      recipient: 'a@example.net',
      provider: 'smtp',
      at: '2026-08-11T11:00:00.000Z',
    });

    const both = overview([brevo, relay]);
    expect(both.kpis.find((k) => k.id === 'sent')?.count).toBe(2);
  });
});
