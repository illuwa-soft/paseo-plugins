/**
 * Exact decimal money for USDC amounts (#69). Values travel as decimal strings and are computed on
 * scaled bigints, never on binary floating point. An operator-entered amount is accepted only as a
 * plain decimal with at most six fractional digits; anything else is refused, never rounded or cut.
 * Computed values (a product with the fee multiplier, a negative net) keep every digit they have,
 * and rounding happens only in `displayDecimal`.
 *
 * Plain functions with no Node or React import, so the client, the server and later tickets
 * (approval, submission) share one implementation.
 */

/** The fractional digits an entered amount may carry. */
export const MAX_INPUT_SCALE = 6;

export type AmountError = "empty" | "exponent" | "negative" | "precision" | "format" | "zero";

export type AmountCheck = { ok: true; value: string } | { ok: false; error: AmountError };

const INPUT = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
const VALUE = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;

/**
 * Checks an entered amount. Accepted: digits with an optional point and one to six fractional
 * digits, no sign, no exponent, no leading zero. Zero is accepted only with `allowZero`. The
 * result is the normalized string (no trailing fractional zeros).
 */
export function checkAmount(text: string, options: { allowZero?: boolean } = {}): AmountCheck {
  const value = text.trim();
  if (value === "") return { ok: false, error: "empty" };
  if (/[eE]/.test(value)) return { ok: false, error: "exponent" };
  if (value.startsWith("-")) return { ok: false, error: "negative" };
  const match = INPUT.exec(value);
  if (!match) return { ok: false, error: "format" };
  if ((match[2] ?? "").length > MAX_INPUT_SCALE) return { ok: false, error: "precision" };
  const normalized = format(parse(value));
  if (normalized === "0" && !options.allowZero) return { ok: false, error: "zero" };
  return { ok: true, value: normalized };
}

const errorText: Record<AmountError, string> = {
  empty: "값이 비어 있습니다",
  exponent: "지수 표기는 쓸 수 없습니다",
  negative: "음수는 쓸 수 없습니다",
  precision: `소수는 ${MAX_INPUT_SCALE}자리까지입니다(반올림하지 않음)`,
  format: "숫자 형식이 아닙니다",
  zero: "0보다 커야 합니다",
};
export function amountErrorText(error: AmountError): string { return errorText[error]; }

interface Scaled { units: bigint; scale: number }

/** Reads a computed decimal string; throws on anything that is not one, which is a programming error. */
function parse(text: string): Scaled {
  const match = VALUE.exec(text);
  if (!match) throw new Error(`not a decimal: ${text}`);
  const fraction = match[3] ?? "";
  const units = BigInt(`${match[2]}${fraction}`);
  return { units: match[1] ? -units : units, scale: fraction.length };
}

function format({ units, scale }: Scaled): string {
  const negative = units < 0n;
  let digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  let whole = digits.slice(0, digits.length - scale);
  let fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  if (whole === "") whole = "0";
  digits = fraction === "" ? whole : `${whole}.${fraction}`;
  return negative && digits !== "0" ? `-${digits}` : digits;
}

function align(a: Scaled, b: Scaled): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [a.units * 10n ** BigInt(scale - a.scale), b.units * 10n ** BigInt(scale - b.scale), scale];
}

export function isDecimal(text: string): boolean { return VALUE.test(text); }

export function addDecimal(a: string, b: string): string {
  const [x, y, scale] = align(parse(a), parse(b));
  return format({ units: x + y, scale });
}

export function subtractDecimal(a: string, b: string): string {
  const [x, y, scale] = align(parse(a), parse(b));
  return format({ units: x - y, scale });
}

export function multiplyDecimal(a: string, b: string): string {
  const x = parse(a);
  const y = parse(b);
  return format({ units: x.units * y.units, scale: x.scale + y.scale });
}

export function sumDecimal(values: readonly string[]): string {
  return values.reduce(addDecimal, "0");
}

/** -1, 0 or 1 by numeric value, whatever the number of written fractional digits. */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const [x, y] = align(parse(a), parse(b));
  return x < y ? -1 : x > y ? 1 : 0;
}

export function signOf(value: string): -1 | 0 | 1 { return compareDecimal(value, "0"); }

/** Rounds half away from zero to `digits` fractional digits, for display only. */
export function displayDecimal(value: string, digits = 2): string {
  const { units, scale } = parse(value);
  if (scale <= digits) return fixed({ units: units * 10n ** BigInt(digits - scale), scale: digits });
  const divisor = 10n ** BigInt(scale - digits);
  const magnitude = units < 0n ? -units : units;
  let rounded = magnitude / divisor;
  if ((magnitude % divisor) * 2n >= divisor) rounded += 1n;
  return fixed({ units: units < 0n ? -rounded : rounded, scale: digits });
}

/** Like `format`, but keeps exactly `scale` fractional digits. */
function fixed({ units, scale }: Scaled): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const text = scale === 0 ? whole : `${whole}.${digits.slice(digits.length - scale)}`;
  return negative && /[1-9]/.test(text) ? `-${text}` : text;
}
