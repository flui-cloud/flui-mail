import { MailProviderId } from './types';

/**
 * One error family, so a caller can branch on *what went wrong* rather than on
 * which provider said it. The provider's own message is preserved verbatim —
 * it is usually the only thing that explains a rejection.
 */
export class MailError extends Error {
  constructor(
    message: string,
    readonly provider?: MailProviderId,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MailError';
  }
}

/** Bad or missing credentials. Retrying will not help. */
export class MailAuthError extends MailError {
  constructor(message: string, provider?: MailProviderId, status?: number) {
    super(message, provider, status);
    this.name = 'MailAuthError';
  }
}

/** The provider refused this specific message (bad address, blocklist, quota). */
export class MailRejectedError extends MailError {
  constructor(message: string, provider?: MailProviderId, status?: number) {
    super(message, provider, status);
    this.name = 'MailRejectedError';
  }
}

/**
 * The domain is not authenticated yet, so the provider will not send for it.
 * Carries the records still outstanding, because that is the only actionable
 * part of the failure.
 */
export class DomainNotVerifiedError extends MailError {
  constructor(
    readonly domain: string,
    readonly missing: string[],
    provider?: MailProviderId,
  ) {
    super(
      `${domain} is not verified${missing.length ? ` — missing: ${missing.join(', ')}` : ''}.`,
      provider,
    );
    this.name = 'DomainNotVerifiedError';
  }
}
