import type { RecordVerdict } from '@flui-cloud/mail';

/**
 * The console's view vocabulary.
 *
 * `RecordVerdict` comes from `@flui-cloud/mail` rather than being restated here:
 * the package index is kept free of `node:` imports precisely so a browser
 * bundle can consume these types, and this is the import that proves it.
 *
 * The rest are view models on purpose. `AppRow` in particular has no equivalent
 * in core — `DeliveryEvent` carries no application, so the axis this whole
 * screen is organised around does not exist in the data model yet.
 */
export interface Incident {
  title: string;
  detail: string;
}

export interface Kpi {
  label: string;
  value: string;
  delta: string;
  /**
   * `warn` and `bad` are kept apart because the thresholds behind them have
   * different authors: crossing Google's published spam ceiling is not the same
   * kind of fact as passing a bounce line we chose, and flattening the two
   * would present our advice as somebody else's rule.
   */
  tone: 'neutral' | 'warn' | 'bad';
}

export interface DayVolume {
  label: string;
  delivered: number;
  failed: number;
}

export interface DomainProofs {
  domain: string;
  /**
   * Absent is not `missing`, and the card must not collapse the two: a provider
   * that asks for no SPF at all has no verdict to give, and rendering one puts
   * a failing mark on a domain that is fully authenticated and delivering.
   */
  spf?: RecordVerdict;
  dkim?: RecordVerdict;
  dmarc?: RecordVerdict;
}

export type AppStatus = 'delivering' | 'degraded' | 'failing' | 'silent';

export interface AppRow {
  name: string;
  domain: string;
  sent: number;
  delivered: string | null;
  lastError: string | null;
  status: AppStatus;
}

export const STATUS_LABEL: Readonly<Record<AppStatus, string>> = {
  delivering: 'Delivering',
  degraded: 'Degraded',
  failing: 'Failing',
  silent: 'Silent',
};

/**
 * DMARC is amber when absent, never red: it does not block a send, and painting
 * it as an error teaches people to ignore errors. Every other record is red.
 */
export type ProofTone = 'ok' | 'warn' | 'bad' | 'none';

export function proofTone(
  purpose: 'spf' | 'dkim' | 'dmarc',
  verdict: RecordVerdict | undefined,
): ProofTone {
  if (verdict === undefined) return 'none';
  if (verdict === 'ok') return 'ok';
  return purpose === 'dmarc' ? 'warn' : 'bad';
}

export function proofGlyph(tone: ProofTone): string {
  if (tone === 'ok') return '✓';
  if (tone === 'warn') return '!';
  return tone === 'none' ? '–' : '✕';
}
