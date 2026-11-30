import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { normalizeThingsId, normalizeThingsPayloadReferences } from "../src/things/identifiers";

describe("Things legacy identity migration", () => {
  it("matches independent SHA-1 and Bitcoin Base58 vectors", () => {
    expect(normalizeThingsId("00000000-0000-0000-0000-000000000000")).toBe("PUabMVngvDQQPQd1bpZi46");
    expect(normalizeThingsId("12345678-1234-1234-1234-123456789ABC")).toBe("ATU7t2mrjbn5dZmECB3jbS");
    const id = "FEDCBA98-7654-3210-FEDC-BA9876543210";
    const digest = createHash("sha1").update(id).digest().subarray(0, 16);
    let integer = BigInt(`0x${digest.toString("hex")}`);
    let expected = "";
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    while (integer > 0n) { expected = alphabet[Number(integer % 58n)]! + expected; integer /= 58n; }
    for (const byte of digest) { if (byte !== 0) break; expected = `1${expected}`; }
    expect(normalizeThingsId(id)).toBe(expected);
  });

  it("retains the Base58 prefix for a leading zero digest byte", () => {
    expect(normalizeThingsId("00000000-0000-0000-0000-0000000000F4")).toBe("16eGos9sHQMWU1hUX2YLAL");
  });

  it("preserves modern and unverified identifier formats", () => {
    for (const id of ["5oxb1o1JA1KHcukqeZ8QRf", "task-1", "00000000-0000-0000-0000-000000000000-unknown", "12345678-1234-1234-1234-123456789abc"]) {
      expect(normalizeThingsId(id)).toBe(id);
    }
  });

  it("derives recurring-instance identities from migrated template bytes", () => {
    expect(normalizeThingsId("00000000-0000-0000-0000-000000000000-20261002")).toBe("KofCHKaPVYs32GcbTKem7Y");
    expect(normalizeThingsId("12345678-1234-1234-1234-123456789ABC-20261002")).toBe("YM3FtugbZcT1DB8HwioXRp");
  });

  it("normalizes relations and tombstones without touching note text or extension fields", () => {
    const legacy = "12345678-1234-1234-1234-123456789ABC";
    const canonical = "ATU7t2mrjbn5dZmECB3jbS";
    const payload = { ar: [legacy], pr: [legacy], agr: [legacy], tg: [legacy], ts: [legacy], rt: [legacy], pn: [legacy], dl: [legacy], dloid: legacy, rp: legacy, tt: legacy, nt: { t: 1, v: legacy }, unknown: [legacy], ss: 3 };
    expect(normalizeThingsPayloadReferences(payload)).toEqual({ ...payload, ar: [canonical], pr: [canonical], agr: [canonical], tg: [canonical], ts: [canonical], rt: [canonical], pn: [canonical], dl: [canonical], dloid: canonical, rp: canonical });
    expect(payload.ar).toEqual([legacy]);
  });
});
