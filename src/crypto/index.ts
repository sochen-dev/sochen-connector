import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { ConnectorError } from "../types.js";

/** What a sealed blob holds. A blob of one kind never opens as another. */
export type SealKind = "grant" | "pending" | "client" | "revocation";

/** `{ current: "k2", keys: { k1: "<base64 of 32 bytes>", k2: "..." } }`. New seals use `current`; every listed key still opens. */
export interface KeyRingInput {
  readonly current: string;
  readonly keys: Readonly<Record<string, string>>;
}

const VERSION = "v1";
const AAD_PREFIX = "sochen-connector/v1";
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

export interface Sealer {
  /** Seals `plaintext` to its context: the same `fields` must be given to open it. */
  seal(kind: SealKind, fields: readonly string[], plaintext: string): string;
  open(kind: SealKind, fields: readonly string[], sealed: string): string;
  /** True when the blob is under a key other than the current one. */
  isStale(sealed: string): boolean;
  /** Opens with whichever listed key sealed it, and seals again under the current key. */
  reseal(kind: SealKind, fields: readonly string[], sealed: string): string;
  /** The ids of the keys in the ring (never the keys). */
  readonly keyIds: readonly string[];
  /** The id new seals use. */
  readonly currentKeyId: string;
}

/** Length-prefixed, so no choice of field values can make two different contexts produce the same bytes. */
function aad(kind: SealKind, fields: readonly string[], keyId: string): Buffer {
  const parts = [AAD_PREFIX, kind, ...fields, keyId].map((p) => Buffer.from(p, "utf8"));
  return Buffer.concat(parts.flatMap((p) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(p.length);
    return [len, p];
  }));
}

function recordKey(ikm: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, `${AAD_PREFIX}/record-key`, 32));
}

/** Validates the ring and fails closed: a missing, short or unlisted key is an error, never a fallback. */
export function createSealer(input: KeyRingInput): Sealer {
  if (!input || typeof input.current !== "string" || typeof input.keys !== "object" || input.keys === null) {
    throw new ConnectorError("key_ring_invalid", "The key ring needs { current, keys }.");
  }
  const keys = new Map<string, Buffer>();
  for (const [id, b64] of Object.entries(input.keys)) {
    if (!KEY_ID.test(id)) throw new ConnectorError("key_ring_invalid", "A key id is 1-32 letters, digits, - or _.");
    const raw = Buffer.from(String(b64), "base64");
    if (raw.length !== 32) throw new ConnectorError("key_ring_invalid", `Key "${id}" must be 32 bytes, base64 encoded.`);
    keys.set(id, raw);
  }
  if (!keys.has(input.current)) throw new ConnectorError("key_ring_invalid", "The current key id is not in the ring.");
  const currentId = input.current;

  const open = (kind: SealKind, fields: readonly string[], sealed: string): string => {
    const parts = typeof sealed === "string" ? sealed.split(".") : [];
    if (parts.length !== 6 || parts[0] !== VERSION) throw new ConnectorError("unreadable", "Unreadable sealed value.");
    const [, keyId, salt, iv, tag, body] = parts as [string, string, string, string, string, string];
    const ikm = keys.get(keyId);
    if (!ikm) throw new ConnectorError("unreadable", "Unreadable sealed value.");
    const saltBytes = Buffer.from(salt, "base64url");
    const ivBytes = Buffer.from(iv, "base64url");
    const tagBytes = Buffer.from(tag, "base64url");
    // Exact lengths only: a shortened tag would be accepted by GCM and weaken the check.
    if (saltBytes.length !== SALT_BYTES || ivBytes.length !== IV_BYTES || tagBytes.length !== TAG_BYTES) throw new ConnectorError("unreadable", "Unreadable sealed value.");
    try {
      const decipher = createDecipheriv("aes-256-gcm", recordKey(ikm, saltBytes), ivBytes, { authTagLength: TAG_BYTES });
      decipher.setAAD(aad(kind, fields, keyId));
      decipher.setAuthTag(tagBytes);
      return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    } catch {
      throw new ConnectorError("unreadable", "Unreadable sealed value.");
    }
  };

  const seal = (kind: SealKind, fields: readonly string[], plaintext: string): string => {
    const ikm = keys.get(currentId)!;
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", recordKey(ikm, salt), iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad(kind, fields, currentId));
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return [VERSION, currentId, salt.toString("base64url"), iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
  };

  return {
    seal,
    open,
    isStale: (sealed) => sealed.split(".")[1] !== currentId,
    reseal: (kind, fields, sealed) => seal(kind, fields, open(kind, fields, sealed)),
    keyIds: [...keys.keys()],
    currentKeyId: currentId,
  };
}
