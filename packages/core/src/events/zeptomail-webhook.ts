import { DeliveryEvent, DeliveryEventKind } from '../types';

const PROVIDER = 'zeptomail' as const;

/**
 * Zoho's event names. Only failures arrive: ZeptoMail's webhook offers no
 * delivery notification, which is why the driver declares that it can never
 * confirm one.
 */
const KINDS: Record<string, DeliveryEventKind> = {
  hardbounce: 'bounced',
  hard_bounce: 'bounced',
  email_hardbounce: 'bounced',
  softbounce: 'deferred',
  soft_bounce: 'deferred',
  email_softbounce: 'deferred',
  bounce: 'bounced',
  fbl: 'complained',
  feedbackloop: 'complained',
  feedback_loop: 'complained',
  complaint: 'complained',
  spam: 'complained',
};

const PERMANENT = new Set(['hardbounce', 'hard_bounce', 'email_hardbounce', 'bounce']);
const TRANSIENT = new Set(['softbounce', 'soft_bounce', 'email_softbounce']);

/**
 * One ZeptoMail webhook body, turned into events.
 *
 * **The nesting here is written from Zoho's field list, not from a captured
 * payload.** Zoho documents the fields — `event_name`, `event_message` holding
 * `email_info` and `event_data`, and `webhook_request_id` — but publishes no
 * complete example, so the exact depth of `event_data.details` is inferred.
 * The reader below therefore looks for each field at the documented path *and*
 * one level out, and returns nothing rather than a half-built event when it
 * cannot find a recipient. Confirm it against a real delivery before trusting
 * the suppression list it feeds.
 *
 * Unlike Brevo, ZeptoMail does send the sender address, so `from` — the axis
 * the console groups by — needs no header trick to survive the round trip.
 */
export function zeptoMailEvents(body: unknown): DeliveryEvent[] {
  const payloads = Array.isArray(body) ? body : [body];

  return payloads.flatMap((raw) => {
    const payload = asRecord(raw);
    if (!payload) return [];

    const name = String(payload['event_name'] ?? '').toLowerCase().replace(/[\s-]/g, '_');
    const kind = KINDS[name] ?? KINDS[name.replace(/_/g, '')];
    if (!kind) return [];

    const message = asRecord(payload['event_message']) ?? payload;
    const info = asRecord(message['email_info']) ?? message;
    const data = first(message['event_data']) ?? first(payload['event_data']) ?? {};
    const details = asRecord(data['details']) ?? data;

    const recipient = firstRecipient(info['to']);
    const messageId =
      str(info['email_reference']) ??
      str(info['client_reference']) ??
      str(payload['webhook_request_id']);
    if (!recipient || !messageId) return [];

    const reason = str(details['reason']) ?? str(details['diagnostic_message']);
    const at = timestampOf(str(details['time']) ?? str(info['processed_time']));

    return [
      {
        kind,
        provider: PROVIDER,
        messageId,
        recipient,
        at,
        ...(addressOf(info['from']) ? { from: addressOf(info['from'])! } : {}),
        ...(str(info['subject']) ? { subject: str(info['subject'])! } : {}),
        ...(reason ? { reason } : {}),
        ...(PERMANENT.has(name) ? { permanent: true } : {}),
        ...(TRANSIENT.has(name) ? { permanent: false } : {}),
      },
    ];
  });
}

/**
 * Zoho wraps addresses as `{ address, name }`, sometimes inside
 * `{ email_address: { … } }`, and sometimes it is already a bare string.
 */
function addressOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.includes('@') ? value : undefined;
  const record = asRecord(value);
  if (!record) return undefined;
  const inner = asRecord(record['email_address']);
  return str(record['address']) ?? str(record['email']) ?? (inner ? addressOf(inner) : undefined);
}

function firstRecipient(value: unknown): string | undefined {
  const entry = Array.isArray(value) ? value[0] : value;
  return addressOf(entry);
}

function timestampOf(value: string | undefined): string {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function first(value: unknown): Record<string, unknown> | undefined {
  return asRecord(Array.isArray(value) ? value[0] : value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
