import { createHash } from 'node:crypto';

// Canonical JSON document digest used by the review chain and sealed packets.
export function documentHash(value) {
  return createHash('sha256').update(Buffer.from(JSON.stringify(value), 'utf8')).digest('hex');
}
