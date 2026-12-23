import crypto from "crypto";

/**
 * Encrypts Ring tokens before they're stored (AES-256-GCM).
 *
 * Format: v1.<iv>.<tag>.<ciphertext>, each part Base64URL. The context (the
 * item's key plus the field name) is authenticated too, so an encrypted token
 * copied to another customer's record won't decrypt.
 *
 * TOKEN_ENCRYPTION_KEY is 32 random bytes in Base64, created once per stage by
 * `npm run secrets`. Losing or changing it means every customer has to link again.
 */

const VERSION = "v1";

function encryptionKey() {
  const key = Buffer.from(process.env.TOKEN_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be 32 bytes in Base64. Run `npm run secrets`.");
  }
  return key;
}

export function encryptToken(token, context) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(Buffer.from(context, "utf-8"));
  const data = Buffer.concat([cipher.update(token, "utf-8"), cipher.final()]);
  return [VERSION, ...[iv, cipher.getAuthTag(), data].map((b) => b.toString("base64url"))].join(".");
}

export function decryptToken(stored, context) {
  const [version, iv, tag, data, extra] = String(stored).split(".");
  if (version !== VERSION || !iv || !tag || !data || extra !== undefined) {
    throw new Error("Stored token isn't encrypted in a known format");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "base64url"), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(context, "utf-8"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf-8");
}
