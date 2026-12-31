import { Card, StatTile } from './ui.jsx'
import { money, number } from '../lib/format.js'

const percent = (share) => (share == null ? '—' : `${(share * 100).toFixed(1)}%`)

/** What an order would cost and whether it would be accepted, before it is sent. */
export default function OrderPreview({ order, preview }) {
  const { decision, reasons, warnings, estimate: e, marketOpen, nextOpen } = preview
  const accepted = decision === 'ACCEPT'
  return (
    <Card title={`Preview: ${order.side} ${number(order.quantity)} ${order.symbol}`} subtitle="Nothing has been sent. The figures move with the market.">
      <div role="status">
        {accepted
          ? <p>This order would be accepted.</p>
          : <div className="error-banner">This order would be refused:<ul>{reasons.map((r) => <li key={r}>{r}</li>)}</ul></div>}
        {warnings.length > 0 && <div className="form-note">Worth checking:<ul>{warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>}
        {accepted && marketOpen === false && (
          <p className="form-note">
            {['IOC', 'FOK'].includes(order.timeInForce)
              ? 'The market is closed, so this order would be cancelled at once.'
              : `The market is closed. The order can fill from ${new Date(nextOpen).toLocaleString()}.`}
          </p>
        )}
      </div>
      {e && (
        <div className="stat-grid">
          <StatTile label={order.side === 'BUY' ? 'Cost before fees' : 'Proceeds before fees'} value={money(e.value)}
            delta={`${money(e.price)} each, ${e.marketable ? 'at worst' : 'once the market reaches your limit'}`} />
          <StatTile label="Fees" value={money(e.commission + e.regulatoryFees)}
            delta={e.regulatoryFees > 0 ? `${money(e.commission)} commission, ${money(e.regulatoryFees)} regulatory` : 'Commission'} />
          <StatTile label="Spread and price impact" value={money(e.spreadAndImpact)} delta={`Included above. Last price ${money(e.marketPrice)}`} />
          <StatTile label="Buying power held" value={money(e.buyingPowerHeld)} delta={`${money(e.buyingPower)} available`} />
          <StatTile label="Position" value={`${number(e.positionBefore)} → ${number(e.positionAfter)}`} delta="Once open orders the same way fill too" />
          <StatTile label="Share of account" value={percent(e.concentrationAfter)} delta="In this symbol, afterwards" />
        </div>
      )}
    </Card>
  )
}
