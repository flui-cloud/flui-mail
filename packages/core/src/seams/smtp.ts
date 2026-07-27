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

export interface SmtpDelivery {
  /** The `Message-ID` the relay assigned, when it reports one. */
  messageId: string | null;
  accepted: number;
}

/**
 * The SMTP seam.
 *
 * Speaking SMTP means a real dependency — `nodemailer` and the sockets under it
 * — and core has none, on purpose: it is consumed by a laptop client, by a
 * multi-tenant platform and (for its types) by a browser component, and a
 * transport dependency would exclude the third and constrain the first two.
 *
 * So the protocol lives on the far side of this interface and the driver above
 * stays pure. It is also what makes a generic relay usable at all: most of the
 * catalogue's applications are handed `SMTP_HOST`/`SMTP_PORT` and nothing else,
 * and this is the shape that serves them.
 */
export interface SmtpTransport {
  send(message: SmtpMessage): Promise<SmtpDelivery>;
  /** Prove the credentials and the route before a real message depends on them. */
  verify?(): Promise<void>;
}

export const SMTP_TRANSPORT = Symbol('SMTP_TRANSPORT');
