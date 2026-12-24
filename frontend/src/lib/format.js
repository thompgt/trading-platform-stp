const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

export const money = (value) => (value == null ? '—' : dollars.format(value))
export const signedMoney = (value) => (value == null ? '—' : `${value > 0 ? '+' : ''}${dollars.format(value)}`)
export const signedPct = (value) => (value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`)
export const number = (value) => (value == null ? '—' : value.toLocaleString('en-US', { maximumFractionDigits: 8 }))
/** Colour class for a gain or a loss; the sign is always printed too. */
export const gainClass = (value) => (value > 0 ? 'value-pos' : value < 0 ? 'value-neg' : '')
export const gainTone = (value) => (value > 0 ? 'tone-good' : value < 0 ? 'tone-bad' : '')
