import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type { MailWindow, SendRequest } from '@flui-cloud/mail';
import { MailService, NotConfiguredError } from './service';
import type { ApiConfig } from './config';

const WINDOWS: MailWindow[] = ['24h', '7d', '14d', '30d'];

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export function createApp(config: ApiConfig, service: MailService) {
  return createServer((req, res) => {
    void handle(req, res, config, service).catch((error: unknown) => {
      send(res, 500, { message: (error as Error)?.message ?? 'Internal error' });
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  config: ApiConfig,
  service: MailService,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (path === '/healthz') return send(res, 200, { ok: true });

  if (!path.startsWith('/api/')) return serveWeb(res, config, path);

  // The console runs in a browser, which cannot attach an Authorization header
  // to its own page load. Exchanging the token for an httpOnly cookie once is
  // what makes the same secret work for a person and for a script — and keeps
  // it out of the page source, out of the URL and out of reach of any script
  // running on the page.
  if (req.method === 'POST' && path === '/api/v1/session') {
    return startSession(req, res, config);
  }

  if (!authorised(req, config)) {
    return send(res, 401, { message: 'Unauthorized' });
  }

  try {
    await route(req, res, url, path, service);
  } catch (error) {
    if (error instanceof BodyTooLarge) return refuseBody(req, res, error);
    if (error instanceof NotConfiguredError) return send(res, 503, { message: error.message });
    // The provider's own words reach the operator: a refusal explained is a
    // refusal someone can act on, and this layer is not the one to summarise it.
    return send(res, 502, { message: (error as Error)?.message ?? 'Provider request failed' });
  }
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  service: MailService,
): Promise<void> {
  const method = req.method ?? 'GET';

  if (method === 'GET' && path === '/api/v1/mail/overview') {
    const window = WINDOWS.find((w) => w === url.searchParams.get('window')) ?? '14d';
    return send(res, 200, await service.overview(window));
  }

  if (method === 'GET' && path === '/api/v1/mail/domains') {
    return send(res, 200, await service.domains());
  }

  if (method === 'GET' && path === '/api/v1/mail/readiness') {
    return send(res, 200, await service.readiness(url.searchParams.get('domain') ?? undefined));
  }

  if (method === 'GET' && path === '/api/v1/mail/events') {
    const kind = url.searchParams.get('kind');
    return send(
      res,
      200,
      await service.events({
        ...since(url, 'since', 'from'),
        ...since(url, 'until', 'to'),
        ...(kind ? { kinds: kind.split(',').map((k) => k.trim()) } : {}),
        ...(url.searchParams.get('sender') ? { sender: url.searchParams.get('sender')! } : {}),
        ...(url.searchParams.get('q') ? { search: url.searchParams.get('q')! } : {}),
        limit: Number(url.searchParams.get('limit') ?? 50),
        offset: Number(url.searchParams.get('offset') ?? 0),
      }),
    );
  }

  if (method === 'GET' && path === '/api/v1/mail/suppressions') {
    return send(res, 200, await service.suppressions());
  }

  const unsuppress = /^\/api\/v1\/mail\/suppressions\/(.+)$/.exec(path);
  if (method === 'DELETE' && unsuppress) {
    await service.unsuppress(decodeURIComponent(unsuppress[1]!));
    res.writeHead(204).end();
    return;
  }

  const publish = /^\/api\/v1\/mail\/domains\/([^/]+)\/publish$/.exec(path);
  if (method === 'POST' && publish) {
    return send(res, 200, await service.publishDomain(decodeURIComponent(publish[1]!)));
  }

  if (method === 'POST' && path === '/api/v1/mail/send') {
    const body = (await readBody(req)) as SendRequest;
    return send(res, 200, await service.send(body));
  }

  send(res, 404, { message: `No route for ${method} ${path}` });
}

function authorised(req: IncomingMessage, config: ApiConfig): boolean {
  if (!config.token) return true;
  const header = req.headers.authorization ?? '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  return matches(bearer, config.token) || matches(cookie(req, SESSION_COOKIE), config.token);
}

const SESSION_COOKIE = 'fm_session';

async function startSession(
  req: IncomingMessage,
  res: ServerResponse,
  config: ApiConfig,
): Promise<void> {
  let body: { token?: string };
  try {
    body = (await readBody(req)) as { token?: string };
  } catch (error) {
    if (error instanceof BodyTooLarge) return refuseBody(req, res, error);
    body = {};
  }

  if (!config.token || !matches(body.token ?? '', config.token)) {
    return send(res, 401, { message: 'That token is not the one this service was started with.' });
  }

  const attributes = ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=604800'];
  if (isSecureRequest(req)) attributes.push('Secure');

  res.setHeader(
    'set-cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(config.token)}; ${attributes.join('; ')}`,
  );
  send(res, 200, { ok: true });
}

/**
 * Whether this request reached us over TLS, including through a proxy.
 *
 * It decides the `Secure` attribute, and the cookie it guards carries the
 * service token itself — so a browser that later touches the plain-HTTP origin
 * would hand the credential to anyone reading the wire. Set unconditionally it
 * would be worse than useless: a `Secure` cookie is simply dropped over HTTP,
 * which locks an operator out of a deliberately local, TLS-free deployment.
 *
 * `x-forwarded-proto` is the proxy's word for it, and this service is meant to
 * run behind one. That header is only trustworthy from a proxy that sets it —
 * which is the deployment this file describes, and the reason it is not read
 * for anything that grants access.
 */
function isSecureRequest(req: IncomingMessage): boolean {
  const forwarded = (req.headers['x-forwarded-proto'] ?? '').toString().split(',')[0]?.trim();
  if (forwarded) return forwarded.toLowerCase() === 'https';
  return 'encrypted' in req.socket;
}

function cookie(req: IncomingMessage, name: string): string {
  const raw = req.headers.cookie ?? '';
  for (const part of raw.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return '';
}

/**
 * Constant-time comparison, and only after the lengths match.
 *
 * `timingSafeEqual` throws on differing lengths, which would itself be an
 * oracle — hence the length check first, which leaks only the length.
 */
function matches(presented: string, expected: string): boolean {
  if (presented.length !== expected.length || expected.length === 0) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
}

function since(url: URL, param: string, key: 'from' | 'to'): Record<string, Date> {
  const raw = url.searchParams.get(param);
  if (!raw) return {};
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? {} : { [key]: at };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * The largest body this service will hold in memory.
 *
 * A cap rather than a default: `/api/v1/session` is answered *before* the
 * credential is checked — it is where the credential is presented — so an
 * unbounded read there is memory a stranger can spend. Every legitimate body
 * here is a token or a short send request, orders of magnitude below this.
 */
const MAX_BODY_BYTES = 256 * 1024;

class BodyTooLarge extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_BODY_BYTES} bytes.`);
  }
}

/**
 * Answer a request whose body was refused, then hang up.
 *
 * The rest of the body is still arriving and will never be read, so the
 * connection cannot be reused — `Connection: close` says so, and the socket is
 * dropped only once the response has actually gone out.
 */
function refuseBody(req: IncomingMessage, res: ServerResponse, error: BodyTooLarge): void {
  res.setHeader('connection', 'close');
  res.on('finish', () => req.destroy());
  send(res, 413, { message: error.message });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Refused while reading, not after: the point is never to hold it at all.
    // Paused rather than destroyed — tearing the socket down here would race
    // the 413 and leave the caller with a reset connection and no reason.
    if (size > MAX_BODY_BYTES) {
      req.pause();
      throw new BodyTooLarge();
    }
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

/**
 * The console, from the same process.
 *
 * One deployable is the whole point of the catalog app: an operator installs it
 * and gets a URL, not a service plus a static host plus a CORS decision.
 */
function serveWeb(res: ServerResponse, config: ApiConfig, path: string): void {
  if (!config.webRoot) {
    return send(res, 404, { message: 'No web console bundled. Set FLUI_MAIL_WEB_ROOT.' });
  }

  const root = resolve(config.webRoot);
  const requested = resolve(join(root, normalize(path)));
  // A path that escapes the root is a traversal attempt, not a typo.
  const target =
    requested.startsWith(root) && existsSync(requested) && statSync(requested).isFile()
      ? requested
      : join(root, 'index.html');

  if (!existsSync(target)) {
    return send(res, 404, { message: 'Not found' });
  }

  res.writeHead(200, { 'content-type': MIME[extname(target)] ?? 'application/octet-stream' });
  createReadStream(target).pipe(res);
}
