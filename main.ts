// Pump.fun 6h paper sprint bot — a deliberately lazy trader.
//
// Rationale, from replaying the dev window in this session: the average
// bonding-curve coin loses money after the ~2.5% round-trip curve fees, and
// the loss grows with the number of trades. No entry signal I tested had a
// positive expected value per trade, so the job is damage control, not
// alpha: trade as rarely as the guardrail allows, only into curves where
// other people have already put real SOL at risk, and get out fast.
// The guardrail needs at least 20 round trips of >= 0.01 SOL with max
// drawdown <= 50%, so this bot aims for roughly twice that many buys and
// then stops. A net profit after fees is the only thing that can win a
// prize, so the exits are asymmetric: take profit well above the stop
// loss, and never let a dead position sit.
//
// Deterministic: no clock, no randomness, no environment reads. Every
// decision comes from the hello / batch / slot data the harness hands over.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = Number(LAMPORTS_PER_SOL);

// ---- how often we trade at all ----
const BUY_LIMIT = 36; // total buys for the whole window
const GAP_SLOTS = 1200; // minimum slots between two buy decisions

// ---- what counts as a buyable coin ----
const AGE_MAX_SLOTS = 3600; // coin must still be young
const TRADES_MIN = 4; // a few trades must have happened already
const BUYERS_MIN = 4; // from several distinct wallets
const REAL_MIN_SOL = 10; // curve already holds real SOL (others paid in)
const REAL_MAX_SOL = 55; // but not a nearly-complete curve
const RISE_MAX = 2.2; // price vs creation: never chase a runner
const BUY_SHARE_MIN = 0.55; // buys dominate the volume so far
const DIP_FLOOR = 0.75; // price must not have fallen far off its peak

// ---- sizing and exits ----
const STAKE_SOL = 0.03; // small: 0.3% of the 10 SOL paper capital
const STAKE_MIN_SOL = 0.015; // guardrail round trips need >= 0.01 SOL
const TAKE_PROFIT = 1.45; // sell everything at +45%
const STOP_LOSS = 0.88; // sell at -12%
const TRAIL_ARM = 1.25; // trailing stop arms at +25%
const TRAIL_DROP = 0.82; // then sell if price falls to 82% of the peak
const HOLD_MAX_SLOTS = 750; // time stop: leave even if nothing happened
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 1200;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

interface CoinStats {
  bornSlot: number;
  openPrice: number;
  lastPrice: number;
  highPrice: number;
  nTrades: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  /** True once we have ruled this coin out (too old, or already bought). */
  ruledOut: boolean;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  highPrice: number;
  exitSent: boolean;
}

class Ledger {
  coins = new Map<string, CoinStats>();
  trades = new Map<string, OpenTrade>();
  bought = new Set<string>();
  buysDone = 0;
  lastBuySlot = -GAP_SLOTS;

  noteCreate(mint: string, slot: number, price: number): void {
    if (!this.coins.has(mint)) {
      this.coins.set(mint, {
        bornSlot: slot,
        openPrice: price,
        lastPrice: price,
        highPrice: price,
        nTrades: 0,
        buySol: 0,
        sellSol: 0,
        buyers: new Set(),
        ruledOut: false,
      });
    }
  }

  noteTrade(
    mint: string,
    slot: number,
    price: number,
    sol: number,
    isBuy: boolean,
    user: string,
  ): void {
    let coin = this.coins.get(mint);
    if (!coin) {
      // First seen mid-life: age unknown, so never buy it.
      coin = {
        bornSlot: slot,
        openPrice: price,
        lastPrice: price,
        highPrice: price,
        nTrades: 0,
        buySol: 0,
        sellSol: 0,
        buyers: new Set(),
        ruledOut: true,
      };
      this.coins.set(mint, coin);
    }
    if (price > 0) {
      coin.lastPrice = price;
      if (price > coin.highPrice) coin.highPrice = price;
    }
    coin.nTrades += 1;
    if (isBuy) {
      coin.buySol += sol;
      coin.buyers.add(user);
    } else {
      coin.sellSol += sol;
    }
  }

  /** A coin is buyable right now if it passes every filter. */
  buyable(mint: string, slot: number, realSol: number): boolean {
    const coin = this.coins.get(mint);
    if (!coin || coin.ruledOut) return false;
    if (this.bought.has(mint)) return false;
    if (slot - coin.bornSlot > AGE_MAX_SLOTS) {
      coin.ruledOut = true;
      return false;
    }
    if (coin.nTrades < TRADES_MIN) return false;
    if (coin.buyers.size < BUYERS_MIN) return false;
    if (realSol < REAL_MIN_SOL || realSol > REAL_MAX_SOL) return false;
    if (coin.openPrice <= 0) return false;
    if (coin.lastPrice / coin.openPrice > RISE_MAX) return false;
    const volume = coin.buySol + coin.sellSol;
    if (volume <= 0 || coin.buySol / volume < BUY_SHARE_MIN) return false;
    if (coin.lastPrice < coin.highPrice * DIP_FLOOR) return false;
    return true;
  }

  /** Drop old coins we no longer hold, so memory stays bounded. */
  prune(slot: number, held: Set<string>): void {
    if (this.coins.size <= 4000) return;
    for (const [mint, coin] of this.coins) {
      if (slot - coin.bornSlot > AGE_MAX_SLOTS * 4 && !held.has(mint)) {
        this.coins.delete(mint);
      }
      if (this.coins.size <= 3000) break;
    }
  }
}

const book = new Ledger();

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slotsOpen = caps.max_open_positions - state.committedPositionCount();

    // 1. Ingest this batch's chain events.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        book.noteCreate(
          e.mint,
          e.slot,
          curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        );
      } else if (e.event === 'TradeEvent') {
        book.noteTrade(
          e.mint,
          e.slot,
          curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          Number(BigInt(e.quote_amount)) / LAMPORTS,
          e.is_buy,
          e.user,
        );
      }
    }

    // 2. Settle fills: learn our real entry price from buy fills, and
    // forget positions the harness closed for us (complete / flatten).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        const open = book.trades.get(fill.mint);
        if (open && fill.side === 'sell') open.exitSent = false;
        continue;
      }
      if (fill.side === 'buy') {
        const tokens = BigInt(fill.token_amount);
        const paid = BigInt(fill.quote_lamports);
        const fillPrice = tokens > 0n ? Number(paid) / Number(tokens) : 0;
        const coin = book.coins.get(fill.mint);
        const price =
          fillPrice > 0 ? fillPrice : coin && coin.lastPrice > 0 ? coin.lastPrice : 0;
        book.trades.set(fill.mint, {
          entrySlot: batch.slot,
          entryPrice: price,
          highPrice: price,
          exitSent: false,
        });
      } else if (!state.positions.has(fill.mint)) {
        book.trades.delete(fill.mint);
      }
    }

    // 3. Exits first: free slots and cash before thinking about new buys.
    for (const [mint, pos] of state.positions) {
      const coin = book.coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      let open = book.trades.get(mint);
      if (!open) {
        open = {
          entrySlot: batch.slot,
          entryPrice: coin.lastPrice,
          highPrice: coin.lastPrice,
          exitSent: false,
        };
        book.trades.set(mint, open);
      }
      if (coin.lastPrice > open.highPrice) open.highPrice = coin.lastPrice;
      if (open.exitSent || open.entryPrice <= 0) continue;
      const gain = coin.lastPrice / open.entryPrice;
      const peakGain = open.highPrice / open.entryPrice;
      const heldFor = batch.slot - open.entrySlot;
      const timeToLeave =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (peakGain >= TRAIL_ARM && coin.lastPrice <= open.highPrice * TRAIL_DROP) ||
        heldFor >= HOLD_MAX_SLOTS;
      if (timeToLeave && orders.length < caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        open.exitSent = true;
        free -= txFee;
      }
    }

    // 4. Entries: at most one buy per batch, spaced out, and only into
    // coins that pass every filter.
    if (book.buysDone < BUY_LIMIT && batch.slot - book.lastBuySlot >= GAP_SLOTS) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch || slotsOpen <= 0) break;
        if (book.buysDone >= BUY_LIMIT) break;
        if (e.event !== 'TradeEvent') continue;
        const mint = e.mint;
        if (book.bought.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!book.buyable(mint, batch.slot, realSol)) continue;

        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const stakeSol = Math.min(STAKE_SOL, capSol);
        if (stakeSol < STAKE_MIN_SOL) continue;
        const amount = BigInt(Math.floor(stakeSol * LAMPORTS));
        if (free < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        book.bought.add(mint);
        book.coins.get(mint)!.ruledOut = true;
        book.buysDone += 1;
        book.lastBuySlot = batch.slot;
        free -= amount + txFee;
        slotsOpen -= 1;
        break; // one buy per batch at most
      }
    }

    book.prune(batch.slot, new Set(state.positions.keys()));
    return orders;
  },
});
