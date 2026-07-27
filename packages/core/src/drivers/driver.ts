import { DomainStatus, MailProviderId, SendRequest, SendResult } from '../types';
import { MailAuthError, MailError, MailRejectedError } from '../errors';

/**
 * `fetch` as a parameter rather than a global.
 *
 * Both API drivers are a single POST, so injecting the transport is all it takes
 * to test them completely without a network, a mock server or a live account —
 * which matters here, because a provider that charges per message is not
 * somewhere to discover a payload bug.
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface MailDriver {
  readonly id: MailProviderId;

  send(req: SendRequest): Promise<SendResult>;

  /**
   * Register the domain if the provider has not seen it, and report what it
   * still wants published. Idempotent — this is the call a "waiting for
   * verification" loop makes repeatedly.
   */
  ensureDomain(domain: string): Promise<DomainStatus>;
}

/** Reject an empty send before spending a network round trip on it. */
export function assertSendable(req: SendRequest, provider: MailProviderId): void {
  if (!req.to.length) {
    throw new MailRejectedError('No recipients.', provider);
  }
  if (!req.text && !req.html) {
    throw new MailRejectedError('A message needs a text or html body.', provider);
  }
}

/**
 * Turn a failed HTTP response into the right error class.
 *
 * The provider's own body is preserved: for a rejection it is normally the only
 * text that says *why*, and paraphrasing it would throw away the one useful part.
 */
export async function raiseHttp(
  res: Response,
  provider: MailProviderId,
): Promise<never> {
  const body = await res.text().catch(() => '');
  const detail = body.trim().slice(0, 500) || res.statusText || `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) {
    throw new MailAuthError(detail, provider, res.status);
  }
  if (res.status >= 400 && res.status < 500) {
    throw new MailRejectedError(detail, provider, res.status);
  }
  throw new MailError(detail, provider, res.status);
}
