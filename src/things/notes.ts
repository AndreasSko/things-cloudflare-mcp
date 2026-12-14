/** A projected note is separate from the wire value kept in payload_json. */
export type NoteDecodeResult =
  | {
      ok: true;
      text: string;
      source: "empty" | "legacy" | "full" | "delta";
      validatedChecksums: number;
    }
  | {
      ok: false;
      code:
        | "unsupported_note"
        | "invalid_note"
        | "missing_note_base"
        | "invalid_unicode"
        | "invalid_patch"
        | "invalid_patch_range"
        | "invalid_patch_boundary"
        | "checksum_mismatch";
      message: string;
      patchIndex?: number;
    };

type NoteDecodeFailure = Extract<NoteDecodeResult, { ok: false }>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Decode a full note and its optional patches, or apply a delta to the last
 * successfully projected text.
 *
 * Things positions and lengths are UTF-8 byte offsets, not JavaScript string
 * indexes. Captured history also establishes that each patch's ch is the CRC32
 * of the entire resulting UTF-8 text. Never clamp a bad range or return partly
 * applied text: a rejected delta must leave the mirror and its cursor intact.
 */
export function decodeThingsNote(
  wire: unknown,
  currentText?: string | null,
): NoteDecodeResult {
  if (wire === null) {
    return success("", "empty", 0);
  }
  if (typeof wire === "string") {
    return decodeLegacyNote(wire);
  }
  if (!isObject(wire) || wire._t !== "tx") {
    return failure("unsupported_note", "Unsupported Things note value");
  }

  if (wire.t === 1) {
    if (typeof wire.v !== "string") {
      return failure("invalid_note", "A full note must contain a string value");
    }
    if (!isValidUnicode(wire.v)) {
      return failure("invalid_unicode", "The note contains an unpaired surrogate");
    }
    // Older clients and fixtures can omit a full note's checksum. If one is
    // present, including zero, it must agree with the text.
    if (wire.ch !== undefined) {
      if (!isChecksum(wire.ch)) {
        return failure("invalid_note", "A note checksum must be an unsigned 32-bit integer");
      }
      if (crc32Bytes(encoder.encode(wire.v)) !== wire.ch) {
        return failure("checksum_mismatch", "The full note checksum does not match its text");
      }
    }
    const validatedChecksums = wire.ch === undefined ? 0 : 1;
    // A full value can also carry edits after its base snapshot. The full ch
    // validates v; each patch ch validates the subsequent complete text.
    if (Object.hasOwn(wire, "ps")) {
      if (!Array.isArray(wire.ps)) {
        return failure("invalid_note", "A full note's patches must be an array");
      }
      return applyNotePatches(wire.v, wire.ps, "full", validatedChecksums);
    }
    return success(wire.v, "full", validatedChecksums);
  }

  if (wire.t !== 2) {
    return failure("unsupported_note", "Unsupported Things note type");
  }
  if (!Array.isArray(wire.ps)) {
    return failure("invalid_note", "A note delta must contain a patch array");
  }
  // Check the patch shape first, so a malformed delta fails the same way
  // whether or not its base is known.
  const malformed = wire.ps.findIndex((patch) => !isNotePatch(patch));
  if (malformed !== -1) {
    return failure("invalid_patch", "A note patch requires text, byte offsets, and a checksum", malformed);
  }
  if (typeof currentText !== "string") {
    return failure("missing_note_base", "A note delta requires previously decoded text");
  }
  if (!isValidUnicode(currentText)) {
    return failure("invalid_unicode", "The previous note contains an unpaired surrogate");
  }

  return applyNotePatches(currentText, wire.ps, "delta", 0);
}

function applyNotePatches(
  currentText: string,
  patches: unknown[],
  source: "full" | "delta",
  validatedBaseChecksums: number,
): NoteDecodeResult {
  let bytes = encoder.encode(currentText);
  for (let patchIndex = 0; patchIndex < patches.length; patchIndex += 1) {
    const patch: unknown = patches[patchIndex];
    if (!isNotePatch(patch)) {
      return failure("invalid_patch", "A note patch requires text, byte offsets, and a checksum", patchIndex);
    }
    if (!isValidUnicode(patch.r)) {
      return failure("invalid_unicode", "A replacement contains an unpaired surrogate", patchIndex);
    }
    const end = patch.p + patch.l;
    if (patch.p > bytes.length || patch.l > bytes.length - patch.p) {
      return failure("invalid_patch_range", "A note patch extends beyond the previous text", patchIndex);
    }
    if (!isUtf8Boundary(bytes, patch.p) || !isUtf8Boundary(bytes, end)) {
      return failure("invalid_patch_boundary", "A note patch splits a UTF-8 character", patchIndex);
    }
    const replacement = encoder.encode(patch.r);
    const next = new Uint8Array(bytes.length - patch.l + replacement.length);
    next.set(bytes.subarray(0, patch.p));
    next.set(replacement, patch.p);
    next.set(bytes.subarray(end), patch.p + replacement.length);
    if (crc32Bytes(next) !== patch.ch) {
      return failure("checksum_mismatch", "The patched note checksum does not match its text", patchIndex);
    }
    bytes = next;
  }

  // Every input string and patch boundary was validated before decoding. Keep
  // fatal decoding as a second check against malformed UTF-8; preserve a BOM.
  return success(decoder.decode(bytes), source, validatedBaseChecksums + patches.length);
}

function isNotePatch(patch: unknown): patch is { p: number; l: number; r: string; ch: number } {
  return isObject(patch) && typeof patch.r === "string" && isNonnegativeInteger(patch.p) &&
    isNonnegativeInteger(patch.l) && isChecksum(patch.ch);
}

export function crc32Utf8(text: string): number {
  return crc32Bytes(encoder.encode(text));
}

function decodeLegacyNote(wire: string): NoteDecodeResult {
  if (!isValidUnicode(wire)) {
    return failure("invalid_unicode", "The note contains an unpaired surrogate");
  }
  // Legacy Things history stores notes as a text-only XML document. Structured
  // t:1 values, in contrast, contain literal plaintext and must not be unwrapped.
  const match = /^<note\s+xml:space\s*=\s*(["'])preserve\1\s*>([\s\S]*)<\/note>$/.exec(wire);
  if (match === null) {
    return /^<(?:note(?:\s|\/?>)|\?xml)/.test(wire)
      ? failure("unsupported_note", "Unsupported legacy note XML document")
      : success(wire, "legacy", 0);
  }
  const body = match[2]!;
  if (body.includes("<")) {
    return failure("unsupported_note", "Legacy note XML containing markup is unsupported");
  }
  let invalidEntity = false;
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  const text = body.replace(/\r\n?/g, "\n").replace(/&(?:[^;&]*;)?/g, (token) => {
    const entity = token.slice(1, -1);
    if (Object.hasOwn(entities, entity)) {
      return entities[entity]!;
    }
    const numeric = /^#([0-9]+)$/.exec(entity);
    const hexadecimal = /^#x([0-9a-fA-F]+)$/.exec(entity);
    const codepoint = numeric !== null
      ? Number(numeric[1])
      : hexadecimal !== null ? Number.parseInt(hexadecimal[1]!, 16) : Number.NaN;
    if (
      !Number.isInteger(codepoint) ||
      !(codepoint === 9 || codepoint === 10 || codepoint === 13 ||
        (codepoint >= 0x20 && codepoint <= 0xd7ff) ||
        (codepoint >= 0xe000 && codepoint <= 0xfffd) ||
        (codepoint >= 0x10000 && codepoint <= 0x10ffff))
    ) {
      invalidEntity = true;
      return "";
    }
    return String.fromCodePoint(codepoint);
  });
  return invalidEntity
    ? failure("invalid_note", "Legacy note XML contains an invalid character reference")
    : success(text, "legacy", 0);
}

function success(
  text: string,
  source: Extract<NoteDecodeResult, { ok: true }>["source"],
  validatedChecksums: number,
): NoteDecodeResult {
  return { ok: true, text, source, validatedChecksums };
}

function failure(
  code: NoteDecodeFailure["code"],
  message: string,
  patchIndex?: number,
): NoteDecodeFailure {
  return patchIndex === undefined ? { ok: false, code, message } : { ok: false, code, message, patchIndex };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isChecksum(value: unknown): value is number {
  return isNonnegativeInteger(value) && value <= 0xffffffff;
}

function isUtf8Boundary(bytes: Uint8Array, offset: number): boolean {
  return offset === bytes.length || ((bytes[offset]! & 0xc0) !== 0x80);
}

function isValidUnicode(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function crc32Bytes(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const CRC32_TABLE = Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
});
