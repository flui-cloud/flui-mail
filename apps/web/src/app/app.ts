import {
  ChangeDetectionStrategy,
  Component,
  ViewEncapsulation,
  computed,
  effect,
  input,
  signal,
} from '@angular/core';
import type { MailOverview, MailWindow } from '@flui-cloud/mail';
import { VolumeChart } from './volume-chart';
import {
  UnauthorizedError,
  fetchOverview,
  openSession,
  toApps,
  toDays,
  toDomains,
  toIncident,
  toKpis,
  toTicks,
} from './api';
import {
  DEMO_APPS,
  DEMO_DAYS,
  DEMO_DOMAINS,
  DEMO_INCIDENT,
  DEMO_KPIS,
  DEMO_TICKS,
} from './demo-data';
import {
  type AppRow,
  type DayVolume,
  type DomainProofs,
  type Incident,
  type Kpi,
  STATUS_LABEL,
  proofGlyph,
  proofTone,
} from './models';

const WINDOW_LABEL: Readonly<Record<MailWindow, string>> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '14d': 'Last 14 days',
  '30d': 'Last 30 days',
};

/** Silent is grey, not red: an application that has sent nothing has broken nothing yet. */
const DOT: Readonly<Record<AppRow['status'], string>> = {
  delivering: 'good',
  degraded: 'warn',
  failing: 'crit',
  silent: 'warn',
};

/**
 * The console, whole, as one custom element.
 *
 * Two ways in, because there are two real hosts. Given `base-url`, it reads the
 * console contract for itself — which is how the standalone service serves it,
 * from the same process. Given nothing, it renders whatever the host passes
 * through the inputs, defaulting to the documented example so the element is
 * never blank on a page that is only demonstrating it.
 */
@Component({
  selector: 'fm-console',
  imports: [VolumeChart],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
  template: `
    <div class="fm-shell">
      <aside class="fm-rail">
        <div class="fm-brand">
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="2" y="5" width="20" height="14" rx="3" fill="var(--fm-accent)" />
            <path d="M4 8l8 5 8-5" stroke="var(--fm-surface)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          {{ product() }}
        </div>

        <nav>
          <a href="#" class="is-active" aria-current="page">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <rect x="3" y="3" width="8" height="8" rx="2" /><rect x="13" y="3" width="8" height="8" rx="2" />
              <rect x="3" y="13" width="8" height="8" rx="2" /><rect x="13" y="13" width="8" height="8" rx="2" />
            </svg>
            Overview
          </a>
          <a href="#">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <path d="M3 6h18M3 12h12M3 18h7" />
            </svg>
            Activity
          </a>
          <a href="#">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
              <circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a15 15 0 010 18M12 3a15 15 0 000 18" stroke-linecap="round" />
            </svg>
            Domains
          </a>
          <a href="#">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 4l9 16H3z" />
            </svg>
            To fix
            @if (toFix() > 0) { <span class="fm-count">{{ toFix() }}</span> }
          </a>
          <a href="#">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
              <circle cx="12" cy="12" r="9" /><path d="M6 6l12 12" stroke-linecap="round" />
            </svg>
            Suppressions
          </a>
        </nav>
      </aside>

      <div class="fm-main">
        <header class="fm-topbar">
          <h1>Overview</h1>
          <div class="fm-spacer"></div>
          <span class="fm-pill">{{ range() }}</span>
          <span class="fm-pill"><i class="fm-dot fm-dot--good"></i>{{ provider() }}</span>
          <span class="fm-pill">{{ account() }}</span>
        </header>

        <main class="fm-content">
          @if (needsToken()) {
            <div class="fm-alert">
              <span class="fm-alert__icon">
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                  <rect x="4" y="10" width="16" height="10" rx="2" /><path d="M8 10V7a4 4 0 018 0v3" />
                </svg>
              </span>
              <div>
                <div class="fm-alert__title">This console is locked</div>
                <div class="fm-alert__detail">
                  Enter the token this service was started with — the value of FLUI_MAIL_TOKEN.
                  @if (tokenError(); as failure) { <span class="fm-token__error">{{ failure }}</span> }
                </div>
                <form class="fm-token" (submit)="$event.preventDefault(); submitToken()">
                  <input
                    type="password"
                    name="token"
                    autocomplete="current-password"
                    placeholder="FLUI_MAIL_TOKEN"
                    [value]="tokenEntry"
                    (input)="tokenEntry = $any($event.target).value"
                  />
                  <button type="submit">Unlock</button>
                </form>
              </div>
            </div>
          }

          @if (loadError(); as failure) {
            <div class="fm-alert">
              <span class="fm-alert__icon">
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" /><path d="M12 7v6" stroke-linecap="round" />
                  <circle cx="12" cy="16.4" r="1.1" fill="currentColor" stroke="none" />
                </svg>
              </span>
              <div>
                <div class="fm-alert__title">Could not read the mail overview</div>
                <div class="fm-alert__detail">{{ failure }}</div>
              </div>
            </div>
          }

          @if (incident(); as alert) {
            <div class="fm-alert">
              <span class="fm-alert__icon">
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                  <circle cx="12" cy="12" r="9" /><path d="M12 7v6" stroke-linecap="round" />
                  <circle cx="12" cy="16.4" r="1.1" fill="currentColor" stroke="none" />
                </svg>
              </span>
              <div>
                <div class="fm-alert__title">{{ alert.title }}</div>
                <div class="fm-alert__detail">{{ alert.detail }}</div>
              </div>
              <a class="fm-alert__action" href="#">Review →</a>
            </div>
          }

          <section class="fm-kpis">
            @for (kpi of kpis(); track kpi.label) {
              <div class="fm-card fm-kpi">
                <div class="fm-kpi__label">{{ kpi.label }}</div>
                <div class="fm-kpi__value">{{ kpi.value }}</div>
                <div
                  class="fm-kpi__delta"
                  [class.fm-kpi__delta--bad]="kpi.tone === 'bad'"
                  [class.fm-kpi__delta--warn]="kpi.tone === 'warn'"
                >{{ kpi.delta }}</div>
              </div>
            }
          </section>

          <section class="fm-split">
            <div class="fm-card">
              <div class="fm-card__head">
                <span class="fm-card__title">Volume by outcome</span>
                <span class="fm-legend">
                  <span><i class="fm-swatch" style="background: var(--fm-series-1)"></i>Delivered</span>
                  <span><i class="fm-swatch" style="background: var(--fm-series-2)"></i>Failed</span>
                </span>
              </div>
              <div class="fm-chart">
                <fm-volume-chart [days]="days()" [ticks]="ticks()" />
              </div>
            </div>

            <div class="fm-card">
              <div class="fm-card__head">
                <span class="fm-card__title">Domains</span>
                <span class="fm-card__count">{{ domains().length }}</span>
              </div>
              <div class="fm-domains">
                @for (domain of domains(); track domain.domain) {
                  <div class="fm-domain">
                    <div class="fm-domain__name">{{ domain.domain }}</div>
                    <div class="fm-proofs">
                      @for (proof of proofsOf(domain); track proof.purpose) {
                        <span class="fm-proof" [class]="'fm-proof--' + proof.tone">
                          {{ proof.glyph }} {{ proof.purpose.toUpperCase() }}
                        </span>
                      }
                    </div>
                  </div>
                }
                <p class="fm-domains__note">DMARC missing shows amber: it never blocks a send.</p>
              </div>
            </div>
          </section>

          <section class="fm-card">
            <div class="fm-card__head">
              <span class="fm-card__title">Applications</span>
              <span class="fm-card__note">which of your installed apps has stopped sending</span>
            </div>
            <div class="fm-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>App</th><th>Domain</th>
                    <th class="fm-num">Sent</th><th class="fm-num">Delivered</th>
                    <th>Last error</th><th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of apps(); track row.name) {
                    <tr>
                      <td class="fm-app">{{ row.name }}</td>
                      <td>{{ row.domain }}</td>
                      <td class="fm-num">{{ row.sent.toLocaleString() }}</td>
                      <td class="fm-num" [class.fm-muted]="!row.delivered">{{ row.delivered ?? '—' }}</td>
                      <td [class.fm-muted]="!row.lastError" [class.fm-mono]="row.status === 'degraded'">
                        {{ row.lastError ?? '—' }}
                      </td>
                      <td>
                        <span class="fm-status">
                          <i class="fm-dot" [class]="'fm-dot--' + dotOf(row)"></i>{{ label(row) }}
                        </span>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          </section>
        </main>
      </div>
    </div>
  `,
})
export class App {
  readonly product = input('flui-mail');
  readonly provider = input('Scaleway TEM');
  readonly account = input('acme.example.com');
  readonly toFix = input(2);

  /**
   * Point this at a service implementing the console contract and the element
   * feeds itself; leave it unset and the host feeds it through the inputs
   * below. Both are real deployments: the standalone service serves this bundle
   * from its own process, and a platform with its own API hands the data in.
   */
  readonly baseUrl = input('', { alias: 'base-url' });
  readonly token = input('');
  readonly window = input<MailWindow>('14d');

  private readonly fetched = signal<MailOverview | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly needsToken = signal(false);
  protected readonly tokenError = signal<string | null>(null);
  protected tokenEntry = '';
  private readonly reloads = signal(0);
  private readonly live = computed(() => this.baseUrl().trim().length > 0);

  protected readonly hostIncident = input<Incident | null>(DEMO_INCIDENT, { alias: 'incident' });
  protected readonly hostKpis = input<readonly Kpi[]>(DEMO_KPIS, { alias: 'kpis' });
  protected readonly hostDays = input<readonly DayVolume[]>(DEMO_DAYS, { alias: 'days' });
  protected readonly hostTicks = input<readonly string[]>(DEMO_TICKS, { alias: 'ticks' });
  protected readonly hostDomains = input<readonly DomainProofs[]>(DEMO_DOMAINS, { alias: 'domains' });
  protected readonly hostApps = input<readonly AppRow[]>(DEMO_APPS, { alias: 'apps' });

  /**
   * Live data wins, and when live there is no falling back to the demo: a
   * console showing invented numbers because a request failed is worse than one
   * showing nothing, because nothing is obviously nothing.
   */
  protected readonly incident = computed(() => {
    if (!this.live()) return this.hostIncident();
    const overview = this.fetched();
    return overview ? toIncident(overview) : null;
  });
  protected readonly kpis = computed(() => this.pick(toKpis, this.hostKpis(), []));
  protected readonly days = computed(() => this.pick(toDays, this.hostDays(), []));
  protected readonly ticks = computed(() => this.pick(toTicks, this.hostTicks(), []));
  protected readonly domains = computed(() => this.pick(toDomains, this.hostDomains(), []));
  protected readonly apps = computed(() => this.pick(toApps, this.hostApps(), []));

  protected readonly range = computed(() =>
    this.live() ? WINDOW_LABEL[this.window()] : 'Last 14 days',
  );

  constructor() {
    effect(() => {
      const base = this.baseUrl().trim();
      if (!base) return;
      const window = this.window();
      const token = this.token().trim();
      this.reloads();
      void fetchOverview(base, window, token || undefined)
        .then((overview) => {
          this.fetched.set(overview);
          this.loadError.set(null);
          this.needsToken.set(false);
        })
        .catch((error: unknown) => {
          this.fetched.set(null);
          if (error instanceof UnauthorizedError) {
            this.needsToken.set(true);
            this.loadError.set(null);
            return;
          }
          this.loadError.set((error as Error)?.message ?? 'Could not read the mail overview');
        });
    });
  }

  protected submitToken(): void {
    const entered = this.tokenEntry.trim();
    if (!entered) return;
    this.tokenError.set(null);
    void openSession(this.baseUrl().trim(), entered)
      .then(() => {
        this.tokenEntry = '';
        this.reloads.update((n) => n + 1);
      })
      .catch((error: unknown) => {
        this.tokenError.set((error as Error)?.message ?? 'That token was refused.');
      });
  }

  private pick<T>(map: (o: MailOverview) => T[], host: readonly T[], empty: T[]): readonly T[] {
    if (!this.live()) return host;
    const overview = this.fetched();
    return overview ? map(overview) : empty;
  }

  protected proofsOf(domain: DomainProofs) {
    return (['spf', 'dkim', 'dmarc'] as const).map((purpose) => {
      const tone = proofTone(purpose, domain[purpose]);
      return { purpose, tone, glyph: proofGlyph(tone) };
    });
  }

  protected dotOf(row: AppRow): string {
    return DOT[row.status];
  }

  protected label(row: AppRow): string {
    return STATUS_LABEL[row.status];
  }
}
