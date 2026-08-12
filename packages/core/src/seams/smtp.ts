import { MailAddress } from '../types';

/**
 * An envelope ready for a relay: everything decided, nothing left to interpret.
 *
 * `headers` is always present and already carries whatever the caller's
 * `reference` turned into, so an adapter is a field-for-field handover and has
 * no policy of its own to get wrong.
 */
export interface SmtpMessage {
  from: MailAddress;
  to: MailAddress[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: MailAddress;
  headers: Record<string, string>;
}

/** What the relay replied about one address, at the moment it was offered. */
export interface SmtpRecipientVerdict {
  recipient: string;
  /**
   * The relay's reply code for this address. 5xx is a permanent refusal — the
   * address is unusable and belongs on the do-not-send list; 4xx is temporary
   * and must not be, because suppressing on a full mailbox loses a real person.
   */
  code?: number;
  /** The relay's own words, which are usually the only explanation there is. */
  reason?: string;
}

export interface SmtpDelivery {
  /** The `Message-ID` the relay assigned, when it reports one. */
  messageId: string | null;

  /**
   * The addresses the relay took responsibility for — the list, not the count.
   *
   * A count is the half of the answer that cannot be acted on: SMTP settles
   * every recipient individually at `RCPT TO`, so a three-recipient message can
   * come back two accepted and one refused forever, and "accepted: 2" throws
   * away which one to stop writing to. For a relay this is the *only* outcome
   * anyone will ever learn, so discarding it is discarding the entire feedback
   * loop.
   */
  accepted: string[];

  /** Addresses refused outright, each with the reply that refused it. */
  rejected?: SmtpRecipientVerdict[];
}

/**
 * The SMTP seam.
 *
 * Speaking SMTP means sockets, which belong to a runtime rather than to this
 * package. Core is consumed by a laptop client, by a multi-tenant platform and
 * (for its types) by a browser component, and the third cannot load a transport
 * at all — so keeping the protocol on the far side of this interface is what
 * lets the package index stay importable from a browser bundle.
 *
 * It also lets each host keep the SMTP client it has already configured instead
 * of adopting ours. And it is what makes a generic relay usable at all: most of
 * the catalogue's applications are handed `SMTP_HOST`/`SMTP_PORT` and nothing
 * else, and this is the shape that serves them.
 */
export interface SmtpTransport {
  send(message: SmtpMessage): Promise<SmtpDelivery>;
  /** Prove the credentials and the route before a real message depends on them. */
  verify?(): Promise<void>;
}

export const SMTP_TRANSPORT = Symbol('SMTP_TRANSPORT');
