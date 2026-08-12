import type { AppRow, DayVolume, DomainProofs, Incident, Kpi } from './models';

/**
 * The state the mock depicts, used as the default when no host feeds the
 * element. Totals reconcile with the KPI row on purpose: 3,998 delivered plus
 * 224 failed is 4,222 sent, which is the 94.7% shown above the chart.
 */
export const DEMO_INCIDENT: Incident = {
  title: 'Nextcloud has not delivered since 14:20 today',
  detail: '550 5.7.1 SPF check failed for cloud.example.com — the record authorises a different sender',
};

export const DEMO_KPIS: readonly Kpi[] = [
  { label: 'Sent', value: '4,222', delta: '+6.1% vs prior 14 days', tone: 'neutral' },
  { label: 'Delivered', value: '94.7%', delta: '▼ 4.9 pts', tone: 'bad' },
  { label: 'Bounced', value: '4.7%', delta: '▲ 4.4 pts', tone: 'bad' },
  { label: 'Complaints', value: '0.07%', delta: '▲ 0.01 pts', tone: 'neutral' },
];

export const DEMO_DAYS: readonly DayVolume[] = [
  { label: 'Mon 7', delivered: 300, failed: 9 },
  { label: 'Tue 8', delivered: 318, failed: 10 },
  { label: 'Wed 9', delivered: 312, failed: 9 },
  { label: 'Thu 10', delivered: 335, failed: 11 },
  { label: 'Fri 11', delivered: 322, failed: 10 },
  { label: 'Sat 12', delivered: 192, failed: 7 },
  { label: 'Sun 13', delivered: 183, failed: 7 },
  { label: 'Mon 14', delivered: 325, failed: 8 },
  { label: 'Tue 15', delivered: 330, failed: 8 },
  { label: 'Wed 16', delivered: 320, failed: 6 },
  { label: 'Thu 17', delivered: 320, failed: 9 },
  { label: 'Fri 18', delivered: 330, failed: 7 },
  { label: 'Sat 19', delivered: 196, failed: 5 },
  { label: 'Sun 20', delivered: 215, failed: 118 },
];

export const DEMO_TICKS: readonly string[] = ['Mon 7', 'Thu 10', 'Sun 13', 'Wed 16', 'Sat 19'];

export const DEMO_DOMAINS: readonly DomainProofs[] = [
  { domain: 'cloud.example.com', spf: 'ok', dkim: 'mismatch', dmarc: 'missing' },
  { domain: 'vault.example.com', spf: 'ok', dkim: 'ok', dmarc: 'missing' },
  { domain: 'git.example.com', spf: 'ok', dkim: 'ok', dmarc: 'ok' },
];

export const DEMO_APPS: readonly AppRow[] = [
  {
    name: 'Nextcloud',
    domain: 'cloud.example.com',
    sent: 2104,
    delivered: '89.8%',
    lastError: '550 5.7.1 SPF check failed',
    status: 'degraded',
  },
  { name: 'Vaultwarden', domain: 'vault.example.com', sent: 1286, delivered: '99.6%', lastError: null, status: 'delivering' },
  { name: 'Gitea', domain: 'git.example.com', sent: 832, delivered: '99.3%', lastError: null, status: 'delivering' },
  {
    name: 'Grafana',
    domain: 'metrics.example.com',
    sent: 0,
    delivered: null,
    lastError: 'never sent a message',
    status: 'silent',
  },
];
