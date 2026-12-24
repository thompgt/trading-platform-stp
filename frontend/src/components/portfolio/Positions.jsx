import { gainClass, money, number, signedMoney } from '../../lib/format.js'

export default function Positions({ positions }) {
  if (positions.length === 0) return <p className="empty-state">No open positions.</p>
  return (
    <table className="data-table">
      <thead>
        <tr><th>Symbol</th><th>Type</th><th>Qty</th><th>Price</th><th>Cost</th><th>Market value</th><th>Unrealised</th></tr>
      </thead>
      <tbody>
        {positions.map((p) => (
          <tr key={p.symbol}>
            <td className="mono" title={p.name}>{p.symbol}</td>
            <td>{p.assetClass}</td>
            <td>{number(p.quantity)}</td>
            <td>{p.price == null ? 'No price' : money(p.price)}</td>
            <td>{money(p.cost)}</td>
            <td>{money(p.marketValue)}</td>
            <td className={gainClass(p.unrealised)}>{signedMoney(p.unrealised)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
