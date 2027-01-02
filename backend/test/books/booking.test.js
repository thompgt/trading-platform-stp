import { describe, expect, it } from 'vitest'
import { planTrade, relieveLots } from '../../src/books/booking.js'
import { ledgerBalances, postEntry, tradeDateCash } from '../../src/books/journal.js'
import { seededRandom } from '../../src/lib/seededRandom.js'
import { ACCOUNTS } from '../../src/posttrade/ledger.js'

const share = { assetClass: 'EQUITY', multiplier: 1 }
const option = { assetClass: 'OPTION', multiplier: 100 }
const future = { assetClass: 'FUTURE', multiplier: 50 }
const NO_FEES = { commissionCents: 0, regulatoryCents: 0 }
const FLAT = { quantity: 0, costCents: 0 }
const sum = (values) => values.reduce((a, b) => a + b, 0)
const entrySum = (plan) => sum(Object.values(plan.amounts))

describe('relieving tax lots', () => {
  const lots = [{ id: 'old', remaining: 3, costCents: 100, feeCents: 1 }, { id: 'new', remaining: 5, costCents: 500, feeCents: 7 }]

  it('uses them in the order given, in proportion', () => {
    expect(relieveLots(lots, 4)).toEqual([
      { lotId: 'old', quantity: 3, costCents: 100, feeCents: 1 },
      { lotId: 'new', quantity: 1, costCents: 100, feeCents: 1 },
    ])
  })

  it('refuses to sell more than they hold, which would mean the books disagree', () => {
    expect(() => relieveLots(lots, 9)).toThrow(/hold 1 fewer/)
  })
})

describe('booking one trade', () => {
  it('puts a purchase on the books at cost, with fees as an expense', () => {
    const plan = planTrade({ instrument: share, side: 'BUY', quantity: 100, price: 150, fees: { commissionCents: 100, regulatoryCents: 0 }, position: FLAT, lots: [] })
    expect(plan).toMatchObject({
      cashCents: -1_500_100, realisedCents: 0, closures: [],
      newLot: { quantity: 100, costCents: 1_500_000, feeCents: 100 }, position: { quantity: 100, costCents: 1_500_000 },
    })
    expect(plan.amounts).toMatchObject({ [ACCOUNTS.CASH]: -1_500_100, [ACCOUNTS.SECURITIES]: 1_500_000, [ACCOUNTS.COMMISSION_EXPENSE]: 100 })
  })

  it('books the gain on a sale against what the shares cost, before fees', () => {
    const plan = planTrade({
      instrument: share, side: 'SELL', quantity: 40, price: 200, fees: { commissionCents: 100, regulatoryCents: 25 },
      position: { quantity: 100, costCents: 1_500_000 }, lots: [{ id: 'a', remaining: 100, costCents: 1_500_000, feeCents: 50 }],
    })
    expect(plan.realisedCents).toBe(800_000 - 600_000)
    expect(plan.cashCents).toBe(800_000 - 125)
    expect(plan.position).toEqual({ quantity: 60, costCents: 900_000 })
    expect(plan.newLot).toBeNull()
  })

  it('closes a written option and opens a long one with a single purchase', () => {
    const written = planTrade({ instrument: option, side: 'SELL', quantity: 2, price: 3, fees: NO_FEES, position: FLAT, lots: [] })
    expect(written.position).toEqual({ quantity: -2, costCents: -60_000 })
    const plan = planTrade({
      instrument: option, side: 'BUY', quantity: 5, price: 1, fees: NO_FEES, position: written.position,
      lots: [{ id: 'w', remaining: -2, costCents: -60_000, feeCents: 0 }],
    })
    expect(plan).toMatchObject({ closedQuantity: 2, openedQuantity: 3, realisedCents: 40_000, position: { quantity: 3, costCents: 30_000 } })
    expect(entrySum(plan)).toBe(0)
  })

  it('moves only the gain or loss on a margined contract', () => {
    const open = planTrade({ instrument: future, side: 'BUY', quantity: 1, price: 5000, fees: { commissionCents: 225, regulatoryCents: 0 }, position: FLAT, lots: [] })
    expect(open).toMatchObject({ cashCents: -225, newLot: null })
    const close = planTrade({ instrument: future, side: 'SELL', quantity: 1, price: 5010, fees: NO_FEES, position: open.position, lots: [] })
    expect(close).toMatchObject({ realisedCents: 50_000, cashCents: 50_000, position: { quantity: 0, costCents: 0 } })
  })
})

describe('any sequence of trades', () => {
  it.each([['shares', share], ['options, which may be written', option], ['futures', future]])('keeps the books in step for %s, and ends with no stray cents', (_name, instrument) => {
    const random = seededRandom(`booking ${instrument.assetClass}`)
    for (let run = 0; run < 60; run++) {
      let position = FLAT
      let lots = []
      const ledger = {}
      const trade = (side, quantity, price) => {
        const plan = planTrade({
          instrument, side, quantity, price, position, lots,
          fees: { commissionCents: Math.floor(random() * 500), regulatoryCents: side === 'SELL' ? Math.floor(random() * 50) : 0 },
        })
        expect(entrySum(plan)).toBe(0)
        for (const [code, cents] of Object.entries(plan.amounts)) ledger[code] = (ledger[code] ?? 0) + cents
        for (const c of plan.closures) {
          const lot = lots.find((l) => l.id === c.lotId)
          lot.remaining -= Math.sign(lot.remaining) * c.quantity
          lot.costCents -= c.costCents
          lot.feeCents -= c.feeCents
        }
        lots = lots.filter((l) => l.remaining !== 0 || l.costCents !== 0 || l.feeCents !== 0)
        if (plan.newLot) lots.push({ id: `${run}-${lots.length}-${random()}`, remaining: plan.newLot.quantity, ...plan.newLot })
        position = plan.position
        if (instrument !== future) {
          expect(sum(lots.map((l) => l.remaining))).toBe(position.quantity)
          expect(sum(lots.map((l) => l.costCents))).toBe(position.costCents)
          expect((ledger[ACCOUNTS.SECURITIES] ?? 0) + (ledger[ACCOUNTS.OPTION_PREMIUM] ?? 0)).toBe(position.costCents)
        }
      }
      for (let i = 0; i < 12; i++) {
        const mayShort = instrument !== share
        const sell = random() < 0.5 && (mayShort || position.quantity > 0)
        const most = sell && !mayShort ? position.quantity : 200
        trade(sell ? 'SELL' : 'BUY', 1 + Math.floor(random() * most), Number((1 + random() * 300).toFixed(4)))
      }
      if (position.quantity !== 0) trade(position.quantity > 0 ? 'SELL' : 'BUY', Math.abs(position.quantity), 77.7777)
      expect(position).toEqual({ quantity: 0, costCents: 0 })
      expect(lots).toEqual([])
      // All that is left is cash, which is the profit less the fees.
      expect(-ledger[ACCOUNTS.CASH]).toBe(
        (ledger[ACCOUNTS.REALISED_PNL] ?? 0) + (ledger[ACCOUNTS.CONTRACT_PNL] ?? 0) + ledger[ACCOUNTS.COMMISSION_EXPENSE] + ledger[ACCOUNTS.REGULATORY_FEE_EXPENSE],
      )
    }
  })
})

describe('the journal', () => {
  const fakeTx = (rows = []) => {
    const lines = []
    return { lines, one: async () => ({ id: 'entry-1' }), query: async (sql, params) => (sql.includes('INSERT') ? lines.push(params) : rows) }
  }

  it('writes a debit for each positive amount and a credit for each negative one, and no empty lines', async () => {
    const tx = fakeTx()
    const entry = await postEntry(tx, { accountId: 'P', type: 'TRADE', reference: 'r', description: 'd', amounts: { 1000: -150, 1200: 100, 5000: 50, 5100: 0 } })
    expect(tx.lines).toEqual([
      ['entry-1', 'P', '1000', 0, 150], ['entry-1', 'P', '1200', 100, 0], ['entry-1', 'P', '5000', 50, 0],
    ])
    expect(entry.id).toBe('entry-1')
  })

  it('posts nothing for an entry that moves nothing', async () => {
    const tx = fakeTx()
    expect(await postEntry(tx, { accountId: 'P', type: 'TRADE', reference: 'r', description: 'd', amounts: { 1000: 0 } })).toEqual({ id: null, lines: [] })
    expect(tx.lines).toEqual([])
  })

  it('counts cash owed and due as spent and received on the trade date', async () => {
    const balances = await ledgerBalances(fakeTx([{ ledger_code: '1000', cents: '1000' }, { ledger_code: '1100', cents: '300' }, { ledger_code: '2000', cents: '-450' }]), 'P')
    expect(balances[ACCOUNTS.REALISED_PNL]).toBe(0)
    expect(tradeDateCash(balances)).toBe(850)
  })
})
