// The A2A cache: core's QueryCache over A2AKey, plus a listener hook that can be
// attached after construction (core takes `events` only in its constructor).

import { QueryCache, type ExternalInvalidateEvent as CoreExternalInvalidateEvent } from "@johnhenry/agent-query-core";

import { serializeA2AKey, type A2AKey } from "./keys.js";

export type ExternalInvalidateEvent = CoreExternalInvalidateEvent<A2AKey>;

export class A2ACache extends QueryCache<A2AKey> {
  private readonly externalListeners: Set<(event: ExternalInvalidateEvent) => void>;

  constructor() {
    const listeners = new Set<(event: ExternalInvalidateEvent) => void>();
    super({
      serializeKey: serializeA2AKey,
      events: {
        onExternalInvalidate: (event) => {
          for (const l of [...listeners]) l(event);
        },
      },
    });
    this.externalListeners = listeners;
  }

  /**
   * Register a listener fired on every `invalidateTags()`/`invalidateKeys()`
   * call and on every pushed update folded by `A2AQuery.ingestPush`, whether or
   * not this cache holds a matching entry. For bridges that mirror this cache
   * into another store (e.g. TanStack Query). Returns an unsubscribe function.
   */
  onExternalInvalidate(listener: (event: ExternalInvalidateEvent) => void): () => void {
    this.externalListeners.add(listener);
    return () => void this.externalListeners.delete(listener);
  }

  /**
   * Tell `onExternalInvalidate` listeners that these tags changed WITHOUT
   * marking entries stale: for updates already written here (a folded push),
   * where `invalidateTags` would stale fresh data and cause a refetch.
   */
  notifyExternalInvalidate(event: ExternalInvalidateEvent): void {
    for (const l of [...this.externalListeners]) l(event);
  }
}
