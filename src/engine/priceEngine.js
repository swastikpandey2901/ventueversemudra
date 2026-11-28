import { supabase } from '../supabase/client';

// ─── Price Engine ─────────────────────────────────────────────────────────────
// Runs every 30 seconds (or configurable) from the Admin panel.
// Formula:
//   netFlow = buyVolume - sellVolume (in Mudra Coins)
//   impact  = netFlow / (currentPrice * liquidityFactor)
//   jitter  = random ±0.2%  (base volatility)
//   newPrice = currentPrice × (1 + impact + jitter)
//   Min price = ₹1.00

const BASE_JITTER = 0.002; // ±0.2%
const MAX_HISTORY = 200;

const jitter = () => (Math.random() - 0.5) * 2 * BASE_JITTER;

export const runPriceCycle = async () => {
  try {
    // Call atomic, race-safe PostgreSQL RPC with 25s advisory cooldown lock
    const { data, error } = await supabase.rpc('execute_market_cycle');
    if (error) {
      console.error('Market cycle RPC error:', error);
      return false;
    }
    return data?.success || false;
  } catch (err) {
    console.error('Price cycle execution error:', err);
    return false;
  }
};

let isRunningCycle = false;

// ─── Autonomous Distributed Heartbeat (Always On) ──────────────────────────
export const runAutonomousCycleIfNeeded = async () => {
  if (isRunningCycle) return;
  try {
    isRunningCycle = true;
    await runPriceCycle();
  } catch (err) {
    console.error('Autonomous cycle error:', err);
  } finally {
    isRunningCycle = false;
  }
};

// ─── Commodity Cycle (Gold & Silver slow drift) ──────────────────────────────
export const runCommodityCycle = async () => {
  try {
    const { data: commodities, error } = await supabase.from('commodities').select('*');
    if (error || !commodities) return false;

    const now = Date.now();
    const updates = commodities.map(async (c) => {
      const curPrice = Number(c.current_price);
      // Gentle drift: ±0.15%
      const drift = (Math.random() - 0.48) * 0.003; // slight upward bias
      const newPrice = Math.max(10, parseFloat((curPrice * (1 + drift)).toFixed(2)));

      let history = Array.isArray(c.price_history) ? [...c.price_history] : [];
      history.push({ price: newPrice, timestamp: now });
      if (history.length > 100) history.splice(0, history.length - 100);

      return supabase
        .from('commodities')
        .update({
          previous_price: curPrice,
          current_price: newPrice,
          price_history: history,
          updated_at: new Date().toISOString(),
        })
        .eq('symbol', c.symbol);
    });

    await Promise.all(updates);
    return true;
  } catch (e) {
    console.error('Commodity cycle error:', e);
    return false;
  }
};

// ─── Mutual Fund Cycle (NAV fixed/steady growth) ─────────────────────────────
export const runMutualFundCycle = async () => {
  try {
    const { data: funds, error } = await supabase.from('mutual_funds').select('*');
    if (error || !funds) return false;

    const now = Date.now();
    const updates = funds.map(async (f) => {
      const curNav = Number(f.nav);
      const dailyRate = Number(f.daily_return_rate || 0.005);
      // Steady progress per 30s cycle
      const cycleGrowth = (dailyRate / 100) + (Math.random() - 0.45) * 0.0004;
      const newNav = Math.max(1, parseFloat((curNav * (1 + cycleGrowth)).toFixed(3)));

      let history = Array.isArray(f.price_history) ? [...f.price_history] : [];
      history.push({ price: newNav, timestamp: now });
      if (history.length > 100) history.splice(0, history.length - 100);

      return supabase
        .from('mutual_funds')
        .update({
          prev_nav: curNav,
          nav: newNav,
          price_history: history,
          updated_at: new Date().toISOString(),
        })
        .eq('id', f.id);
    });

    await Promise.all(updates);
    return true;
  } catch (e) {
    console.error('Mutual fund cycle error:', e);
    return false;
  }
};

// ─── Apply News Shock ─────────────────────────────────────────────────────────
export const scheduleNewsShock = async (tickers, shockPercent) => {
  const shockAt = Date.now() + 5 * 60 * 1000; // 5 minutes from now
  const updates = tickers.map(async (ticker) => {
    return supabase
      .from('stocks')
      .update({
        pending_shock: shockPercent,
        pending_shock_at: shockAt,
      })
      .eq('ticker', ticker);
  });
  await Promise.all(updates);
};

// ─── Seed Stocks ─────────────────────────────────────────────────────────────
export const seedStocks = async (companies) => {
  // 1. Cleanly remove old stocks so no obsolete company names linger
  await supabase.from('stocks').delete().neq('ticker', '___DUMMY___');

  const rows = companies.map((c) => ({
    ticker: c.ticker,
    name: c.name,
    short_name: c.shortName,
    sector: c.sector,
    category: c.category,
    start_price: c.startPrice,
    current_price: c.startPrice,
    previous_price: c.startPrice,
    liquidity_factor: c.liquidityFactor,
    price_history: Array.isArray(c.priceHistory) && c.priceHistory.length > 0
      ? c.priceHistory
      : [{ price: c.startPrice, timestamp: Date.now() }],
    pending_shock: null,
    pending_shock_at: null,
    buy_volume: 0,
    sell_volume: 0,
  }));

  const { error } = await supabase.from('stocks').upsert(rows, { onConflict: 'ticker' });
  if (error) {
    console.error('Error seeding stocks:', error);
    throw error;
  }
};

export const godSetStockPrice = async (ticker, newPrice) => {
  const cleanPrice = Math.max(1, parseFloat(Number(newPrice).toFixed(2)));
  if (isNaN(cleanPrice)) throw new Error('Please enter a valid target price.');

  const { data, error } = await supabase.rpc('admin_set_stock_price', {
    p_ticker: ticker,
    p_price: cleanPrice,
  });

  if (error) throw new Error(error.message || 'Failed to update stock price');
  return cleanPrice;
};

// Mode B: Move to Target (Dynamic AI Shift over specified duration or target time)
export const godMoveToTargetPrice = async (ticker, targetPrice, durationMinutesOrTime = 10) => {
  const cleanTarget = Math.max(1, parseFloat(Number(targetPrice).toFixed(2)));
  if (isNaN(cleanTarget)) throw new Error('Please enter a valid target price.');

  const now = Date.now();
  let targetTimestamp;

  if (typeof durationMinutesOrTime === 'string' && durationMinutesOrTime.includes(':')) {
    // Exact time string like "14:30" or "22:15"
    const [hh, mm] = durationMinutesOrTime.split(':').map(Number);
    const d = new Date();
    d.setHours(hh, mm, 0, 0);
    if (d.getTime() <= now) {
      d.setDate(d.getDate() + 1); // If time has passed today, assume tomorrow
    }
    targetTimestamp = d.getTime();
  } else {
    // Numeric minutes (or millisecond timestamp)
    const val = Number(durationMinutesOrTime);
    if (val > 1000000000000) {
      targetTimestamp = val;
    } else {
      const minutes = Math.max(1, isNaN(val) ? 10 : val);
      targetTimestamp = now + minutes * 60 * 1000;
    }
  }

  const { error } = await supabase
    .from('stocks')
    .update({
      pending_shock: cleanTarget,
      pending_shock_at: -targetTimestamp, // Negative timestamp stores target reach deadline!
      updated_at: new Date().toISOString(),
    })
    .eq('ticker', ticker);

  if (error) throw error;
  return { targetPrice: cleanTarget, targetTimestamp };
};

// Cancel AI Target Shift
export const godCancelTargetPrice = async (ticker) => {
  const { error } = await supabase
    .from('stocks')
    .update({
      pending_shock: null,
      pending_shock_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('ticker', ticker);

  if (error) throw error;
  return true;
};
