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

/**
 * Which kind of mail this is, and therefore which rules apply to it.
 *
 * Not a judgement about content. Every party downstream draws the line in the
 * same place — one-to-one and triggered by a user action, versus one-to-many —
 * and none of them draws it at whether the message sells something. Scaleway
 * defines a transactional email as one "triggered by interactions with a
 * website or an application"; Google's bulk-sender rules key on volume and ask
 * for one-click unsubscribe on "marketing *and subscribed* messages". So a
 * subscribed announcement that sells nothing is still bulk, and "a mailing list
 * but not marketing" is not a category anyone recognises.
 *
 * It travels with the request because it cannot be inferred from the message:
 * an announcement and a promotion are indistinguishable to a receiver, and two
 * of the drivers here are forbidden by their provider's terms from carrying
 * either.
 */
export type SendScope = 'transactional' | 'bulk';

/**
 * What a driver is allowed to carry.
 *
 * Declared, never inferred. Scaleway TEM and ZeptoMail both forbid bulk in
 * their terms, and a driver that quietly accepted it would trade a
 * configuration error for a suspended account — which takes the password
 * resets down together with the newsletter. For a generic relay it is not
 * knowable at all, because it depends on which relay the operator pointed it
 * at, so the operator states it.
 */
export interface MailCapabilities {
  transactional: boolean;
  bulk: boolean;
}

/**
 * What a driver can ever find out about a message after it has left.
 *
 * Required for the same reason `MailCapabilities` is: silence would be read as
 * a verdict. A console that computes a delivery rate over a provider which
 * never reports deliveries shows 0% forever, and a healthy relay is condemned
 * by the absence of evidence rather than by evidence. So a driver states what
 * it can see, and everything above it is written against the statement rather
 * than against the counts.
 *
 * The three providers differ far more here than they do in what they can send:
 * one polls an API that knows every outcome, one is pushed a subset, and a
 * plain relay learns only whether the next hop took the message.
 */
export interface MailObservability {
  /**
   * How outcomes arrive, which is what a *host* has to act on: `webhook` means
   * it must expose an endpoint and register it, `poll` means it must schedule,
   * `none` means there is nothing to wire and nothing will ever appear.
   */
  channel: 'none' | 'poll' | 'webhook';

  /**
   * The kinds that can ever be known for this provider. Anything absent never
   * arrives, no matter how long anyone waits.
   *
   * Includes what the send call itself settles, not only what the event
   * channel later carries: every provider answers "did you take it", so `sent`
   * is knowable even where `channel` is `none`.
   */
  reports: DeliveryEventKind[];

  /**
   * Kinds that arrive, but not all of them — a subset of `reports`.
   *
   * The distinction is not pedantry, it is whether the do-not-send list can be
   * trusted: an SMTP relay refuses some addresses to your face and lets the
   * rest fail hours later in a bounce message nobody here reads. Reporting
   * "bounces: yes" for that would promise a suppression list that quietly has
   * holes in it.
   */
  partial?: DeliveryEventKind[];

  /**
   * One sentence naming the gap, shown verbatim. Provider-specific prose,
   * because the reason is provider-specific and a generic "limited reporting"
   * tells an operator nothing about what to do instead.
   */
  limitation?: string;
}

/** Whether this driver can ever produce `kind`, per its own declaration. */
export function reports(
  observability: MailObservability,
  kind: DeliveryEventKind,
): boolean {
  return observability.reports.includes(kind);
}

/**
 * Whether a rate over `kind` is worth showing.
 *
 * False for a kind that never arrives — where the honest display is no number
 * at all, not a zero — and false for one that arrives incompletely, where a
 * percentage would be arithmetic on a sample the reader cannot see the size of.
 */
export function rateIsMeaningful(
  observability: MailObservability,
  kind: DeliveryEventKind,
): boolean {
  return (
    observability.reports.includes(kind) &&
    !(observability.partial ?? []).includes(kind)
  );
}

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
  /**
   * Defaults to `transactional`, because that is what a caller who has not
   * thought about it is sending. A driver that cannot carry the stated scope
   * refuses the message rather than discovering the rule from a suspension.
   */
  scope?: SendScope;
}

export interface SendResult {
  provider: MailProviderId;
  /** The provider's handle for the send, when it returns one. */
  messageId: string | null;
  accepted: number;

  /**
   * Outcomes the send itself already settled, ready for the same sink the
   * poller and the webhook handler feed.
   *
   * Most drivers hand back nothing here, because for them the send is only a
   * handover and the verdicts arrive later through their own channel. A relay
   * is the opposite case: `RCPT TO` is the entire conversation anyone will ever
   * have about those addresses, and without this field the host would have to
   * special-case one driver to keep it.
   */
  events?: DeliveryEvent[];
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
  /**
   * The provider will authenticate mail from this domain. The one flag that
   * decides whether a send succeeds.
   */
  verified: boolean;

  /**
   * The provider accepts that the domain is yours, which is **not** the same
   * as being able to send from it.
   *
   * Optional because not every provider separates them. Where one does —
   * Brevo has `verified` for ownership and `authenticated` for DKIM — the two
   * fail for different reasons and are fixed in different places, and folding
   * them into a single boolean leaves an operator watching one number that
   * never moves with no way to tell which half they are waiting on.
   */
  ownershipVerified?: boolean;

  records: RequiredRecord[];

  /**
   * Every record key the provider named, understood or not.
   *
   * Diagnostic only. A provider that names a record a driver has no case for
   * produces exactly the symptom a slow provider does — nothing published,
   * nothing explained — so the raw list travels alongside the parsed one and
   * the difference between the two counts is visible instead of inferred.
   */
  providerRecordKeys?: string[];

  providerDomainId?: string;
  /** The provider's own explanation when it refuses. */
  lastError?: string;
}

/** What a provider said when asked to look at a domain again. */
export interface AuthenticationAttempt {
  /** Whether the provider accepted the request to re-check. Not a verdict. */
  accepted: boolean;
  /** Its own words, kept whether it agreed or refused. */
  detail?: string;
}

/**
 * How far from sending a provider is, one requirement at a time.
 *
 * Getting a provider ready is not one switch: an account, a plan, a credential
 * with the right scope, a registered domain, published records, a verdict. Some
 * of those a host can perform on the caller's behalf and some it cannot, and
 * which is which differs per provider — so the driver *describes* them and the
 * host decides what to do with the description.
 *
 * This exists so a host does not hand-write an onboarding wizard per provider.
 * The same list drives a CLI checklist, a dashboard flow and an agent's tool
 * output, and adding a provider adds a driver rather than a fourth wizard.
 */
export type ReadinessStatus =
  /** Done. Nothing to do here. */
  | 'satisfied'
  /** The host can do this itself — registering the domain, publishing records. */
  | 'automatable'
  /** Only a person can: an account, an identity check, a permission in a console. */
  | 'manual'
  /** Under way at the provider, or genuinely not knowable yet. Not an error. */
  | 'pending';

export interface MailReadinessStep {
  /** Stable across providers so a host can key off it: `credential`, `domain`, `dns`, … */
  id: string;
  status: ReadinessStatus;
  /**
   * The provider's own machine-readable explanation, when it gives one —
   * Scaleway answers `permission_denied` / `domain_not_found` here rather than
   * leaving it to be inferred from an HTTP code.
   */
  reason?: string;
  /** What a person has to do. Present exactly when `status` is `manual`. */
  action?: string;
  /** Where they do it. */
  consoleUrl?: string;
}

export interface MailReadiness {
  provider: MailProviderId;
  /** True only when every step is satisfied. `pending` is not ready. */
  ready: boolean;
  steps: MailReadinessStep[];
}

export type DeliveryEventKind =
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'deferred'
  | 'bounced'
  | 'complained'
  | 'unsubscribed'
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
  /**
   * The envelope sender, when the provider reports it.
   *
   * This is the axis a control plane groups by: an application is recognised by
   * the address it sends from, which every provider knows, rather than by a
   * correlation id, which travels out on the message and mostly does not come
   * back. Deriving it this way also works for mail this process never sent.
   */
  from?: string;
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
   * The provider's own verdict on whether this failure is final, for the
   * providers that state it instead of passing on a code.
   *
   * Brevo and ZeptoMail both name the distinction directly — hard bounce
   * versus soft bounce — and neither forwards an SMTP code. Without somewhere
   * to put that, a hard bounce would arrive with prose and no number, be
   * classified as unexplained, and never suppress the dead address it was
   * reporting. Deriving a plausible code instead would write a number into the
   * record that no server ever sent.
   */
  permanent?: boolean;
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
 *
 * `unsubscribe` is the one that is not about the address being bad at all —
 * the mailbox works, the person reads their mail, they asked to be left off a
 * list. Which is why it carries a different scope, below.
 */
export type SuppressionReason = 'bounce' | 'complaint' | 'unsubscribe' | 'manual';

/**
 * How far a suppression reaches.
 *
 * `all` is an address nothing can be delivered to — a mailbox that does not
 * exist is not selectively absent. `bulk` is an address that asked to stop
 * receiving one-to-many mail and is still waiting for the password reset it
 * requested thirty seconds ago.
 *
 * Collapsing the two is how an unsubscribe from a newsletter silently locks
 * someone out of their own account, with no error anywhere — the exact silence
 * this package exists to break.
 */
export type SuppressionScope = 'all' | 'bulk';

export interface SuppressionEntry {
  /** Normalised — compare through `normaliseAddress`, never raw. */
  address: string;
  reason: SuppressionReason;
  /** Required rather than defaulted: getting this wrong is silent, so it is asked for. */
  scope: SuppressionScope;
  at: string;
  source?: MailProviderId;
  /** The provider's own words. Never body content. */
  detail?: string;
}
