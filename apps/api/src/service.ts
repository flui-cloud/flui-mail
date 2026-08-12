import {
  ScalewayEventSource,
  ScalewayTemDriver,
  WINDOW_HOURS,
  buildOverview,
  screenRecipients,
  suppressionFrom,
  type DeliveryEvent,
  type MailDomainProofs,
  type MailOverview,
  type MailReadiness,
  type MailWindow,
  type ProviderCredentials,
  type SendRequest,
  type SendResult,
  type SuppressionEntry,
} from '@flui-cloud/mail';
import { MailStore } from './store';

export class NotConfiguredError extends Error {
  constructor() {
    super(
      'No provider credential. Set SCW_SECRET_KEY and SCW_DEFAULT_PROJECT_ID, then restart.',
    );
    this.name = 'NotConfiguredError';
  }
}

/**
 * The same operations the hosted platform exposes, over the same core.
 *
 * Deliberately a second implementation of one contract rather than a shared
 * server: this one is single-tenant, keeps its state in a file, and has no DNS
 * provider behind it. What it must not do is compute a number differently — so
 * every number it returns comes out of `@flui-cloud/mail`, not out of here.
 */
export class MailService {
  private backfilled = false;

  constructor(
    private readonly store: MailStore,
    private readonly credentials: ProviderCredentials | null,
    private readonly retentionDays: number,
  ) {}

  private driver(): ScalewayTemDriver {
    if (!this.credentials) throw new NotConfiguredError();
    return new ScalewayTemDriver(this.credentials);
  }

  async readiness(domain?: string): Promise<MailReadiness> {
    if (!this.credentials) {
      // Not being configured is itself a readiness answer, and the earliest one.
      // Reporting it as a step keeps callers on one shape instead of branching.
      return {
        provider: 'scaleway-tem',
        ready: false,
        steps: [
          {
            id: 'credential',
            status: 'manual',
            reason: 'not_connected',
            action: 'Set SCW_SECRET_KEY and SCW_DEFAULT_PROJECT_ID, then restart the service.',
          },
        ],
      };
    }
    return this.driver().readiness(domain);
  }

  async domains(): Promise<MailDomainProofs[]> {
    if (!this.credentials) return [];
    try {
      return await this.driver().domains();
    } catch {
      // An unconfigured or refused provider must not blank out a page whose
      // other half is answerable; readiness explains why, in full.
      return [];
    }
  }

  async overview(window: MailWindow): Promise<MailOverview> {
    await this.ensureBackfilled();

    const now = new Date();
    const spanMs = WINDOW_HOURS[window] * 60 * 60 * 1000;
    const from = new Date(now.getTime() - spanMs);

    return buildOverview({
      window,
      now,
      events: this.store.between(from, now),
      previous: this.store.between(new Date(from.getTime() - spanMs), from),
      domains: await this.domains(),
      provider: 'scaleway-tem',
    });
  }

  async events(query: Parameters<MailStore['page']>[0]): Promise<DeliveryEvent[]> {
    await this.ensureBackfilled();
    return this.store.page(query);
  }

  suppressions(): Promise<SuppressionEntry[]> {
    return this.store.list();
  }

  unsuppress(address: string): Promise<void> {
    return this.store.remove(address);
  }

  async send(request: SendRequest): Promise<SendResult> {
    const screened = screenRecipients(
      request.to,
      await this.store.suppressed(
        request.to.map((t) => t.email),
        request.scope ?? 'transactional',
      ),
      request.scope ?? 'transactional',
    );
    if (!screened.deliverable.length) {
      throw new Error(
        `Every recipient is suppressed: ${screened.suppressed
          .map((s) => `${s.address} (${s.reason})`)
          .join(', ')}.`,
      );
    }
    return this.driver().send({ ...request, to: screened.deliverable });
  }

  /**
   * Registers the domain and reports what it needs.
   *
   * Nothing is written: this deployment has no DNS provider behind it, which is
   * an honest limitation rather than a missing feature — the records come back
   * to publish wherever the zone actually lives.
   */
  async publishDomain(domain: string) {
    const status = await this.driver().ensureDomain(domain);
    return {
      domain,
      verified: status.verified,
      canWrite: false,
      published: [] as string[],
      outstanding: status.records.map((r) => ({
        name: r.name,
        kind: r.kind,
        value: r.value,
        purpose: r.purpose,
      })),
    };
  }

  /* ----------------------------------------------------------------- poll */

  async poll(): Promise<{ read: number; stored: number }> {
    if (!this.credentials) throw new NotConfiguredError();
    const source = new ScalewayEventSource(this.credentials);
    const events = await source.poll(this.store.newestAt() ?? undefined);
    this.backfilled = true;

    const stored = this.store.recordEvents(events);
    // Polling is the only moment this learns an address is dead, so the fold
    // happens here rather than in a job that could drift behind it.
    const entries = events
      .map(suppressionFrom)
      .filter((e): e is SuppressionEntry => e !== null);
    await this.store.add(entries);

    return { read: events.length, stored };
  }

  purge(): number {
    return this.store.purge(this.retentionDays);
  }

  private async ensureBackfilled(): Promise<void> {
    if (this.backfilled || !this.credentials) return;
    if (this.store.newestAt() !== null) {
      this.backfilled = true;
      return;
    }
    await this.poll();
  }
}
