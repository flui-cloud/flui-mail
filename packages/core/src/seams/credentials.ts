import { MailProviderId } from '../types';

/**
 * What a driver needs to authenticate. Intentionally flat and provider-shaped:
 * every field is optional except the token, because the providers genuinely
 * disagree about what else is required.
 */
export interface ProviderCredentials {
  provider: MailProviderId;
  /** Scaleway: the secret key. ZeptoMail: the send-mail token. SMTP: the password. */
  token: string;
  /** Scaleway: required — every call is scoped to a project. */
  projectId?: string;
  /**
   * Scaleway: the API region (`fr-par`). ZeptoMail: the regional API host
   * (`api.zeptomail.eu`), which is also where the account's data resides — so
   * getting this wrong is a data-residency mistake, not just a routing one.
   */
  region?: string;
}

/**
 * The credential seam.
 *
 * The standalone client resolves this from a passphrase-derived local keyring;
 * a hosted platform resolves it from its own credential store, per tenant. The
 * drivers above never branch on which — they receive a resolved credential and
 * nothing else, which is also why they hold no global state and are safe to
 * construct per request.
 */
export interface CredentialResolver {
  resolve(accountId: string): Promise<ProviderCredentials>;
}

export const CREDENTIAL_RESOLVER = Symbol('CREDENTIAL_RESOLVER');
