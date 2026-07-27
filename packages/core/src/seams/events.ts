import { DeliveryEvent } from '../types';

/**
 * Where delivery outcomes end up.
 *
 * The two hosts fill this from opposite directions, and the seam exists so
 * nothing above has to know which:
 *
 * - a client running on someone's laptop has no public address, so it **polls**
 *   the provider and pushes what it finds through here;
 * - a hosted platform has a public endpoint, so its **webhook** handler calls
 *   the same method with what the provider sent it.
 *
 * Polling is not the lesser option. It is what lets the local client promise
 * that nothing about the user's mail ever reaches anyone else's server, which is
 * a property worth more than a few seconds of latency.
 */
export interface DeliveryEventSink {
  record(events: DeliveryEvent[]): Promise<void>;
}

export const DELIVERY_EVENT_SINK = Symbol('DELIVERY_EVENT_SINK');

/**
 * Pulling outcomes from a provider that has no way to reach us.
 * `since` is exclusive, so a caller can loop without re-reading what it has.
 */
export interface DeliveryEventSource {
  poll(since?: Date): Promise<DeliveryEvent[]>;
}

export const DELIVERY_EVENT_SOURCE = Symbol('DELIVERY_EVENT_SOURCE');
