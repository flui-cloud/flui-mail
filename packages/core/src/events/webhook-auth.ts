/**
 * Proving that a webhook call came from the provider it claims to.
 *
 * This matters more than it looks. The endpoint these guard writes into the
 * suppression list, so an unauthenticated one lets a stranger stop an operator
 * from emailing whoever they choose — silently, because a suppressed address
 * looks exactly like an address that has never been written to.
 *
 * The two providers offer completely different mechanisms, and neither is
 * negotiable from our side:
 *
 * - **Brevo publishes no signature scheme at all.** The options it documents
 *   are an IP allowlist, credentials in the URL, or a token it sends back. So
 *   we mint a secret when registering the webhook and compare it on arrival.
 * - **ZeptoMail signs**, HMAC-SHA256 over the raw body with a timestamp, in a
 *   `producer-signature` header.
 *
 * `crypto.subtle` rather than `node:crypto`, deliberately: this package's index
 * has to stay loadable in a browser bundle, and Web Crypto is a global in both
 * runtimes. A `node:` import here would break the Web Component for a function
 * it could never have called.
 */

/** Header ZeptoMail signs with: `ts=<ms>;s=<hex>;s-algorithm=HmacSHA256`. */
export const ZEPTOMAIL_SIGNATURE_HEADER = 'producer-signature';

/**
 * Compare two secrets without letting the clock say how much of one is right.
 *
 * The length check leaks the length, which is not the secret. Everything after
 * it runs over the whole string regardless of where the first difference is.
 */
export function secretsMatch(presented: string | undefined, expected: string): boolean {
  if (!presented || presented.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return difference === 0;
}

/**
 * The bearer token Brevo hands back, pulled out of whichever header it arrived
 * in. Registered as `auth: { type: 'bearer', token }`, so it comes back as an
 * `Authorization` header — but a custom header is also configurable in Brevo's
 * console, and reading both costs nothing.
 */
export function bearerToken(headers: Record<string, string | undefined>): string | undefined {
  const authorization = header(headers, 'authorization');
  if (authorization) {
    const match = /^bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]) return match[1];
  }
  return header(headers, 'x-flui-webhook-token');
}

export interface SignatureVerdict {
  valid: boolean;
  /** Why not, for the log. Never returned to the caller of the webhook. */
  reason?: string;
}

/**
 * Verify ZeptoMail's `producer-signature` over the **raw** body.
 *
 * Raw, not re-serialised: a signature covers the exact bytes that were sent,
 * and `JSON.stringify(JSON.parse(body))` is a different string whenever key
 * order or number formatting differs. Re-serialising is the single most common
 * way a correct signature check reports failure forever.
 *
 * `toleranceMs` bounds replay. A signed request captured off the wire stays
 * valid without it, and replaying a bounce is a way to suppress an address
 * that recovered.
 */
export async function verifyZeptoMailSignature(
  signatureHeader: string | undefined,
  rawBody: string,
  key: string,
  options: { now?: number; toleranceMs?: number } = {},
): Promise<SignatureVerdict> {
  if (!signatureHeader) return { valid: false, reason: 'no_signature' };

  const parts = new Map<string, string>();
  for (const piece of signatureHeader.split(';')) {
    const at = piece.indexOf('=');
    if (at > 0) parts.set(piece.slice(0, at).trim().toLowerCase(), piece.slice(at + 1).trim());
  }

  const timestamp = parts.get('ts');
  const signature = parts.get('s');
  if (!timestamp || !signature) return { valid: false, reason: 'malformed_signature' };

  const algorithm = (parts.get('s-algorithm') ?? 'hmacsha256').toLowerCase();
  if (algorithm !== 'hmacsha256') return { valid: false, reason: `unsupported_algorithm:${algorithm}` };

  const tolerance = options.toleranceMs ?? 5 * 60 * 1000;
  const sent = Number(timestamp);
  if (!Number.isFinite(sent)) return { valid: false, reason: 'malformed_timestamp' };
  if (Math.abs((options.now ?? Date.now()) - sent) > tolerance) {
    return { valid: false, reason: 'stale_timestamp' };
  }

  const expected = await hmacSha256Hex(key, `${timestamp}${rawBody}`);
  return secretsMatch(signature.toLowerCase(), expected)
    ? { valid: true }
    : { valid: false, reason: 'signature_mismatch' };
}

export async function hmacSha256Hex(key: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const imported = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', imported, encoder.encode(message));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const direct = headers[name];
  if (direct) return direct;
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name);
  return found ? headers[found] : undefined;
}
