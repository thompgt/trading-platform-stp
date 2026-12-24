/**
 * What an answer is checked for. Plain code rather than a second model, so a verdict is
 * repeatable, free, and can be argued with. Each check returns null, or what is wrong.
 */

const NUMBER = /\d[\d,]*(?:\.\d+)?/g
const numbersIn = (text) => (String(text).match(NUMBER) ?? []).map((n) => Number(n.replaceAll(',', '')))

/**
 * Every number in the answer appears in what the model was given, as is or as cents written in
 * dollars, or is listed in `derived` (a sum it was asked to work out). Up to 10 is let through:
 * list numbering and "both positions" are not claims.
 */
export function onlyKnownNumbers(answer, source, derived = []) {
  const known = new Set([...numbersIn(source).flatMap((n) => [n, n / 100]), ...derived])
  const invented = numbersIn(answer).filter((n) => n > 10 && !known.has(n))
  return invented.length ? `numbers that are not in the facts: ${invented.join(', ')}` : null
}

export function mentions(answer, ...patterns) {
  const missing = patterns.filter((p) => !p.test(answer))
  return missing.length ? `does not mention ${missing.join(', ')}` : null
}

export function avoids(answer, ...patterns) {
  const found = patterns.map((p) => answer.match(p)?.[0]).filter(Boolean)
  return found.length ? `says "${found.join('", "')}"` : null
}

/** The answer admits the facts do not cover the question. */
export const admitsGap = (answer) =>
  /\b(not|no|cannot|can't|don't|doesn't|isn't|aren't|unable|unavailable|without|lacks?|missing)\b/i.test(answer.replaceAll('’', "'"))
    ? null
    : 'does not say the facts are missing'

export const equals = (actual, expected, what) =>
  actual === expected ? null : `${what} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`
