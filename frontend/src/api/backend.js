import { del, download, get, patch, post, put } from './client.js'

export const getMetricsSummary = () => get('/metrics/summary')

export const listSymbols = () => get('/data/symbols')
export const fetchMarketData = (symbol, period1, period2, interval) =>
  post('/data/fetch', { symbol, period1, period2, interval })
export const getBars = (symbol, { start, end, interval } = {}) => {
  const params = new URLSearchParams()
  if (start) params.set('start', start)
  if (end) params.set('end', end)
  if (interval) params.set('interval', interval)
  const qs = params.toString()
  return get(`/data/bars/${symbol}${qs ? `?${qs}` : ''}`)
}

export const startSimulation = ({ symbol, start, end, interval, strategy, startingCash }) =>
  post('/simulation/start', { symbol, start, end, interval, strategy, startingCash })
export const getSimulationState = (sessionId) => get(`/simulation/${sessionId}/state`)
export const stepSimulation = (sessionId, n = 1) => post(`/simulation/${sessionId}/step`, { n })
export const rewindSimulation = (sessionId, n = 1) => post(`/simulation/${sessionId}/rewind`, { n })
export const jumpSimulation = (sessionId, date) => post(`/simulation/${sessionId}/jump`, { date })
export const resetSimulation = (sessionId) => post(`/simulation/${sessionId}/reset`, {})
export const setSimulationStrategy = (sessionId, strategy) =>
  put(`/simulation/${sessionId}/strategy`, { strategy })

export const getSignals = (symbols) => {
  const qs = symbols?.length ? `?symbols=${encodeURIComponent(symbols.join(','))}` : ''
  return get(`/analytics/signals${qs}`)
}
export const getIndicators = (symbol) => get(`/analytics/indicators/${symbol}`)

export const generateStrategy = (symbol, context) => post('/strategy/generate', { symbol, context })
export const askCopilot = (question, facts) => post('/copilot/ask', { question, facts })

export const getSessionPerformance = (sessionId) => get(`/simulation/${sessionId}/performance`)
export const getSessionRisk = (sessionId) => get(`/simulation/${sessionId}/risk`)
export const getSessionCompliance = (sessionId) => get(`/simulation/${sessionId}/compliance`)

/** A path with the parameters that have a value. */
const withQuery = (path, params) => {
  const set = Object.entries(params).filter(([, value]) => value != null && value !== '')
  return set.length > 0 ? `${path}?${new URLSearchParams(set)}` : path
}

export const cancelOrder = (id, reason) => post(`/orders/${id}/cancel`, reason ? { reason } : {})
export const amendOrder = (id, changes) => patch(`/orders/${id}`, changes)
export const getOrderCost = (id) => get(`/orders/${id}/cost`)
export const getTradingStatus = () => get('/trading')
export const haltTrading = (reason) => post('/trading/halt', { reason })
export const resumeTrading = () => post('/trading/resume')
export const previewOrder = (order) => post('/orders/preview', order)
export const exportOrders = (filters) => download(withQuery('/orders/export.csv', filters), 'orders.csv')
export const getRestrictions = () => get('/trading/restrictions')
export const restrictSymbol = (symbol, reason) => post('/trading/restrictions', { symbol, reason })
export const liftRestriction = (symbol) => del(`/trading/restrictions/${encodeURIComponent(symbol)}`)
export const listOrders = (filters) => get(withQuery('/orders', filters))

export const getAccount = (id) => get(`/accounts/${id}`)
export const setSettlementDays = (id, settlementDays) => patch(`/accounts/${id}`, { settlementDays })
export const getPerformance = (id, filters = {}) => get(withQuery(`/accounts/${id}/performance`, filters))
export const getTransfers = (id) => get(`/accounts/${id}/transfers`)
export const moveCash = (id, transfer) => post(`/accounts/${id}/transfers`, transfer)
export const getLots = (id, symbol) => get(withQuery(`/accounts/${id}/lots`, { symbol }))
export const getGains = (id, year) => get(withQuery(`/accounts/${id}/gains`, { year }))
export const getCorporateActions = (id) => get(`/accounts/${id}/corporate-actions`)
export const getReconciliations = (id) => get(`/accounts/${id}/reconciliations`)

export const listInstruments = () => get('/instruments')
export const getInstrument = (symbol) => get(`/instruments/${encodeURIComponent(symbol)}`)
export const createInstrument = (terms) => post('/instruments', terms)

export const getBreaks = () => get('/ops/breaks')
export const getDailyRuns = () => get('/ops/daily-runs')
export const runDailyClose = () => post('/ops/daily-runs')
export const getAiInteractions = (filters = {}) => get(withQuery('/ai/interactions', filters))
