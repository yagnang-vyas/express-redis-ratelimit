import { createHash } from "node:crypto";

/**
 * Hex characters of the SHA-256 digest kept in the Redis key (128 bits). Raw client identifiers
 * such as IP addresses or user IDs never appear in Redis key names.
 */
const HASH_LENGTH = 32;

export function hashKey(raw: string): string {
  return createHash("sha256").update(raw).digest("hex").slice(0, HASH_LENGTH);
}
