import { SendScope, SuppressionEntry } from '../types';

/**
 * Where the do-not-send list lives.
 *
 * A seam because the two hosts differ on both storage and scale: the local
 * client keeps a file it can read in full, while the hosted platform keeps a
 * table per tenant and cannot afford to load it to answer one question. Hence
 * `suppressed`, which asks about the addresses actually being written to — a
 * filter over a list in one implementation, a `WHERE … IN` in the other.
 *
 * Implementations are expected to fold on write with `mergeSuppressions`, so
 * that recording the same bounce twice leaves one entry rather than two.
 */
export interface SuppressionStore {
  /**
   * Of these addresses, the ones that must not be written to for this scope,
   * and why. `scope` is part of the question rather than a filter applied
   * afterwards: the hosted implementation answers it in the `WHERE` clause, and
   * an implementation that ignored it would hold back a password reset from
   * someone who had only left a mailing list.
   */
  suppressed(addresses: readonly string[], scope?: SendScope): Promise<SuppressionEntry[]>;
  list(): Promise<SuppressionEntry[]>;
  add(entries: readonly SuppressionEntry[]): Promise<void>;
  /**
   * Undo. Deliberately present: a mailbox that was full in March exists again
   * in April, and a list with no way out of it eventually suppresses the
   * operator's own address.
   */
  remove(address: string): Promise<void>;
}

export const SUPPRESSION_STORE = Symbol('SUPPRESSION_STORE');
