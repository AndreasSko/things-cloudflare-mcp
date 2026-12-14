import { describe, expect, it } from "vitest";
import { crc32Utf8, decodeThingsNote } from "../src/things/notes";

describe("Things notes projection", () => {
  it("accepts legacy strings, explicit clearing, and checked full notes", () => {
    expect(decodeThingsNote("old note")).toMatchObject({ ok: true, text: "old note", source: "legacy" });
    expect(decodeThingsNote(null, "old note")).toMatchObject({ ok: true, text: "", source: "empty" });
    expect(decodeThingsNote({ _t: "tx", t: 1, v: "hello", ch: 907060870 })).toEqual({
      ok: true, text: "hello", source: "full", validatedChecksums: 1,
    });
    expect(decodeThingsNote({ _t: "tx", t: 1, v: "", ch: 0 })).toMatchObject({ ok: true, text: "" });
  });

  it("projects replacements without losing untouched note text", () => {
    const before = "Keep needle suffix";
    const after = "Keep changed suffix";
    expect(decodeThingsNote({
      _t: "tx", t: 2,
      ps: [{ p: 5, l: 6, r: "changed", ch: crc32Utf8(after) }],
    }, before)).toEqual({ ok: true, text: after, source: "delta", validatedChecksums: 1 });
  });

  it("applies edits included with a full snapshot instead of dropping its suffix", () => {
    const base = "https://example.test/document";
    const suffix = "\nRead the final chapter";
    const result = base + suffix;
    expect(decodeThingsNote({
      _t: "tx", t: 1, v: base, ch: crc32Utf8(base),
      ps: [{ p: base.length, l: 0, r: suffix, ch: crc32Utf8(result) }],
    }, "An unrelated previous note")).toEqual({
      ok: true, text: result, source: "full", validatedChecksums: 2,
    });
  });

  it("applies sequential UTF-8 patches to the full base and permits an empty patch array", () => {
    expect(decodeThingsNote({
      _t: "tx", t: 1, v: "äb", ch: crc32Utf8("äb"),
      ps: [
        { p: 2, l: 0, r: "🙂", ch: crc32Utf8("ä🙂b") },
        { p: 6, l: 1, r: "c", ch: crc32Utf8("ä🙂c") },
      ],
    })).toEqual({ ok: true, text: "ä🙂c", source: "full", validatedChecksums: 3 });
    expect(decodeThingsNote({ _t: "tx", t: 1, v: "\ufeffnote", ps: [] })).toEqual({
      ok: true, text: "\ufeffnote", source: "full", validatedChecksums: 0,
    });
  });

  it("checks the full base separately from its included patch results", () => {
    expect(decodeThingsNote({
      _t: "tx", t: 1, v: "ab", ch: crc32Utf8("abc"),
      ps: [{ p: 2, l: 0, r: "c", ch: crc32Utf8("abc") }],
    })).toMatchObject({ ok: false, code: "checksum_mismatch" });
    const invalidSecondPatch = decodeThingsNote({
      _t: "tx", t: 1, v: "ab", ch: crc32Utf8("ab"),
      ps: [
        { p: 2, l: 0, r: "c", ch: crc32Utf8("abc") },
        { p: 3, l: 0, r: "d", ch: 0 },
      ],
    });
    expect(invalidSecondPatch).toMatchObject({ ok: false, code: "checksum_mismatch", patchIndex: 1 });
    expect(invalidSecondPatch).not.toHaveProperty("text");
  });

  it("rejects malformed or unsafe patches attached to a full snapshot", () => {
    for (const ps of [null, undefined, {}, "patches"]) {
      expect(decodeThingsNote({ _t: "tx", t: 1, v: "ä", ps })).toMatchObject({
        ok: false, code: "invalid_note",
      });
    }
    for (const [patch, code] of [
      [{ p: 1, l: 0, r: "", ch: 0 }, "invalid_patch_boundary"],
      [{ p: 3, l: 0, r: "", ch: 0 }, "invalid_patch_range"],
      [{ p: 0, l: 0, r: "\ud83d", ch: 0 }, "invalid_unicode"],
      [{ p: 0, l: 0, r: "x" }, "invalid_patch"],
    ] as const) {
      expect(decodeThingsNote({ _t: "tx", t: 1, v: "ä", ps: [patch] })).toMatchObject({
        ok: false, code, patchIndex: 0,
      });
    }
  });

  it("decodes legacy note XML without rewriting literal structured text", () => {
    const wire = '<note xml:space="preserve">Use &lt;this&gt; &amp; &#x1f642;</note>';
    expect(decodeThingsNote(wire)).toMatchObject({ ok: true, text: "Use <this> & 🙂", source: "legacy" });
    expect(decodeThingsNote('<note xml:space="preserve"></note>')).toMatchObject({ ok: true, text: "" });
    expect(decodeThingsNote('<note xml:space="preserve">a\r\nb&#13;c</note>')).toMatchObject({
      ok: true, text: "a\nb\rc",
    });
    expect(decodeThingsNote({ _t: "tx", t: 1, v: wire, ch: crc32Utf8(wire) })).toMatchObject({
      ok: true, text: wire, source: "full",
    });
  });

  it("rejects unsupported legacy markup and malformed XML entities", () => {
    expect(decodeThingsNote('<note other="value">text</note>')).toMatchObject({
      ok: false, code: "unsupported_note",
    });
    expect(decodeThingsNote('<note xml:space="preserve"><b>text</b></note>')).toMatchObject({
      ok: false, code: "unsupported_note",
    });
    for (const body of ["&unknown;", "&amp", "&#0;", "&#x110000;", "&#xD800;"]) {
      expect(decodeThingsNote(`<note xml:space="preserve">${body}</note>`)).toMatchObject({
        ok: false, code: "invalid_note",
      });
    }
  });

  it("uses UTF-8 byte offsets across umlauts, emoji, and combining marks", () => {
    const before = "ä🙂e\u0301 end";
    const after = "ä🚀e\u0301 end";
    expect(decodeThingsNote({
      _t: "tx", t: 2,
      ps: [{ p: 2, l: 4, r: "🚀", ch: crc32Utf8(after) }],
    }, before)).toMatchObject({ ok: true, text: after });
  });

  it("checks the whole text after every sequential patch", () => {
    expect(decodeThingsNote({
      _t: "tx", t: 2,
      ps: [
        { p: 1, l: 0, r: "🙂", ch: crc32Utf8("a🙂b") },
        { p: 5, l: 1, r: "c", ch: crc32Utf8("a🙂c") },
      ],
    }, "ab")).toEqual({ ok: true, text: "a🙂c", source: "delta", validatedChecksums: 2 });
  });

  it("preserves a leading BOM and permits an empty delta with a known base", () => {
    expect(decodeThingsNote({ _t: "tx", t: 2, ps: [] }, "\ufeffnote")).toMatchObject({
      ok: true, text: "\ufeffnote", validatedChecksums: 0,
    });
  });

  it("rejects a delta without its base instead of applying it to an empty note", () => {
    expect(decodeThingsNote({ _t: "tx", t: 2, ps: [null] })).toMatchObject({
      ok: false, code: "invalid_patch", patchIndex: 0,
    });
    expect(decodeThingsNote({ _t: "tx", t: 2, ps: [] })).toMatchObject({
      ok: false, code: "missing_note_base",
    });
  });

  it("rejects unsupported wire types and malformed checksums explicitly", () => {
    for (const wire of [undefined, 1, [], {}, { _t: "tx", t: 3, v: "hidden" }, { _t: "other", t: 1, v: "hidden" }]) {
      expect(decodeThingsNote(wire)).toMatchObject({ ok: false, code: "unsupported_note" });
    }
    expect(decodeThingsNote({ _t: "tx", t: 1, v: "hello", ch: 0 })).toMatchObject({
      ok: false, code: "checksum_mismatch",
    });
    expect(decodeThingsNote({ _t: "tx", t: 1, v: "hello", ch: "907060870" })).toMatchObject({
      ok: false, code: "invalid_note",
    });
  });

  it("does not clamp out-of-range byte positions or lengths", () => {
    for (const [p, l] of [[-1, 0], [0.5, 0], [0, -1], [0, 0.5]]) {
      expect(decodeThingsNote({ _t: "tx", t: 2, ps: [{ p, l, r: "", ch: 0 }] }, "ab"))
        .toMatchObject({ ok: false, code: "invalid_patch", patchIndex: 0 });
    }
    for (const [p, l] of [[3, 0], [1, 2]]) {
      expect(decodeThingsNote({ _t: "tx", t: 2, ps: [{ p, l, r: "", ch: 0 }] }, "ab"))
        .toMatchObject({ ok: false, code: "invalid_patch_range", patchIndex: 0 });
    }
  });

  it("rejects replacements that split a UTF-8 character", () => {
    for (const [p, l] of [[1, 0], [0, 1]]) {
      expect(decodeThingsNote({ _t: "tx", t: 2, ps: [{ p, l, r: "", ch: 0 }] }, "ä"))
        .toMatchObject({ ok: false, code: "invalid_patch_boundary", patchIndex: 0 });
    }
  });

  it("rejects an invalid second patch without returning partly applied text", () => {
    const result = decodeThingsNote({
      _t: "tx", t: 2,
      ps: [
        { p: 0, l: 1, r: "X", ch: crc32Utf8("Xbc") },
        { p: 1, l: 1, r: "Y", ch: 0 },
      ],
    }, "abc");
    expect(result).toMatchObject({ ok: false, code: "checksum_mismatch", patchIndex: 1 });
    expect(result).not.toHaveProperty("text");
  });

  it("rejects unpaired surrogates in full text and replacements", () => {
    expect(decodeThingsNote("\ud83d")).toMatchObject({ ok: false, code: "invalid_unicode" });
    expect(decodeThingsNote({ _t: "tx", t: 2, ps: [{ p: 0, l: 0, r: "\ud83d", ch: 0 }] }, ""))
      .toMatchObject({ ok: false, code: "invalid_unicode", patchIndex: 0 });
  });
});
