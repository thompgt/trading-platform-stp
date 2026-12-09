import { estimateTransactionCost } from './tca.js'

/**
 * Standard U.S. equities U-shaped intraday volume profile for 10 intervals across the trading day.
 */
export const INTRADAY_VOLUME_PROFILE = [
  0.15, // Market open 09:30 - 10:00 (high volume)
  0.10, // 10:00 - 10:30
  0.08, // 10:30 - 11:30
  0.06, // 11:30 - 12:30
  0.05, // 12:30 - 13:30 (lunch lull)
  0.06, // 13:30 - 14:30
  0.08, // 14:30 - 15:00
  0.10, // 15:00 - 15:30
  0.14, // 15:30 - 15:55
  0.18, // Market close 15:55 - 16:00 (closing cross rush)
]

export const VENUES = [
  { id: 'INTERNAL_CROSS', name: 'Internal Crossing Desk', feeBps: 0.0, fillProb: 0.20, dark: true },
  { id: 'DARK_POOL_CROSS', name: 'Alternative Trading System (ATS)', feeBps: -0.5, fillProb: 0.45, dark: true },
  { id: 'LIT_NASDAQ', name: 'Nasdaq Exchange', feeBps: 2.5, fillProb: 0.95, dark: false },
  { id: 'LIT_NYSE', name: 'New York Stock Exchange', feeBps: 2.5, fillProb: 0.95, dark: false },
]

/**
 * Split `quantity` whole shares in proportion to `weights`, exactly: the parts are whole
 * numbers, never negative, and always sum to `quantity` (largest-remainder rounding).
 */
export function allocateShares(quantity, weights) {
  const total = weights.reduce((a, b) => a + b, 0)
  const exact = weights.map((w) => (quantity * w) / total)
  const parts = exact.map(Math.floor)
  let left = quantity - parts.reduce((a, b) => a + b, 0)
  const byRemainder = exact.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1])
  for (const [, i] of byRemainder) {
    if (left === 0) break
    parts[i] += 1
    left -= 1
  }
  return parts
}

/**
 * Slice a parent order into child orders.
 *
 * TWAP splits evenly; VWAP follows the intraday volume profile; anything else is one direct
 * slice. Slices never hold zero or negative shares and always sum to the parent quantity —
 * the earlier version could hand the last VWAP slice a negative quantity on a small order,
 * because every other slice was rounded up to at least one share.
 */
export function generateExecutionSchedule(order, { algo = 'VWAP', slices = 5 } = {}) {
  const { quantity, side, symbol } = order
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new Error(`Cannot slice a quantity of ${quantity}: it must be a positive whole number`)
  }

  let weights
  if (algo === 'TWAP') {
    weights = Array.from({ length: Math.max(1, slices) }, () => 1)
  } else if (algo === 'VWAP') {
    weights = INTRADAY_VOLUME_PROFILE.slice(0, Math.max(1, Math.min(slices, INTRADAY_VOLUME_PROFILE.length)))
  } else {
    return [{ sliceIndex: 1, totalSlices: 1, symbol, side, quantity, algo: 'DIRECT' }]
  }

  const weightSum = weights.reduce((a, b) => a + b, 0)
  const parts = allocateShares(quantity, weights)
    .map((qty, i) => ({ qty, weight: weights[i] }))
    .filter((p) => p.qty > 0)

  return parts.map((p, i) => ({
    sliceIndex: i + 1,
    totalSlices: parts.length,
    symbol,
    side,
    quantity: p.qty,
    algo,
    ...(algo === 'VWAP' ? { targetVolumePct: Number(((p.weight / weightSum) * 100).toFixed(1)) } : {}),
  }))
}

/**
 * Route child order to the optimal venue according to liquidity and TCA cost ranking.
 */
export function selectOptimalVenue(childOrder, benchmarkPrice) {
  const tca = estimateTransactionCost({
    quantity: childOrder.quantity,
    price: benchmarkPrice,
    algo: childOrder.algo,
  })

  // Rank venues: prioritize dark liquidity if large order, otherwise lit exchange
  const ranked = [...VENUES].map((v) => {
    const totalCostBps = tca.totalSlippageBps + v.feeBps
    return {
      ...v,
      estimatedTotalCostBps: Number(totalCostBps.toFixed(2)),
    }
  }).sort((a, b) => a.estimatedTotalCostBps - b.estimatedTotalCostBps)

  return {
    selectedVenue: ranked[0],
    rankedVenues: ranked,
    tca,
  }
}
