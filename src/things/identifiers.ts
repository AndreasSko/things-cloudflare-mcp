const LEGACY_UUID = /^[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}$/;
const LEGACY_RECURRING_INSTANCE = /^([0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12})(-[0-9]{8})$/;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const REFERENCE_ARRAY_FIELDS = ["ar", "pr", "agr", "tg", "ts", "rt", "pn", "dl"] as const;

/**
 * Things migrated legacy UUID identities to the first 128 bits of SHA-1,
 * encoded with Bitcoin Base58. Later history can refer to that canonical ID
 * when deleting an object created under its legacy ID.
 *
 * Only the observed legacy UUID format is converted. Modern IDs and unknown
 * formats retain their identity. Legacy recurring names hash the migrated
 * template's 16 raw identity bytes followed by the original date suffix.
 */
export function normalizeThingsId(id: string): string {
  if (LEGACY_UUID.test(id)) return encodeBase58(sha1Bytes(asciiBytes(id)).subarray(0, 16));
  const recurring = LEGACY_RECURRING_INSTANCE.exec(id);
  if (recurring === null) return id;
  const templateBytes = sha1Bytes(asciiBytes(recurring[1]!)).subarray(0, 16);
  const suffixBytes = asciiBytes(recurring[2]!);
  const input = new Uint8Array(templateBytes.length + suffixBytes.length);
  input.set(templateBytes);
  input.set(suffixBytes, templateBytes.length);
  return encodeBase58(sha1Bytes(input).subarray(0, 16));
}

/** Normalize object references without rewriting titles, notes, or unknown data. */
export function normalizeThingsPayloadReferences(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = { ...payload };
  for (const field of REFERENCE_ARRAY_FIELDS) {
    const value = payload[field];
    if (Array.isArray(value)) {
      normalized[field] = value.map((item) => typeof item === "string" ? normalizeThingsId(item) : item);
    }
  }
  if (typeof payload.dloid === "string") normalized.dloid = normalizeThingsId(payload.dloid);
  if (typeof payload.rp === "string") normalized.rp = normalizeThingsId(payload.rp);
  return normalized;
}

// This is identity compatibility, not a cryptographic security primitive. A
// synchronous implementation keeps the history parser and SQLite fold atomic.
function asciiBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

function sha1Bytes(input: Uint8Array): Uint8Array {
  const byteLength = input.length;
  const blockLength = Math.ceil((byteLength + 9) / 64) * 64;
  const bytes = new Uint8Array(blockLength);
  bytes.set(input);
  bytes[byteLength] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(blockLength - 4, byteLength * 8);
  const state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const words = new Uint32Array(80);
  const rotate = (value: number, bits: number): number => (value << bits) | (value >>> (32 - bits));
  for (let offset = 0; offset < blockLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 80; i += 1) words[i] = rotate(words[i - 3]! ^ words[i - 8]! ^ words[i - 14]! ^ words[i - 16]!, 1);
    let [a, b, c, d, e] = Array.from(state) as [number, number, number, number, number];
    for (let i = 0; i < 80; i += 1) {
      const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const next = (rotate(a, 5) + f + e + k + words[i]!) >>> 0;
      e = d; d = c; c = rotate(b, 30); b = a; a = next;
    }
    const result = [a, b, c, d, e];
    for (let i = 0; i < state.length; i += 1) state[i] = (state[i]! + result[i]!) >>> 0;
  }
  const digest = new Uint8Array(20);
  const output = new DataView(digest.buffer);
  for (let i = 0; i < state.length; i += 1) output.setUint32(i * 4, state[i]!);
  return digest;
}

export function encodeBase58(bytes: Uint8Array): string {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let encoded = "";
  while (value > 0n) {
    encoded = BASE58[Number(value % 58n)]! + encoded;
    value /= 58n;
  }
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros += 1;
  return "1".repeat(leadingZeros) + encoded;
}
