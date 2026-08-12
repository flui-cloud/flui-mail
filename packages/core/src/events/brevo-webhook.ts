import { DeliveryEvent, DeliveryEventKind } from '../types';
import { BREVO_CUSTOM_HEADER } from '../drivers/brevo';

const PROVIDER = 'brevo' as const;

/**
 * Brevo's event names, in both spellings.
 *
 * The subscription list uses camelCase (`hardBounce`) and the delivered
 * payload uses snake_case (`hard_bounce`). They are the same events; accepting
 * only the spelling you registered with means every event silently maps to
 * nothing.
 */
const KINDS: Record<string, DeliveryEventKind> = {
  request: 'queued',
  sent: 'sent',
  delivered: 'delivered',
  deferred: 'deferred',
  hard_bounce: 'bounced',
  hardbounce: 'bounced',
  soft_bounce: 'deferred',
  softbounce: 'deferred',
  blocked: 'bounced',
  invalid_email: 'bounced',
  invalid: 'bounced',
  error: 'bounced',
  spam: 'complained',
  unsubscribed: 'unsubscribed',
};

/**
 * Which failures Brevo is telling us are final.
 *
 * Brevo never sends an SMTP code, so this naming *is* the evidence. `blocked`
 * counts: Brevo blocks an address because it already bounced or complained on
 * their side, so continuing to write to it is the behaviour that gets an
 * account suspended.
 */
/**
 * `error` is deliberately absent.
 *
 * It is Brevo refusing a message of *ours* — an unvalidated sender, a domain
 * that never authenticated — and the recipient had nothing to do with it.
 * Marking it permanent would suppress a perfectly good address for a mistake
 * in our own configuration, and quietly stop mail to that person once the
 * configuration was fixed.
 */
const PERMANENT = new Set(['hard_bounce', 'hardbounce', 'blocked', 'invalid_email', 'invalid']);
const TRANSIENT = new Set(['soft_bounce', 'softbounce', 'deferred']);

interface BrevoWebhookPayload {
  event?: string;
  email?: string;
  subject?: string;
  reason?: string;
  ts_event?: number;
  ts?: number;
  date?: string;
  'message-id'?: string;
  [BREVO_CUSTOM_HEADER]?: string;
  [key: string]: unknown;
}

/**
 * One Brevo webhook body, turned into events for the same sink the poller
 * feeds.
 *
 * Accepts a single object or a batch, because `batched: true` is a webhook
 * setting someone can turn on in Brevo's own console without telling us.
 *
 * Two things are missing from every Brevo payload and are worth knowing:
 *
 * - **No sender address.** `DeliveryEvent.from` is how the console attributes a
 *   message to an application, and Brevo does not send it. It is recovered
 *   from `X-Mailin-custom`, which the driver fills with the envelope sender on
 *   the way out. Mail sent through the same Brevo account by something other
 *   than Flui therefore arrives unattributed — which is correct, because it
 *   *was* sent by something else.
 * - **No SMTP code.** Permanence comes from the event name instead, carried in
 *   `permanent` so the suppression rules can act on it without a number nobody
 *   sent being invented to satisfy them.
 */
export function brevoEvents(body: unknown): DeliveryEvent[] {
  const payloads: BrevoWebhookPayload[] = Array.isArray(body)
    ? (body as BrevoWebhookPayload[])
    : [body as BrevoWebhookPayload];

  return payloads.flatMap((payload) => {
    if (!payload || typeof payload !== 'object') return [];

    const name = String(payload.event ?? '').toLowerCase();
    const kind = KINDS[name];
    const messageId = payload['message-id'];
    const recipient = payload.email;
    // No id or no recipient means nothing can be keyed or acted on. Recording
    // a partial row would create an event that can never be updated by the
    // next one about the same message.
    if (!kind || !messageId || !recipient) return [];

    const from = payload[BREVO_CUSTOM_HEADER];

    return [
      {
        kind,
        provider: PROVIDER,
        messageId,
        recipient,
        at: timestampOf(payload),
        ...(typeof from === 'string' && from.includes('@') ? { from } : {}),
        ...(payload.subject ? { subject: payload.subject } : {}),
        ...(payload.reason ? { reason: payload.reason } : {}),
        ...(PERMANENT.has(name) ? { permanent: true } : {}),
        ...(TRANSIENT.has(name) ? { permanent: false } : {}),
      },
    ];
  });
}

/**
 * `ts_event` is when the thing happened; `ts` is when the message was handled.
 * Preferring the first keeps a late bounce ordered after the send it refers to,
 * which is what the store's out-of-order guard compares.
 */
function timestampOf(payload: BrevoWebhookPayload): string {
  const seconds = payload.ts_event ?? payload.ts;
  if (typeof seconds === 'number' && Number.isFinite(seconds)) {
    return new Date(seconds * 1000).toISOString();
  }
  const parsed = payload.date ? Date.parse(payload.date) : Number.NaN;
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}
