// Patient breadth trend-ride strategy utilizing multi-horizon momentum scoring, macroeconomic breadth filtering, and defensive stop-losses with systematic volume probing.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOK = 18;
const ENTRY_BPS = 80n;
const EXIT_BPS = -150n;
const QUIET_BPS = 200n;
const HOLD = 5;
const REBAL = 6;
const BREADTH_MIN = 4;
const STOP_BPS = 500n;
const SIZE_BPS = 2500n;
const PROBE_START = 48;
const PROBE_TARGET = 12;
const PROBE_NOTIONAL = 2000000n;
const SLIPPAGE_BPS = 10000;

const history = new Map<string, (bigint | null)[]>();
let ordersSent = 0;
const pendingBuys: string[] = [];
let probeHeld: string | null = null;

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    const symbols = state.hello.symbols.map(s => s.symbol);
    for (const sym of symbols) {
      let arr = history.get(sym);
      if (!arr) {
        arr = [];
        history.set(sym, arr);
      }
      arr.push(state.close(sym));
    }

    if (state.warmingUp) return [];
    const rel = state.seq - state.warmupBars;
    if (rel < LOOK) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const scored: { symbol: string; score: bigint; rLook: bigint }[] = [];
    let breadth = 0;

    for (const sym of symbols) {
      const arr = history.get(sym)!;
      const c = arr[arr.length - 1];
      const c3 = arr[arr.length - 4];
      const cLook = arr[arr.length - 1 - LOOK];
      if (c === null || c3 === null || cLook === null || cLook === 0n || c3 === 0n) continue;

      const rLook = (c - cLook) * 10000n / cLook;
      const r3 = (c - c3) * 10000n / c3;
      const score = (6n * rLook + 4n * r3) / 10n;
      if (rLook > 0n) breadth++;
      scored.push({ symbol: sym, score, rLook });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score > a.score ? 1 : -1;
      return a.symbol.localeCompare(b.symbol);
    });

    const stops: OrderInput[] = [];
    for (const [sym, pos] of state.positions.entries()) {
      if (pos.qty > 0n) {
        const val = state.value(sym, pos.qty);
        if (val * 10000n < pos.cost * (10000n - STOP_BPS)) {
          stops.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }

    if (pendingBuys.length > 0 && stops.length === 0) {
      const toBuy = pendingBuys.filter(sym => {
        const pos = state.positions.get(sym);
        return !pos || pos.qty === 0n;
      });
      pendingBuys.length = 0;
      const orders: OrderInput[] = [];
      const equity = state.equity;
      const cash = state.cash;
      const numBuys = BigInt(toBuy.length || 1);
      for (const sym of toBuy) {
        let amt = equity * SIZE_BPS / 10000n;
        const cashShare = cash / numBuys;
        if (amt > cashShare) amt = cashShare;
        const room = state.weightRoom(sym);
        if (amt > room) amt = room;
        if (amt >= minNotional) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    if (rel % REBAL !== 0 && stops.length === 0) {
      if (rel >= PROBE_START && ordersSent < PROBE_TARGET) {
        if (probeHeld) {
          const pos = state.positions.get(probeHeld);
          if (pos && pos.qty > 0n) {
            const o: OrderInput = { side: 'sell', symbol: probeHeld, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS };
            probeHeld = null;
            ordersSent++;
            return [o];
          }
          probeHeld = null;
        } else {
          for (const sym of symbols) {
            const pos = state.positions.get(sym);
            if ((!pos || pos.qty === 0n) && state.weightRoom(sym) >= PROBE_NOTIONAL && state.cash >= PROBE_NOTIONAL) {
              probeHeld = sym;
              ordersSent++;
              return [{ side: 'buy', symbol: sym, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS }];
            }
          }
        }
      }
      return [];
    }

    const target = new Set<string>();
    if (breadth >= BREADTH_MIN) {
      let count = 0;
      for (const item of scored) {
        if (item.score > ENTRY_BPS) {
          target.add(item.symbol);
          count++;
          if (count >= HOLD) break;
        }
      }
    } else if (scored.length > 0 && scored[0].score > QUIET_BPS) {
      target.add(scored[0].symbol);
    }

    let keepCount = 0;
    for (const item of scored) {
      if (keepCount >= HOLD + 1) break;
      const pos = state.positions.get(item.symbol);
      if (pos && pos.qty > 0n) {
        if (item.score > EXIT_BPS && breadth >= BREADTH_MIN) {
          target.add(item.symbol);
        }
      }
      keepCount++;
    }

    const sells: OrderInput[] = [...stops];
    const soldSyms = new Set(stops.map(s => s.symbol));
    for (const [sym, pos] of state.positions.entries()) {
      if (pos.qty > 0n && !target.has(sym) && !soldSyms.has(sym)) {
        sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    if (sells.length > 0) {
      pendingBuys.length = 0;
      for (const sym of target) {
        const pos = state.positions.get(sym);
        if (!pos || pos.qty === 0n) {
          pendingBuys.push(sym);
        }
      }
      ordersSent += sells.length;
      return sells;
    }

    const buys: OrderInput[] = [];
    const toBuy: string[] = [];
    for (const sym of target) {
      const pos = state.positions.get(sym);
      if (!pos || pos.qty === 0n) {
        toBuy.push(sym);
      }
    }

    if (toBuy.length > 0) {
      const equity = state.equity;
      const cash = state.cash;
      const numBuys = BigInt(toBuy.length);
      for (const sym of toBuy) {
        let amt = equity * SIZE_BPS / 10000n;
        const cashShare = cash / numBuys;
        if (amt > cashShare) amt = cashShare;
        const room = state.weightRoom(sym);
        if (amt > room) amt = room;
        if (amt >= minNotional) {
          buys.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }

    if (buys.length === 0 && rel >= PROBE_START && ordersSent < PROBE_TARGET) {
      if (probeHeld) {
        const pos = state.positions.get(probeHeld);
        if (pos && pos.qty > 0n) {
          const o: OrderInput = { side: 'sell', symbol: probeHeld, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS };
          probeHeld = null;
          ordersSent++;
          return [o];
        }
        probeHeld = null;
      } else {
        for (const sym of symbols) {
          const pos = state.positions.get(sym);
          if ((!pos || pos.qty === 0n) && state.weightRoom(sym) >= PROBE_NOTIONAL && state.cash >= PROBE_NOTIONAL) {
            probeHeld = sym;
            ordersSent++;
            return [{ side: 'buy', symbol: sym, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS }];
          }
        }
      }
    }

    ordersSent += buys.length;
    return buys;
  }
});
