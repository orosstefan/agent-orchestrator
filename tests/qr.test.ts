import { describe, expect, it } from "vitest";
import { formatBits, qrModules, qrText, remainder } from "../src/qr.ts";

describe("the QR encoder", () => {
  it("computes the error correction codewords of the standard's example", () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(remainder(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it("computes the format bits of level L", () => {
    expect(formatBits(0)).toBe(0b111011111000100);
    expect(formatBits(7)).toBe(0b110100101110110);
  });

  it("draws a square code with the three finder patterns, larger for longer text", () => {
    const small = qrModules("http://100.64.0.1:3019");
    expect(small).toHaveLength(25);
    for (const [x, y] of [
      [0, 0],
      [18, 0],
      [0, 18],
    ] as const) {
      expect(small[y]![x]).toBe(true);
      expect(small[y + 3]![x + 3]).toBe(true);
      expect(small[y + 1]![x + 1]).toBe(false);
    }
    expect(qrModules("x".repeat(200)).length).toBeGreaterThan(small.length);
    expect(() => qrModules("x".repeat(300))).toThrow("too long");
  });

  it("prints two module rows per line", () => {
    const lines = qrText("hello");
    expect(lines).toHaveLength(Math.ceil((21 + 4) / 2));
    expect(lines[0]).toContain("▀");
  });
});
