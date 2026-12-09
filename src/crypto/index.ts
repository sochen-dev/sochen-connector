import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { ConnectorError } from "../types.js";

/** What a sealed blob holds. A blob of one kind never opens as another. */
export type SealKind = "grant" | "pending" | "client" | "revocation" | "approval" | "personal_client";

/** `{ current: "k2", keys: { k1: "<base64 of 32 bytes>", k2: "..." } }`. New seals use `current`; every listed key still opens. */
export interface KeyRingInput {
  readonly current: string;
  readonly keys: Readonly<Record<string, string>>;
}

/** v1 (read only): AES-256-GCM, 16-byte salt. v2 (written): the same, with a 32-byte salt and a key commitment. */
const AAD_V1 = "sochen-connector/v1";
const AAD_V2 = "sochen-connector/v2";
const SALT_V1 = 16;
const SALT_V2 = 32;
const COMMIT_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

export interface Sealer {
  /** Seals `plaintext` to its context: the same `fields` must be given to open it. */
  seal(kind: SealKind, fields: readonly string[], plaintext: string): string;
  open(kind: SealKind, fields: readonly string[], sealed: string): string;
  /** True when the blob is under a key other than the current one, or is not in the current format (v2). */
  isStale(sealed: string): boolean;
  /** Opens with whichever listed key sealed it, and seals again under the current key. */
  reseal(kind: SealKind, fields: readonly string[], sealed: string): string;
  /** The ids of the keys in the ring (never the keys). */
  readonly keyIds: readonly string[];
  /** The id new seals use. */
  readonly currentKeyId: string;
}

/** Length-prefixed, so no choice of field values can make two different contexts produce the same bytes. */
function aad(prefix: string, kind: SealKind, fields: readonly string[], keyId: string): Buffer {
  const parts = [prefix, kind, ...fields, keyId].map((p) => Buffer.from(p, "utf8"));
  return Buffer.concat(parts.flatMap((p) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(p.length);
    return [len, p];
  }));
}

function recordKeyV1(ikm: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, `${AAD_V1}/record-key`, 32));
}

/** 64 bytes: the first 32 are the AES key, the last 32 are a commitment to it that the blob carries. */
function recordKeyV2(ikm: Buffer, salt: Buffer): { key: Buffer; commit: Buffer } {
  const okm = Buffer.from(hkdfSync("sha256", ikm, salt, `${AAD_V2}/record-key`, 64));
  return { key: okm.subarray(0, 32), commit: okm.subarray(32) };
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

  const unreadable = () => new ConnectorError("unreadable", "Unreadable sealed value.");

  const decrypt = (key: Buffer, iv: Buffer, tag: Buffer, body: string, additional: Buffer): string => {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(additional);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
    } catch {
      throw unreadable();
    }
  };

  const open = (kind: SealKind, fields: readonly string[], sealed: string): string => {
    const parts = typeof sealed === "string" ? sealed.split(".") : [];
    const version = parts[0];
    if (version === "v2" && parts.length === 7) {
      const [, keyId, salt, iv, commit, tag, body] = parts as [string, string, string, string, string, string, string];
      const ikm = keys.get(keyId);
      if (!ikm) throw unreadable();
      const saltBytes = Buffer.from(salt, "base64url");
      const ivBytes = Buffer.from(iv, "base64url");
      const commitBytes = Buffer.from(commit, "base64url");
      const tagBytes = Buffer.from(tag, "base64url");
      // Exact lengths only: a shortened tag would be accepted by GCM and weaken the check.
      if (saltBytes.length !== SALT_V2 || ivBytes.length !== IV_BYTES || commitBytes.length !== COMMIT_BYTES || tagBytes.length !== TAG_BYTES) throw unreadable();
      const derived = recordKeyV2(ikm, saltBytes);
      // The commitment is checked before anything is decrypted: a blob can't open under a key it wasn't sealed with.
      if (!timingSafeEqual(derived.commit, commitBytes)) throw unreadable();
      return decrypt(derived.key, ivBytes, tagBytes, body, aad(AAD_V2, kind, fields, keyId));
    }
    if (version === "v1" && parts.length === 6) {
      const [, keyId, salt, iv, tag, body] = parts as [string, string, string, string, string, string];
      const ikm = keys.get(keyId);
      if (!ikm) throw unreadable();
      const saltBytes = Buffer.from(salt, "base64url");
      const ivBytes = Buffer.from(iv, "base64url");
      const tagBytes = Buffer.from(tag, "base64url");
      if (saltBytes.length !== SALT_V1 || ivBytes.length !== IV_BYTES || tagBytes.length !== TAG_BYTES) throw unreadable();
      return decrypt(recordKeyV1(ikm, saltBytes), ivBytes, tagBytes, body, aad(AAD_V1, kind, fields, keyId));
    }
    throw unreadable();
  };

  const seal = (kind: SealKind, fields: readonly string[], plaintext: string): string => {
    const ikm = keys.get(currentId)!;
    const salt = randomBytes(SALT_V2);
    const iv = randomBytes(IV_BYTES);
    const { key, commit } = recordKeyV2(ikm, salt);
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad(AAD_V2, kind, fields, currentId));
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return ["v2", currentId, salt.toString("base64url"), iv.toString("base64url"), commit.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
  };

  return {
    seal,
    open,
    // Anything not written in the current format (v2) under the current key is stale, so reseal() migrates it.
    isStale: (sealed) => {
      const parts = sealed.split(".");
      return parts[0] !== "v2" || parts[1] !== currentId;
    },
    reseal: (kind, fields, sealed) => seal(kind, fields, open(kind, fields, sealed)),
    keyIds: [...keys.keys()],
    currentKeyId: currentId,
  };
}
