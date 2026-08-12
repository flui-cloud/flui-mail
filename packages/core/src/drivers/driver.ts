import {
  DomainStatus,
  MailCapabilities,
  MailObservability,
  MailProviderId,
  MailReadiness,
  SendRequest,
  SendResult,
} from '../types';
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

  /**
   * What this driver may carry. Required, because the interesting answer is
   * `bulk: false` and a driver that omitted it would be read as permissive.
   */
  readonly capabilities: MailCapabilities;

  /**
   * What this driver can ever learn about a message once it is gone. Required
   * for the same reason `capabilities` is — see `MailObservability`.
   */
  readonly observability: MailObservability;

  send(req: SendRequest): Promise<SendResult>;

  /**
   * Register the domain if the provider has not seen it, and report what it
   * still wants published. Idempotent — this is the call a "waiting for
   * verification" loop makes repeatedly.
   */
  ensureDomain(domain: string): Promise<DomainStatus>;

  /**
   * What still stands between this credential and a sent message.
   *
   * Optional because it is a courtesy, not a contract: a driver that omits it
   * simply offers no structured onboarding, and the host falls back to trying
   * the operation and reading the error. Contrast `capabilities`, which is
   * required — there, silence would be read as permission.
   */
  readiness?(domain?: string): Promise<MailReadiness>;
}

/**
 * Reject a send that cannot succeed before spending a network round trip on it
 * — and, for scope, before spending an account on it.
 *
 * `capabilities` is a required argument rather than an optional guard: the
 * check it performs is the one whose absence is invisible. An empty message
 * comes back as an error from the provider anyway; bulk sent through a
 * transactional-only provider is accepted, delivered, and answered weeks later
 * with a suspension that stops the password resets too.
 */
export function assertSendable(
  req: SendRequest,
  provider: MailProviderId,
  capabilities: MailCapabilities,
): void {
  if (!req.to.length) {
    throw new MailRejectedError('No recipients.', provider);
  }
  if (!req.text && !req.html) {
    throw new MailRejectedError('A message needs a text or html body.', provider);
  }
  const scope = req.scope ?? 'transactional';
  const allowed = scope === 'bulk' ? capabilities.bulk : capabilities.transactional;
  if (!allowed) {
    throw new MailRejectedError(
      `${provider} does not carry ${scope} mail. Send it through a provider whose terms ` +
        `allow it, from a separate sending domain — sharing one with transactional mail is ` +
        `how a problem with the list takes the password resets down with it.`,
      provider,
    );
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
  /** The body, when the caller has already consumed it — a stream reads once. */
  read?: string,
): Promise<never> {
  const body = read ?? (await res.text().catch(() => ''));
  const detail = body.trim().slice(0, 500) || res.statusText || `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) {
    throw new MailAuthError(detail, provider, res.status);
  }
  if (res.status >= 400 && res.status < 500) {
    throw new MailRejectedError(detail, provider, res.status);
  }
  throw new MailError(detail, provider, res.status);
}
