import { readConfig } from './config';
import { MailStore } from './store';
import { MailService } from './service';
import { createApp } from './server';

/**
 * The standalone control plane: one process, one SQLite file, one URL.
 *
 * Everything it knows about email comes from `@flui-cloud/mail`, which is the
 * same package the hosted platform uses. That is the point of it existing at
 * all — it is the reference implementation of the console contract, and if the
 * two ever disagree about what a bounce rate means, this is where it shows.
 */
async function main(): Promise<void> {
  const config = readConfig();
  const store = new MailStore(config.databasePath);
  const service = new MailService(store, config.credentials, config.retentionDays);

  if (!config.credentials) {
    console.warn(
      '[flui-mail] starting without a provider credential — readiness will say so, and ' +
        'nothing will be polled until SCW_SECRET_KEY and SCW_DEFAULT_PROJECT_ID are set.',
    );
  }
  if (!config.token) {
    console.warn('[flui-mail] running unauthenticated (FLUI_MAIL_ALLOW_ANONYMOUS=1).');
  }

  const poll = async () => {
    try {
      const { read, stored } = await service.poll();
      if (read > 0) console.log(`[flui-mail] polled ${read} outcomes, ${stored} written`);
    } catch (error) {
      console.warn(`[flui-mail] poll skipped: ${(error as Error)?.message ?? error}`);
    }
  };

  const timers = [
    setInterval(() => void poll(), config.pollIntervalMs),
    // Retention runs on its own clock: deleting other people's addresses has to
    // keep happening on a host whose provider credential has gone stale.
    setInterval(() => {
      const removed = service.purge();
      if (removed > 0) console.log(`[flui-mail] purged ${removed} events past retention`);
    }, 24 * 60 * 60 * 1000),
  ];
  for (const timer of timers) timer.unref?.();

  if (config.credentials) void poll();

  const server = createApp(config, service);
  server.listen(config.port, config.host, () => {
    console.log(`[flui-mail] listening on http://${config.host}:${config.port}`);
  });

  const stop = () => {
    for (const timer of timers) clearInterval(timer);
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

void main().catch((error: unknown) => {
  console.error(`[flui-mail] ${(error as Error)?.message ?? error}`);
  process.exit(1);
});
