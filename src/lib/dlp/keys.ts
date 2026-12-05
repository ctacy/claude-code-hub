/**
 * Key material for DLP. A single master key (DLP_MASTER_KEY, 32 bytes, base64)
 * is expanded with HKDF into independent keys so that placeholder derivation and
 * the (P2) session vault never share key material.
 */
import { hkdfSync } from "node:crypto";

export interface DlpKeys {
  /** Keys placeholder HMACs. Rotating it changes every placeholder (one-time cache miss). */
  hmacKey: Uint8Array;
  /** Encrypts the session vault (P2). */
  vaultKey: Uint8Array;
}

const MASTER_KEY_BYTES = 32;
// Fixed forever once deployed: changing it changes every placeholder and vault key.
const HKDF_SALT = "outbound-dlp-v1";

function derive(master: Uint8Array, info: string): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", master, HKDF_SALT, info, 32));
}

/** Throws when the master key is not exactly 32 bytes of base64. */
export function deriveDlpKeys(masterKeyBase64: string): DlpKeys {
  const master = Buffer.from(masterKeyBase64.trim(), "base64");
  if (master.length !== MASTER_KEY_BYTES) {
    throw new Error(
      `DLP master key must decode to ${MASTER_KEY_BYTES} bytes, got ${master.length}`
    );
  }
  return {
    hmacKey: derive(master, "placeholder-hmac"),
    vaultKey: derive(master, "session-vault"),
  };
}
