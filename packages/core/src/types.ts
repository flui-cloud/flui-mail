/**
 * The vocabulary every driver is normalised to.
 *
 * Providers disagree about almost everything below the surface — Scaleway takes
 * `to: [{name, email}]` and `text`/`html`, ZeptoMail takes
 * `to: [{email_address: {address, name}}]` and `textbody`/`htmlbody` — so this
 * is the shape callers see and the drivers translate.
 */
/**
 * The two built-in API drivers, the generic relay — and anything else.
 *
 * Open on purpose: a driver written outside this package has to be able to name
 * itself, and a closed union would make `@flui-cloud/mail` the gatekeeper of
 * which providers exist. `(string & {})` keeps the three known ids in
 * autocomplete while accepting any other.
 */
export type MailProviderId = 'scaleway-tem' | 'zeptomail' | 'smtp' | (string & {});

export interface MailAddress {
  email: string;
  name?: string;
}

export interface SendRequest {
  from: MailAddress;
  to: MailAddress[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: MailAddress;
  headers?: Record<string, string>;
  /** The caller's own correlation id, echoed back. Never message content. */
  reference?: string;
}

export interface SendResult {
  provider: MailProviderId;
  /** The provider's handle for the send, when it returns one. */
  messageId: string | null;
  accepted: number;
}

export type DnsRecordKind = 'TXT' | 'MX' | 'CNAME';

/**
 * Why a record has to exist. The distinction matters because the three
 * authentication records fail differently: a missing SPF or DKIM makes mail
 * *look* forged, while a missing DMARC only means nobody is told about it.
 */
export type RecordPurpose = 'verification' | 'spf' | 'dkim' | 'dmarc' | 'mx';

export interface RequiredRecord {
  purpose: RecordPurpose;
  kind: DnsRecordKind;
  /** Fully qualified: `example.com`, `_dmarc.example.com`, `abc._domainkey.example.com`. */
  name: string;
  value: string;
  /** MX only. */
  priority?: number;
}

export interface ObservedRecord {
  kind: DnsRecordKind;
  name: string;
  value: string;
  priority?: number;
}

/**
 * Whether the provider will actually send for this domain.
 *
 * `verified` is the provider's verdict, not ours: we can confirm the records
 * resolve publicly, but only the provider decides whether it accepts the domain,
 * and it may lag behind DNS by minutes.
 */
export interface DomainStatus {
  domain: string;
  verified: boolean;
  records: RequiredRecord[];
  providerDomainId?: string;
  /** The provider's own explanation when it refuses. */
  lastError?: string;
}

export type DeliveryEventKind =
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'deferred'
  | 'bounced'
  | 'complained'
  | 'canceled';

/**
 * A delivery outcome. Deliberately metadata only — recipient, timing, verdict.
 * The message body is never carried here and never stored: this is a control
 * plane for sending, not a mailbox, and the difference is what keeps it out of
 * scope for retention obligations it has no business acquiring.
 */
export interface DeliveryEvent {
  kind: DeliveryEventKind;
  provider: MailProviderId;
  messageId: string;
  recipient: string;
  at: string;
  /** The provider's short reason for a bounce or refusal. Never body content. */
  reason?: string;
  /**
   * The SMTP status code the receiving server replied with, when the provider
   * reports one. 5xx is a permanent refusal and 4xx a temporary one, which is
   * the difference between suppressing an address for good and trying again.
   */
  code?: number;
  /**
   * The subject line, and the deliberate edge of what is kept: without it a log
   * cannot tell an invitation from a password reset, which is most of what it
   * is consulted for. The body is never carried and never stored.
   */
  subject?: string;
}

/**
 * Why an address must not be written to again.
 *
 * `complaint` is the heaviest: someone pressed *this is spam*, and sending to
 * them again costs the reputation every other message depends on.
 */
export type SuppressionReason = 'bounce' | 'complaint' | 'manual';

export interface SuppressionEntry {
  /** Normalised — compare through `normaliseAddress`, never raw. */
  address: string;
  reason: SuppressionReason;
  at: string;
  source?: MailProviderId;
  /** The provider's own words. Never body content. */
  detail?: string;
}
