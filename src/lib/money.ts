// Exact money arithmetic.
//
// The scale-4 helpers never round. Users enter amounts with at most 2 decimal
// places. Values are bigint integers scaled by 10^4 (the scale of
// NUMERIC(19,4)), so addition and integer multiplication are exact. Purchase
// and order arithmetic stays on this interim until Q7c.
//
// The D3 helpers round half-even for FX and reporting only. A tie keeps the
// retained digit even. Scales are integers from 0 to 8: 2 for display and
// PKR, 8 for rates. Nothing in production calls them until S10b. JavaScript
// floating-point numbers are never used for money.

export type Money = bigint;

export const MONEY_SCALE = 4;
// BigInt() calls instead of literals: the TypeScript target (ES2017) rejects `10n`.
const ZERO = BigInt(0);
const SCALE_FACTOR = BigInt(10_000);
const INPUT_DECIMALS = 2;
const INPUT_FACTOR = BigInt(100);

/** Largest accepted amount, input or total: 999,999,999,999.99 (well inside NUMERIC(19,4)). */
export const MAX_MONEY: Money = BigInt(999_999_999_999) * SCALE_FACTOR + BigInt(99) * INPUT_FACTOR;

const INPUT_PATTERN = /^(\d{1,12})(?:\.(\d{1,2}))?$/;
const DB_PATTERN = /^(-?)(\d+)(?:\.(\d{1,4}))?$/;

/**
 * Parses a user-entered, non-negative amount: digits with an optional
 * fraction of at most 2 digits. No signs, separators, exponents or spaces
 * inside the number. Returns null when invalid.
 */
export function parseMoneyInput(value: string): Money | null {
  const match = INPUT_PATTERN.exec(value.trim());
  if (!match) return null;
  const whole = BigInt(match[1] ?? '0');
  const fraction = (match[2] ?? '').padEnd(INPUT_DECIMALS, '0');
  return whole * SCALE_FACTOR + BigInt(fraction) * INPUT_FACTOR;
}

/** Parses a value read from NUMERIC(19,4) (up to 4 decimals, optional sign). Throws on anything else. */
export function parseDbMoney(value: string): Money {
  const match = DB_PATTERN.exec(value.trim());
  if (!match) throw new Error('Unexpected money value from the database');
  const whole = BigInt(match[2] ?? '0');
  const fraction = (match[3] ?? '').padEnd(MONEY_SCALE, '0');
  const magnitude = whole * SCALE_FACTOR + BigInt(fraction);
  return match[1] === '-' ? -magnitude : magnitude;
}

/** Four-decimal text for NUMERIC(19,4) parameters, e.g. 4000000 (scaled) -> "400.0000". */
export function toDbMoney(value: Money): string {
  const negative = value < ZERO;
  const magnitude = negative ? -value : value;
  const whole = magnitude / SCALE_FACTOR;
  const fraction = (magnitude % SCALE_FACTOR).toString().padStart(MONEY_SCALE, '0');
  return `${negative ? '-' : ''}${whole.toString()}.${fraction}`;
}

/** Display text: two decimals, or four only when the value genuinely has them. Never rounds. */
export function formatMoney(value: Money): string {
  const text = toDbMoney(value);
  return text.endsWith('00') ? text.slice(0, -2) : text;
}

/** Normalizes a decimal string from the database for display (no rounding). */
export function formatDbMoney(value: string): string {
  return formatMoney(parseDbMoney(value));
}

/**
 * A display amount shown as a deduction ("−25.25"). A zero amount is shown without a sign ("0.00"), never as "−0.00".
 * `formatted` is an amount already formatted by formatMoney/formatDbMoney.
 */
export function formatDeduction(formatted: string): string {
  return parseDbMoney(formatted) === ZERO ? formatted : `\u2212${formatted}`;
}

/**
 * A display amount shown as an addition ("+25.25"). A zero amount is shown without a sign ("0.00"), never as "+0.00".
 * `formatted` is an amount already formatted by formatMoney/formatDbMoney.
 */
export function formatAddition(formatted: string): string {
  return parseDbMoney(formatted) === ZERO ? formatted : `+${formatted}`;
}

export function multiplyByQuantity(unit: Money, quantity: number): Money {
  if (!Number.isSafeInteger(quantity) || quantity < 0) throw new Error('Quantity must be a non-negative integer');
  return unit * BigInt(quantity);
}

export function sumMoney(values: readonly Money[]): Money {
  return values.reduce((total, value) => total + value, ZERO);
}

export function isWithinMoneyLimit(value: Money): boolean {
  return value >= ZERO && value <= MAX_MONEY;
}

/** Largest scale the D3 helpers accept. Display and PKR use 2; rates use 8. */
const MAX_SCALE = 8;

function assertScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < 0 || scale > MAX_SCALE) {
    throw new RangeError('Scale must be an integer from 0 to 8');
  }
}

function pow10(exponent: number): bigint {
  let factor = BigInt(1);
  for (let i = 0; i < exponent; i += 1) factor *= BigInt(10);
  return factor;
}

/**
 * Half-even quotient of a non-negative magnitude and a positive divisor.
 * An exact halfway remainder keeps the quotient even.
 */
function roundHalfEvenMagnitude(magnitude: bigint, divisor: bigint): bigint {
  const quotient = magnitude / divisor;
  const twiceRemainder = (magnitude % divisor) * BigInt(2);
  if (twiceRemainder > divisor || (twiceRemainder === divisor && quotient % BigInt(2) === BigInt(1))) {
    return quotient + BigInt(1);
  }
  return quotient;
}

function applySign(magnitude: bigint, negative: boolean): bigint {
  return negative ? -magnitude : magnitude;
}

/**
 * Rounds a scale-integer to another scale, half-even.
 * `value` is an integer at `fromScale` (the number times 10^fromScale).
 * Raising the scale shifts exactly and does not round.
 */
export function roundHalfEven(value: bigint, fromScale: number, toScale: number): bigint {
  assertScale(fromScale);
  assertScale(toScale);
  if (toScale >= fromScale) return value * pow10(toScale - fromScale);
  const negative = value < ZERO;
  const magnitude = negative ? -value : value;
  return applySign(roundHalfEvenMagnitude(magnitude, pow10(fromScale - toScale)), negative);
}

/**
 * Divides two scale-integers and rounds the quotient half-even at `resultScale`.
 * A zero denominator throws `RangeError`.
 */
export function divideToScale(
  numerator: bigint,
  numeratorScale: number,
  denominator: bigint,
  denominatorScale: number,
  resultScale: number,
): bigint {
  assertScale(numeratorScale);
  assertScale(denominatorScale);
  assertScale(resultScale);
  if (denominator === ZERO) throw new RangeError('Cannot divide by zero');
  const negative = (numerator < ZERO) !== (denominator < ZERO);
  const dividend = (numerator < ZERO ? -numerator : numerator) * pow10(denominatorScale + resultScale);
  const divisor = (denominator < ZERO ? -denominator : denominator) * pow10(numeratorScale);
  return applySign(roundHalfEvenMagnitude(dividend, divisor), negative);
}

/** Multiplies two scale-integers and rounds the product half-even at `resultScale`. */
export function multiplyToScale(a: bigint, aScale: number, b: bigint, bScale: number, resultScale: number): bigint {
  assertScale(aScale);
  assertScale(bScale);
  assertScale(resultScale);
  const negative = (a < ZERO) !== (b < ZERO);
  const product = (a < ZERO ? -a : a) * (b < ZERO ? -b : b);
  const exactScale = aScale + bScale;
  if (resultScale >= exactScale) return applySign(product * pow10(resultScale - exactScale), negative);
  return applySign(roundHalfEvenMagnitude(product, pow10(exactScale - resultScale)), negative);
}

/** Decimal text of a scale-integer, with exactly `scale` fractional digits. Scale 0 has no decimal point. */
export function formatScaled(value: bigint, scale: number): string {
  assertScale(scale);
  const negative = value < ZERO;
  const magnitude = negative ? -value : value;
  const factor = pow10(scale);
  const whole = magnitude / factor;
  const sign = negative && magnitude !== ZERO ? '-' : '';
  if (scale === 0) return `${sign}${whole.toString()}`;
  const fraction = (magnitude % factor).toString().padStart(scale, '0');
  return `${sign}${whole.toString()}.${fraction}`;
}
