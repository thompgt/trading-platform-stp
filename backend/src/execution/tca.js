/**
 * Quantitative Transaction Cost Analysis (TCA) & Market Impact Model.
 *
 * Implements an Almgren-Chriss style market impact formulation:
 *   - Half-spread cost: 0.5 * spread
 *   - Permanent market impact: gamma * sigma * sqrt(Q / ADV)
 *   - Temporary market impact: eta * sigma * (slice_qty / interval_volume)
 */

export const DEFAULT_TCA_PARAMS = {
  gamma: 0.314, // Permanent impact coefficient
  eta: 0.142,   // Temporary impact coefficient
  defaultSpreadBps: 2.0,
  defaultVolatility: 0.02, // 2% daily vol
  defaultADV: 5_000_000,   // Average Daily Volume
}

/**
 * Estimate expected transaction costs and market impact.
 *
 * @param {object} params
 * @param {number} params.quantity - Parent order quantity (shares)
 * @param {number} params.price - Current benchmark price ($)
 * @param {number} [params.adv] - Average daily volume in shares
 * @param {number} [params.volatility] - Daily asset volatility (sigma)
 * @param {number} [params.spreadBps] - Bid-ask spread in basis points
 * @param {string} [params.algo] - Execution algorithm ('TWAP', 'VWAP', 'POV')
 * @returns {object} TCA metrics Breakdown
 */
export function estimateTransactionCost({
  quantity,
  price,
  adv = DEFAULT_TCA_PARAMS.defaultADV,
  volatility = DEFAULT_TCA_PARAMS.defaultVolatility,
  spreadBps = DEFAULT_TCA_PARAMS.defaultSpreadBps,
  algo = 'VWAP',
}) {
  if (quantity <= 0 || price <= 0) {
    throw new Error('Quantity and price must be positive numbers')
  }

  const notional = quantity * price
  const participationRate = Math.min(quantity / adv, 1.0)

  // 1. Half spread cost (bps)
  const spreadCostBps = spreadBps / 2

  // 2. Permanent impact (bps)
  const permanentImpactBps =
    DEFAULT_TCA_PARAMS.gamma * volatility * Math.sqrt(participationRate) * 10_000

  // 3. Temporary impact depending on algo smoothing
  const algoDampening = algo === 'VWAP' ? 0.75 : algo === 'TWAP' ? 0.85 : 1.0
  const temporaryImpactBps =
    DEFAULT_TCA_PARAMS.eta * volatility * Math.pow(participationRate, 0.6) * 10_000 * algoDampening

  const totalSlippageBps = spreadCostBps + permanentImpactBps + temporaryImpactBps
  const estimatedSlippagePerShare = (totalSlippageBps / 10_000) * price
  const totalCostDollars = estimatedSlippagePerShare * quantity

  return {
    quantity,
    price,
    notional,
    participationRate,
    spreadCostBps: Number(spreadCostBps.toFixed(2)),
    permanentImpactBps: Number(permanentImpactBps.toFixed(2)),
    temporaryImpactBps: Number(temporaryImpactBps.toFixed(2)),
    totalSlippageBps: Number(totalSlippageBps.toFixed(2)),
    estimatedSlippagePerShare: Number(estimatedSlippagePerShare.toFixed(4)),
    totalCostDollars: Number(totalCostDollars.toFixed(2)),
    recommendedVenue: participationRate > 0.02 ? 'DARK_POOL_CROSS' : 'LIT_NASDAQ',
  }
}
