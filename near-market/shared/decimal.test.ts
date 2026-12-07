import { describe, expect, it } from "vitest";
import { addDecimal, checkAmount, compareDecimal, displayDecimal, multiplyDecimal, subtractDecimal, sumDecimal } from "./decimal";

describe("checkAmount", () => {
  it("accepts plain positive decimals up to six fractional digits and normalizes them", () => {
    expect(["50", "0.5", "29.50", "1.123456", "100.000000"].map((text) => checkAmount(text)))
      .toEqual(["50", "0.5", "29.5", "1.123456", "100"].map((value) => ({ ok: true, value })));
  });
  it("refuses seven or more fractional digits, exponents and negatives without rounding", () => {
    expect(checkAmount("1.1234567")).toEqual({ ok: false, error: "precision" });
    expect(checkAmount("0.0000001")).toEqual({ ok: false, error: "precision" });
    expect(checkAmount("1e3")).toEqual({ ok: false, error: "exponent" });
    expect(checkAmount("5E-1")).toEqual({ ok: false, error: "exponent" });
    expect(checkAmount("-1")).toEqual({ ok: false, error: "negative" });
    expect(checkAmount("-0.5")).toEqual({ ok: false, error: "negative" });
  });
  it("refuses other shapes, and zero unless allowed", () => {
    for (const text of ["01", "1.", ".5", "1,000", "+1", "NaN", "Infinity", "0x10", "1 000"]) expect(checkAmount(text)).toEqual({ ok: false, error: "format" });
    expect(checkAmount("")).toEqual({ ok: false, error: "empty" });
    expect(checkAmount("0")).toEqual({ ok: false, error: "zero" });
    expect(checkAmount("0.000", { allowZero: true })).toEqual({ ok: true, value: "0" });
  });
});

describe("arithmetic", () => {
  it("computes the #65 example exactly: A×0.95 − C over 15, 18 and 25", () => {
    const fee = multiplyDecimal("50", "0.95");
    expect(fee).toBe("47.5");
    expect(["25", "18", "15"].map((cost) => subtractDecimal(fee, cost))).toEqual(["22.5", "29.5", "32.5"]);
    expect(subtractDecimal(multiplyDecimal("3", "0.95"), "4")).toBe("-1.15");
  });
  it("keeps digits past six in a computed value and never uses floating point", () => {
    expect(multiplyDecimal("0.123456", "0.95")).toBe("0.1172832");
    expect(addDecimal("0.1", "0.2")).toBe("0.3");
    expect(sumDecimal(["1", "2", "0.000001"])).toBe("3.000001");
    expect(sumDecimal([])).toBe("0");
  });
  it("compares by value whatever the written scale", () => {
    expect([compareDecimal("1.50", "1.5"), compareDecimal("-1.15", "0"), compareDecimal("22.5", "22.49999999")]).toEqual([0, -1, 1]);
  });
  it("rounds only for display, half away from zero", () => {
    expect([displayDecimal("29.5"), displayDecimal("0.1172832"), displayDecimal("-1.155"), displayDecimal("2.345"), displayDecimal("7", 0)])
      .toEqual(["29.50", "0.12", "-1.16", "2.35", "7"]);
    expect(displayDecimal("-0.001")).toBe("0.00");
  });
});
