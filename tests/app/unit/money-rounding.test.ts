import { describe, expect, it } from 'vitest';
import { divideToScale, formatScaled, multiplyToScale, roundHalfEven } from '@/lib/money';

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TWO = BigInt(2);
const TEN = BigInt(10);

function pow10(exponent: number): bigint {
  let factor = BigInt(1);
  for (let i = 0; i < exponent; i += 1) factor *= TEN;
  return factor;
}

/**
 * Digit-string half-even. The dropped tail is compared with a 5 followed by zeros.
 * This is independent of the remainder implementation in src/lib/money.ts.
 */
function oracleRound(value: bigint, fromScale: number, toScale: number): bigint {
  if (toScale >= fromScale) return value * pow10(toScale - fromScale);
  const negative = value < ZERO;
  const drop = fromScale - toScale;
  const digits = (negative ? -value : value).toString().padStart(drop + 1, '0');
  const head = digits.slice(0, digits.length - drop);
  const tail = digits.slice(digits.length - drop);
  const halfTail = `5${'0'.repeat(drop - 1)}`;
  let quotient = BigInt(head);
  if (tail > halfTail || (tail === halfTail && quotient % TWO === ONE)) quotient += ONE;
  return negative ? -quotient : quotient;
}

/**
 * One guard digit plus a sticky remainder. An exact 5 rounds to even; any
 * remainder past that 5 rounds away from the tie.
 */
function oracleDivide(numerator: bigint, numeratorScale: number, denominator: bigint, denominatorScale: number, resultScale: number): bigint {
  const negative = (numerator < ZERO) !== (denominator < ZERO);
  const dividend = (numerator < ZERO ? -numerator : numerator) * pow10(denominatorScale + resultScale + 1);
  const divisor = (denominator < ZERO ? -denominator : denominator) * pow10(numeratorScale);
  const extended = dividend / divisor;
  const sticky = dividend % divisor > ZERO;
  const quotient = extended / TEN;
  const digit = extended % TEN;
  const tie = digit === BigInt(5) && !sticky;
  const roundUp = digit > BigInt(5) || (digit === BigInt(5) && sticky) || (tie && quotient % TWO === ONE);
  const rounded = roundUp ? quotient + ONE : quotient;
  return negative ? -rounded : rounded;
}

function oracleMultiply(a: bigint, aScale: number, b: bigint, bScale: number, resultScale: number): bigint {
  const negative = (a < ZERO) !== (b < ZERO);
  const product = (a < ZERO ? -a : a) * (b < ZERO ? -b : b);
  return oracleRound(negative ? -product : product, aScale + bScale, resultScale);
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

describe('roundHalfEven', () => {
  it.each([
    [BigInt(5), 1, 0, ZERO],
    [BigInt(15), 1, 0, TWO],
    [BigInt(25), 1, 0, TWO],
    [BigInt(-25), 1, 0, BigInt(-2)],
  ])('ties to even (%s at scale %i → scale %i)', (value, fromScale, toScale, expected) => {
    expect(roundHalfEven(value, fromScale, toScale)).toBe(expected);
  });

  it('rounds negative magnitudes toward the even digit', () => {
    expect(roundHalfEven(BigInt(-5), 1, 0)).toBe(ZERO);
    expect(roundHalfEven(BigInt(-15), 1, 0)).toBe(BigInt(-2));
    expect(roundHalfEven(BigInt(-35), 1, 0)).toBe(BigInt(-4));
    expect(roundHalfEven(BigInt(-1005), 3, 2)).toBe(BigInt(-100));
    expect(roundHalfEven(BigInt(-1015), 3, 2)).toBe(BigInt(-102));
  });

  it('rounds to 2 and to 8 decimal places', () => {
    expect(roundHalfEven(BigInt(1005), 3, 2)).toBe(BigInt(100));
    expect(roundHalfEven(BigInt(1015), 3, 2)).toBe(BigInt(102));
    expect(roundHalfEven(BigInt(9995), 3, 2)).toBe(BigInt(1000));
    expect(formatScaled(roundHalfEven(BigInt(9995), 3, 2), 2)).toBe('10.00');
    expect(roundHalfEven(BigInt('100000005'), 8, 7)).toBe(BigInt('10000000'));
    expect(roundHalfEven(BigInt('100000015'), 8, 7)).toBe(BigInt('10000002'));
    expect(formatScaled(roundHalfEven(BigInt('27401960784'), 8, 2), 2)).toBe('274.02');
    expect(formatScaled(roundHalfEven(BigInt('-27401960784'), 8, 2), 2)).toBe('-274.02');
  });

  it('shifts exactly when the scale rises or stays', () => {
    expect(roundHalfEven(BigInt(15), 1, 4)).toBe(BigInt(15000));
    expect(roundHalfEven(BigInt(-15), 1, 1)).toBe(BigInt(-15));
    expect(roundHalfEven(ZERO, 0, 8)).toBe(ZERO);
  });
});

describe('divideToScale', () => {
  it('rounds 27,950.00 / 102.00 half-even to 274.01960784', () => {
    const rate = divideToScale(BigInt(2795000), 2, BigInt(10200), 2, 8);
    expect(rate).toBe(BigInt('27401960784'));
    expect(formatScaled(rate, 8)).toBe('274.01960784');
    expect(divideToScale(BigInt(27950), 0, BigInt(102), 0, 8)).toBe(rate);
    expect(divideToScale(BigInt(-2795000), 2, BigInt(-10200), 2, 8)).toBe(rate);
    expect(formatScaled(divideToScale(BigInt(-2795000), 2, BigInt(10200), 2, 8), 8)).toBe('-274.01960784');
  });

  it('rounds exact halves and ordinary quotients', () => {
    expect(divideToScale(ONE, 0, TWO, 0, 0)).toBe(ZERO);
    expect(divideToScale(BigInt(3), 0, TWO, 0, 0)).toBe(TWO);
    expect(divideToScale(BigInt(5), 0, TWO, 0, 0)).toBe(TWO);
    expect(divideToScale(BigInt(7), 0, TWO, 0, 0)).toBe(BigInt(4));
    expect(divideToScale(ONE, 0, BigInt(6), 0, 1)).toBe(TWO);
    expect(divideToScale(TWO, 0, BigInt(3), 0, 0)).toBe(ONE);
    expect(divideToScale(ZERO, 2, BigInt(10200), 2, 8)).toBe(ZERO);
  });
});

describe('multiplyToScale', () => {
  it('rounds the exact product half-even and shifts when the scale rises', () => {
    expect(multiplyToScale(BigInt(15), 1, BigInt(15), 1, 1)).toBe(BigInt(22));
    expect(formatScaled(multiplyToScale(BigInt(15), 1, BigInt(15), 1, 1), 1)).toBe('2.2');
    expect(multiplyToScale(BigInt(15), 1, BigInt(-15), 1, 1)).toBe(BigInt(-22));
    expect(multiplyToScale(BigInt(-15), 1, BigInt(-15), 1, 1)).toBe(BigInt(22));
    expect(multiplyToScale(BigInt(235), 2, ONE, 0, 1)).toBe(BigInt(24));
    expect(multiplyToScale(BigInt(15), 1, TWO, 0, 4)).toBe(BigInt(30000));
    expect(multiplyToScale(ZERO, 2, BigInt(10200), 2, 8)).toBe(ZERO);
  });
});

describe('formatScaled', () => {
  it('keeps the requested number of fractional digits', () => {
    expect(formatScaled(BigInt('27401960784'), 8)).toBe('274.01960784');
    expect(formatScaled(ZERO, 2)).toBe('0.00');
    expect(formatScaled(ZERO, 0)).toBe('0');
    expect(formatScaled(BigInt(-10), 2)).toBe('-0.10');
    expect(formatScaled(TWO, 0)).toBe('2');
    expect(formatScaled(BigInt(-2), 0)).toBe('-2');
  });
});

describe('D3 scale and division errors', () => {
  it.each([
    [-1, 0],
    [0, 9],
    [1.5, 0],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 2],
  ])('roundHalfEven rejects scale %s', (fromScale, toScale) => {
    expect(() => roundHalfEven(ONE, fromScale, toScale)).toThrow(RangeError);
  });

  it('rejects a bad scale on every helper and a zero denominator', () => {
    expect(() => divideToScale(ONE, 0, ZERO, 0, 0)).toThrow(RangeError);
    expect(() => divideToScale(ONE, 9, ONE, 0, 0)).toThrow(RangeError);
    expect(() => multiplyToScale(ONE, 0, ONE, -1, 0)).toThrow(RangeError);
    expect(() => multiplyToScale(ONE, 0, ONE, 0, 8.5)).toThrow(RangeError);
    expect(() => formatScaled(ONE, 1.2)).toThrow(RangeError);
    expect(() => formatScaled(ONE, 9)).toThrow(RangeError);
  });
});

describe('bigint oracle', () => {
  it('matches an independent oracle on 10,000 generated cases', () => {
    const rng = makeRng(0x5a10a);
    for (let i = 0; i < 10_000; i += 1) {
      const leftScale = rng() % 9;
      const rightScale = rng() % 9;
      const resultScale = rng() % 9;
      let left = BigInt(rng() % 1_000_000) * BigInt(1_000_000) + BigInt(rng() % 1_000_000);
      let right = BigInt(rng() % 1_000_000) + ONE;
      if (rng() % 2 === 0) left = -left;
      if (rng() % 2 === 0) right = -right;

      if (i % 7 === 0) {
        const from = 1 + (rng() % 8);
        const to = rng() % from;
        const quotient = BigInt(rng() % 1_000_000);
        const divisor = pow10(from - to);
        const magnitude = quotient * divisor + divisor / TWO;
        const tied = rng() % 2 === 0 ? magnitude : -magnitude;
        expect(roundHalfEven(tied, from, to)).toBe(oracleRound(tied, from, to));
      } else if (i % 3 === 0) {
        expect(divideToScale(left, leftScale, right, rightScale, resultScale)).toBe(
          oracleDivide(left, leftScale, right, rightScale, resultScale),
        );
      } else if (i % 3 === 1) {
        expect(multiplyToScale(left, leftScale, right, rightScale, resultScale)).toBe(
          oracleMultiply(left, leftScale, right, rightScale, resultScale),
        );
      } else {
        const from = rng() % 9;
        const to = rng() % 9;
        expect(roundHalfEven(left, from, to)).toBe(oracleRound(left, from, to));
      }
    }
  });
});
