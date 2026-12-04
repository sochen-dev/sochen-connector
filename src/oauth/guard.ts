import type { CatalogApp } from "../catalog/schema.js";
import type { EventSink } from "../events.js";
import { spyFetch, Unavailable } from "../failure.js";
import { discoverServer } from "./discovery.js";
import type { ValidatedServer } from "./types.js";

export interface GuardOptions {
  readonly allowInsecureLocalhost: boolean;
  readonly now: () => number;
  readonly emit: EventSink;
  /** How long a successful discovery is reused. Default 60 s. */
  readonly cacheTtlMs?: number;
  /** Consecutive unreachable answers that open an issuer's breaker. Default 3. */
  readonly breakerThreshold?: number;
  /** How long an open breaker refuses before one trial call is let through. Default 30 s. */
  readonly breakerCooldownMs?: number;
}

type Breaker = { failures: number; openUntil: number; trial: boolean };

/**
 * Discovery with a short-lived cache per app and a circuit breaker per issuer. A provider that
 * can't be reached is refused quickly for a while, and only that provider: other issuers have
 * their own breaker. Only "unreachable" counts; an answer that doesn't match the catalog's pins
 * proves the server is up.
 */
export class DiscoveryGuard {
  private readonly cache = new Map<string, { server: ValidatedServer; until: number }>();
  private readonly breakers = new Map<string, Breaker>();
  private readonly ttl: number;
  private readonly threshold: number;
  private readonly cooldown: number;

  constructor(private readonly o: GuardOptions) {
    this.ttl = o.cacheTtlMs ?? 60_000;
    this.threshold = o.breakerThreshold ?? 3;
    this.cooldown = o.breakerCooldownMs ?? 30_000;
  }

  async discover(app: CatalogApp, fetchFn: typeof fetch): Promise<ValidatedServer> {
    const now = this.o.now();
    const key = `${app.id}\n${app.url}\n${app.issuer}`;
    const hit = this.cache.get(key);
    if (hit && hit.until > now) return hit.server;

    const b = this.breakers.get(app.issuer) ?? { failures: 0, openUntil: 0, trial: false };
    if (b.failures >= this.threshold) {
      // Open: refuse until the cooldown ends, then let exactly one call through to see whether it has recovered.
      if (now < b.openUntil || b.trial) throw new Unavailable("discovery_unreachable", "Could not reach the app's sign-in server.", { kind: "breaker_open" });
      b.trial = true;
      this.breakers.set(app.issuer, b);
      this.o.emit({ type: "breaker", issuer: app.issuer, state: "half_open" });
    }

    const spy = spyFetch(fetchFn, this.o.now);
    try {
      const server = await discoverServer(app, { fetch: spy.fetch, allowInsecureLocalhost: this.o.allowInsecureLocalhost });
      this.settle(app.issuer, true);
      this.cache.set(key, { server, until: this.o.now() + this.ttl });
      return server;
    } catch (e) {
      const unreachable = e instanceof Error && (e as { code?: string }).code === "discovery_unreachable";
      this.settle(app.issuer, !unreachable);
      if (unreachable) throw new Unavailable("discovery_unreachable", "Could not reach the app's sign-in server.", spy.cause(), spy.retryAfterMs());
      throw e;
    }
  }

  private settle(issuer: string, reachable: boolean): void {
    const b = this.breakers.get(issuer);
    if (reachable) {
      if (b && b.failures >= this.threshold) this.o.emit({ type: "breaker", issuer, state: "closed" });
      this.breakers.delete(issuer);
      return;
    }
    const next: Breaker = { failures: (b?.failures ?? 0) + 1, openUntil: 0, trial: false };
    if (next.failures >= this.threshold) {
      next.openUntil = this.o.now() + this.cooldown;
      if (!b || b.failures < this.threshold || b.trial) this.o.emit({ type: "breaker", issuer, state: "open" });
    }
    this.breakers.set(issuer, next);
  }

  /** Issuers whose breaker is open or half-open right now. */
  openIssuers(): string[] {
    return [...this.breakers].filter(([, b]) => b.failures >= this.threshold).map(([issuer]) => issuer);
  }
}
