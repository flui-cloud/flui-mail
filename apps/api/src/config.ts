import type { ProviderCredentials } from '@flui-cloud/mail';

/**
 * Everything this service needs, read once at boot.
 *
 * Env rather than a config file: the deployment target is a container in a
 * catalog, where the operator sets variables and never edits a file inside an
 * image.
 */
export interface ApiConfig {
  port: number;
  host: string;
  databasePath: string;
  /** Static console build, served from the same process so this is one deployable. */
  webRoot: string | null;
  token: string | null;
  credentials: ProviderCredentials | null;
  pollIntervalMs: number;
  retentionDays: number;
}

const DEFAULT_POLL_MS = 5 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;

export function readConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const token = env.FLUI_MAIL_TOKEN?.trim() || null;
  const anonymous = env.FLUI_MAIL_ALLOW_ANONYMOUS === '1';

  if (!token && !anonymous) {
    // This surface lists recipient addresses. Starting it open by accident is
    // not a configuration mistake anyone notices, so it is refused instead.
    throw new Error(
      'Set FLUI_MAIL_TOKEN to a secret of your choosing. This service exposes recipient ' +
        'addresses and delivery failures, so it does not start unauthenticated. To run it on a ' +
        'trusted network anyway, set FLUI_MAIL_ALLOW_ANONYMOUS=1 and mean it.',
    );
  }

  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    databasePath: env.FLUI_MAIL_DB ?? './data/mail.sqlite',
    webRoot: env.FLUI_MAIL_WEB_ROOT ?? null,
    token,
    credentials: scalewayFrom(env),
    pollIntervalMs: Number(env.FLUI_MAIL_POLL_MS ?? DEFAULT_POLL_MS),
    retentionDays: Number(env.FLUI_MAIL_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS),
  };
}

/**
 * Scaleway's own variable names, not ours.
 *
 * Anyone deploying this already has `SCW_SECRET_KEY` exported for the CLI, and
 * inventing a parallel name would mean the same secret in two places.
 */
function scalewayFrom(env: NodeJS.ProcessEnv): ProviderCredentials | null {
  const token = env.SCW_SECRET_KEY?.trim();
  const projectId = env.SCW_DEFAULT_PROJECT_ID?.trim();
  if (!token || !projectId) return null;
  return {
    provider: 'scaleway-tem',
    token,
    projectId,
    ...(env.SCW_DEFAULT_REGION?.trim() ? { region: env.SCW_DEFAULT_REGION.trim() } : {}),
  };
}
