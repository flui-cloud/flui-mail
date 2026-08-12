import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  appliesTo,
  mergeSuppressions,
  normaliseAddress,
  type DeliveryEvent,
  type SendScope,
  type SuppressionEntry,
  type SuppressionStore,
} from '@flui-cloud/mail';

/**
 * State for a single-tenant deployment: one SQLite file, no server to run.
 *
 * The schema is the same shape the hosted platform uses, for the same reasons —
 * one row per message and recipient, because a provider reports what a message
 * *is* rather than what happened to it, and the poller re-reads a window it has
 * already seen so that a refusal landing hours late is not missed.
 */
export class MailStore implements SuppressionStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mail_events (
        message_id TEXT NOT NULL,
        recipient  TEXT NOT NULL,
        kind       TEXT NOT NULL,
        provider   TEXT NOT NULL,
        from_addr  TEXT,
        subject    TEXT,
        at         TEXT NOT NULL,
        reason     TEXT,
        code       INTEGER,
        PRIMARY KEY (message_id, recipient)
      );
      CREATE INDEX IF NOT EXISTS idx_mail_events_at ON mail_events (at);
      CREATE INDEX IF NOT EXISTS idx_mail_events_from ON mail_events (from_addr);

      CREATE TABLE IF NOT EXISTS mail_suppressions (
        address TEXT PRIMARY KEY,
        reason  TEXT NOT NULL,
        scope   TEXT NOT NULL DEFAULT 'all',
        at      TEXT NOT NULL,
        source  TEXT,
        detail  TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  /* ---------------------------------------------------------------- events */

  /**
   * `ON CONFLICT … WHERE excluded.at >= at` is the whole design in one clause:
   * re-reading is free, and a reply arriving out of order can never overwrite a
   * newer verdict with an older one.
   */
  recordEvents(events: readonly DeliveryEvent[]): number {
    const insert = this.db.prepare(`
      INSERT INTO mail_events (message_id, recipient, kind, provider, from_addr, subject, at, reason, code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (message_id, recipient) DO UPDATE SET
        kind = excluded.kind,
        subject = excluded.subject,
        at = excluded.at,
        reason = excluded.reason,
        code = excluded.code,
        from_addr = excluded.from_addr
      WHERE excluded.at >= mail_events.at
    `);

    let written = 0;
    for (const event of events) {
      const recipient = normaliseAddress(event.recipient ?? '');
      if (!event.messageId || !recipient || !event.at) continue;
      const result = insert.run(
        event.messageId,
        recipient,
        event.kind,
        event.provider,
        event.from ? normaliseAddress(event.from) : null,
        event.subject ?? null,
        event.at,
        event.reason ?? null,
        event.code ?? null,
      );
      written += Number(result.changes ?? 0);
    }
    return written;
  }

  between(from: Date, to: Date): DeliveryEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM mail_events WHERE at >= ? AND at <= ? ORDER BY at ASC')
      .all(from.toISOString(), to.toISOString());
    return rows.map(toEvent);
  }

  page(query: {
    from?: Date;
    to?: Date;
    kinds?: string[];
    sender?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): DeliveryEvent[] {
    const where: string[] = [];
    const params: unknown[] = [];

    if (query.from) {
      where.push('at >= ?');
      params.push(query.from.toISOString());
    }
    if (query.to) {
      where.push('at <= ?');
      params.push(query.to.toISOString());
    }
    if (query.kinds?.length) {
      where.push(`kind IN (${query.kinds.map(() => '?').join(', ')})`);
      params.push(...query.kinds);
    }
    if (query.sender) {
      where.push('from_addr = ?');
      params.push(normaliseAddress(query.sender));
    }
    if (query.search?.trim()) {
      where.push('(recipient LIKE ? OR from_addr LIKE ?)');
      const like = `%${query.search.trim().toLowerCase()}%`;
      params.push(like, like);
    }

    params.push(Math.min(query.limit ?? 50, 200), query.offset ?? 0);
    const rows = this.db
      .prepare(
        `SELECT * FROM mail_events ${
          where.length ? `WHERE ${where.join(' AND ')}` : ''
        } ORDER BY at DESC LIMIT ? OFFSET ?`,
      )
      .all(...(params as never[]));
    return rows.map(toEvent);
  }

  newestAt(): Date | null {
    const row = this.db.prepare('SELECT MAX(at) AS max FROM mail_events').get() as
      | { max?: string | null }
      | undefined;
    return row?.max ? new Date(row.max) : null;
  }

  /** Recipient addresses belong to other people. They leave on schedule. */
  purge(retentionDays: number): number {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const result = this.db.prepare('DELETE FROM mail_events WHERE at < ?').run(cutoff);
    return Number(result.changes ?? 0);
  }

  /* ---------------------------------------------------------- suppressions */

  async suppressed(
    addresses: readonly string[],
    scope: SendScope = 'transactional',
  ): Promise<SuppressionEntry[]> {
    if (!addresses.length) return [];
    const wanted = addresses.map(normaliseAddress);
    const rows = this.db
      .prepare(
        `SELECT * FROM mail_suppressions WHERE address IN (${wanted.map(() => '?').join(', ')})`,
      )
      .all(...(wanted as never[]));
    return rows.map(toSuppression).filter((entry) => appliesTo(entry, scope));
  }

  async list(): Promise<SuppressionEntry[]> {
    const rows = this.db.prepare('SELECT * FROM mail_suppressions ORDER BY at DESC').all();
    return rows.map(toSuppression);
  }

  /**
   * Folded on write, so recording the same bounce twice leaves one entry: the
   * strongest reason wins and, among equals, the earliest — the row says when
   * sending stopped rather than restating the latest retry.
   */
  async add(entries: readonly SuppressionEntry[]): Promise<void> {
    if (!entries.length) return;
    const held = await this.suppressed(entries.map((e) => e.address), 'bulk');
    const merged = mergeSuppressions(held, entries);

    const upsert = this.db.prepare(`
      INSERT INTO mail_suppressions (address, reason, scope, at, source, detail)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (address) DO UPDATE SET
        reason = excluded.reason,
        scope = excluded.scope,
        at = excluded.at,
        source = excluded.source,
        detail = excluded.detail
    `);
    for (const entry of merged) {
      upsert.run(
        entry.address,
        entry.reason,
        entry.scope,
        entry.at,
        entry.source ?? null,
        entry.detail ?? null,
      );
    }
  }

  async remove(address: string): Promise<void> {
    this.db.prepare('DELETE FROM mail_suppressions WHERE address = ?').run(normaliseAddress(address));
  }
}

function toEvent(row: unknown): DeliveryEvent {
  const r = row as Record<string, string | number | null>;
  return {
    kind: r['kind'] as DeliveryEvent['kind'],
    provider: r['provider'] as DeliveryEvent['provider'],
    messageId: String(r['message_id']),
    recipient: String(r['recipient']),
    at: String(r['at']),
    ...(r['from_addr'] ? { from: String(r['from_addr']) } : {}),
    ...(r['subject'] ? { subject: String(r['subject']) } : {}),
    ...(r['reason'] ? { reason: String(r['reason']) } : {}),
    ...(r['code'] !== null && r['code'] !== undefined ? { code: Number(r['code']) } : {}),
  };
}

function toSuppression(row: unknown): SuppressionEntry {
  const r = row as Record<string, string | null>;
  return {
    address: String(r['address']),
    reason: r['reason'] as SuppressionEntry['reason'],
    scope: r['scope'] as SuppressionEntry['scope'],
    at: String(r['at']),
    ...(r['source'] ? { source: r['source'] as SuppressionEntry['source'] } : {}),
    ...(r['detail'] ? { detail: String(r['detail']) } : {}),
  };
}
