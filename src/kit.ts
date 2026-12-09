import type { AuditWriter } from "./audit/index.js";
import type { ConnectorHooks, Limits } from "./connector.js";
import type { ConnectorEvent } from "./events.js";
import type { Sealer } from "./crypto/index.js";
import type { Store } from "./store/types.js";
import type { Principal } from "./types.js";

/** The connector's own parts, handed to the SDK, the gateway and the pages. Not a stable interface. @internal */
export interface Kit {
  readonly store: Store;
  readonly sealer: Sealer;
  readonly now: () => number;
  readonly audit: AuditWriter;
  readonly limits: Required<Limits>;
  readonly hooks: ConnectorHooks;
  readonly emit: (event: ConnectorEvent) => void;
  /** Counts one use of a fixed window and throws `rate_limited` past `max`. */
  readonly limit: (key: string, windowMs: number, max: number) => Promise<void>;
  readonly active: (principal: Principal) => Promise<boolean>;
}
