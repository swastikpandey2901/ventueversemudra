import { supabase } from './client';

const randId = () => Math.random().toString(36).substring(2, 7);

// ─── STOCKS ───────────────────────────────────────────────────────────────────
let cachedStocks = [];
const historyCache = new Map();

export const getCachedStocks = () => cachedStocks;

// On-demand fetch for a single stock's full candlestick history (cached for 30s)
export const getStockPriceHistory = async (ticker) => {
  if (!ticker) return [];
  const hit = historyCache.get(ticker);
  if (hit && Date.now() - hit.timestamp < 30000) {
    return hit.data;
  }

  const { data, error } = await supabase
    .from('stocks')
    .select('price_history')
    .eq('ticker', ticker)
    .single();

  if (error || !data) return hit?.data || [];
  const history = Array.isArray(data.price_history) ? data.price_history : [];
  historyCache.set(ticker, { data: history, timestamp: Date.now() });
  return history;
};

// Applies single-row market snapshot object ({ ticker -> { p, prev, s } }) to cachedStocks
const applySnapshotPrices = (snapshotPrices) => {
  if (!snapshotPrices || typeof snapshotPrices !== 'object') return cachedStocks;
  cachedStocks = cachedStocks.map((s) => {
    const p = snapshotPrices[s.ticker];
    if (!p) return s;
    return {
      ...s,
      currentPrice: Number(p.p ?? s.currentPrice),
      previousPrice: Number(p.prev ?? s.previousPrice),
      priceHistory: Array.isArray(p.s) ? p.s : s.priceHistory,
    };
  });
  return cachedStocks;
};

export const getStock = async (ticker) => {
  // Query metadata without heavy price_history
  const { data: s, error } = await supabase
    .from('stocks')
    .select('ticker, name, short_name, sector, category, start_price, liquidity_factor, current_price, previous_price, buy_volume, sell_volume, updated_at')
    .eq('ticker', ticker)
    .single();

  if (error || !s) return null;

  // Attempt to read latest market snapshot
  const { data: snapshot } = await supabase
    .from('market_snapshot')
    .select('prices')
    .eq('id', 1)
    .single();

  const p = snapshot?.prices?.[ticker];

  return {
    ticker: s.ticker,
    name: s.name,
    shortName: s.short_name,
    sector: s.sector,
    category: s.category,
    startPrice: Number(s.start_price),
    currentPrice: Number(p?.p ?? s.current_price ?? 0),
    previousPrice: Number(p?.prev ?? s.previous_price ?? 0),
    liquidityFactor: Number(s.liquidity_factor || 300000),
    priceHistory: Array.isArray(p?.s) ? p.s : [],
    buyVolume: Number(s.buy_volume || 0),
    sellVolume: Number(s.sell_volume || 0),
    updatedAt: s.updated_at,
  };
};

export const getAllStocks = async () => {
  // Ultra-light metadata query without heavy 200-candle price_history
  const { data: rawStocks, error: errStocks } = await supabase
    .from('stocks')
    .select('ticker, name, short_name, sector, category, start_price, liquidity_factor, current_price, previous_price, buy_volume, sell_volume, updated_at');

  if (errStocks || !rawStocks) return cachedStocks.length > 0 ? cachedStocks : [];

  // Fetch single-row market snapshot (id = 1)
  const { data: snapshot } = await supabase
    .from('market_snapshot')
    .select('prices, updated_at')
    .eq('id', 1)
    .single();

  const prices = snapshot?.prices || {};

  cachedStocks = rawStocks.map((s) => {
    const p = prices[s.ticker];
    return {
      ticker: s.ticker,
      name: s.name,
      shortName: s.short_name,
      sector: s.sector,
      category: s.category,
      startPrice: Number(s.start_price),
      currentPrice: Number(p?.p ?? s.current_price ?? 0),
      previousPrice: Number(p?.prev ?? s.previous_price ?? 0),
      liquidityFactor: Number(s.liquidity_factor || 300000),
      priceHistory: Array.isArray(p?.s) ? p.s : [],
      buyVolume: Number(s.buy_volume || 0),
      sellVolume: Number(s.sell_volume || 0),
      updatedAt: snapshot?.updated_at || s.updated_at,
    };
  });

  return cachedStocks;
};

export const subscribeStocks = (callback) => {
  if (cachedStocks.length > 0) {
    try {
      callback(cachedStocks);
    } catch (e) {
      console.error('Error invoking cached stocks callback:', e);
    }
  }

  getAllStocks().then((fresh) => {
    if (fresh && fresh.length > 0) callback(fresh);
  });

  // Fallback polling (every 10s if socket drops; pauses when tab hidden)
  let pollInterval = null;
  const startFallbackPolling = () => {
    if (pollInterval) return;
    pollInterval = setInterval(async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const { data } = await supabase.from('market_snapshot').select('prices').eq('id', 1).single();
      if (data?.prices) {
        const updated = applySnapshotPrices(data.prices);
        callback([...updated]);
      }
    }, 10000);
  };

  const stopFallbackPolling = () => {
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
  };

  // Realtime subscription: ONLY listens to single-row market_snapshot table (EXACTLY 1 message per tick!)
  const channel = supabase
    .channel(`snapshot-realtime-${randId()}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'market_snapshot', filter: 'id=eq.1' },
      (payload) => {
        if (payload.new?.prices) {
          const updated = applySnapshotPrices(payload.new.prices);
          callback([...updated]);
        }
      }
    )
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        stopFallbackPolling();
      } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR') {
        startFallbackPolling();
      }
    });

  // Re-fetch snapshot on tab focus if document was hidden
  const handleVisibility = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      supabase.from('market_snapshot').select('prices').eq('id', 1).single().then(({ data }) => {
        if (data?.prices) {
          const updated = applySnapshotPrices(data.prices);
          callback([...updated]);
        }
      });
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility);
  }

  return () => {
    stopFallbackPolling();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
    supabase.removeChannel(channel);
  };
};

export const subscribeStock = (ticker, callback) => {
  let cachedStock = cachedStocks.find(s => s.ticker === ticker) || null;
  if (cachedStock) callback(cachedStock);

  getStock(ticker).then((data) => {
    if (data) {
      cachedStock = data;
      callback(data);
    }
  });

  const channel = supabase
    .channel(`snapshot-single-${ticker}-${randId()}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'market_snapshot',
        filter: 'id=eq.1',
      },
      (payload) => {
        const p = payload.new?.prices?.[ticker];
        if (p) {
          cachedStock = {
            ...(cachedStock || {}),
            ticker,
            currentPrice: Number(p.p),
            previousPrice: Number(p.prev),
            priceHistory: Array.isArray(p.s) ? p.s : (cachedStock?.priceHistory || []),
          };
          callback(cachedStock);
        }
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

// ─── TRADES ───────────────────────────────────────────────────────────────────
const tradeMutexQueue = new Map();

const acquireTradeLock = async (userId) => {
  const key = String(userId);
  while (tradeMutexQueue.has(key)) {
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
  tradeMutexQueue.set(key, true);
};

const releaseTradeLock = (userId) => {
  tradeMutexQueue.delete(String(userId));
};

export const placeTrade = async ({
  ticker,
  type,
  quantity,
  requestId,
}) => {
  const cleanQty = Math.max(1, Math.floor(Number(quantity) || 1));
  const reqId =
    requestId ||
    (typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`);

  // Atomic PostgreSQL RPC: validation, FOR UPDATE balance/holding locks, price lookup, and logging
  const { data, error } = await supabase.rpc('execute_trade', {
    p_ticker: ticker,
    p_type: type,
    p_quantity: cleanQty,
    p_request_id: reqId,
  });

  if (error) {
    throw new Error(error.message || 'Trade execution failed on server.');
  }

  if (!data || data.success === false) {
    throw new Error(data?.error || 'Trade rejected by server.');
  }

  return data;
};

// ─── ADMIN FUND MANAGEMENT ────────────────────────────────────────────────────
export const adminUpdateUserCash = async (userId, newCashAmount) => {
  const cleanAmount = Number(newCashAmount);
  if (isNaN(cleanAmount) || cleanAmount < 0) {
    throw new Error('Please enter a valid cash amount (0 or greater).');
  }

  const { data, error } = await supabase.rpc('admin_update_user_cash', {
    p_user_id: userId,
    p_cash: cleanAmount,
  });

  if (error) throw error;
  return data;
};

export const adminResetUserPortfolio = async (userId, targetCash = 200000) => {
  const cleanAmount = Number(targetCash);
  if (isNaN(cleanAmount) || cleanAmount < 0) {
    throw new Error('Please enter a valid cash amount (0 or greater).');
  }

  const { data, error } = await supabase.rpc('admin_reset_user_portfolio', {
    p_user_id: userId,
    p_target_cash: cleanAmount,
  });

  if (error) throw error;
  return data;
};

// ─── ADMIN LEADERBOARD MODERATION & USER PURGE ───────────────────────────────
export const adminToggleLeaderboardVisibility = async (userId, hide) => {
  const { data, error } = await supabase.rpc('admin_toggle_leaderboard_visibility', {
    p_user_id: userId,
    p_hide: Boolean(hide),
  });

  if (error) {
    console.error('adminToggleLeaderboardVisibility error:', error);
    // Direct fallback if RPC fails or not deployed
    const { error: directErr } = await supabase
      .from('profiles')
      .update({ is_hidden_from_leaderboard: Boolean(hide), updated_at: new Date().toISOString() })
      .eq('id', userId);
    if (directErr) throw directErr;
    return { success: true, is_hidden: Boolean(hide) };
  }
  return data;
};

export const adminToggleForceLoss = async (userId, forceLoss) => {
  const { data, error } = await supabase.rpc('admin_toggle_force_loss', {
    p_user_id: userId,
    p_force_loss: Boolean(forceLoss),
  });
  if (error) throw error;
  return data;
};

export const adminDelistStock = async (ticker) => {
  const { data, error } = await supabase.rpc('admin_delist_stock', {
    p_ticker: String(ticker || '').trim().toUpperCase(),
  });
  if (error) throw error;
  return data;
};

export const adminGetForceLossIds = async () => {
  const { data, error } = await supabase.rpc('admin_get_force_loss_ids');
  if (error || !Array.isArray(data)) return [];
  return data;
};

export const adminDeleteUser = async (userId) => {
  const { data, error } = await supabase.rpc('admin_delete_user', {
    p_user_id: userId,
  });

  if (error) {
    console.error('adminDeleteUser RPC error:', error);
    // Direct cascading fallback
    await supabase.from('trades').delete().eq('user_id', userId);
    await supabase.from('holdings').delete().eq('user_id', userId);
    await supabase.from('savings').delete().eq('user_id', userId);
    await supabase.from('commodity_holdings').delete().eq('user_id', userId);
    await supabase.from('mf_holdings').delete().eq('user_id', userId);
    const { error: profErr } = await supabase.from('profiles').delete().eq('id', userId);
    if (profErr) throw profErr;
    return { success: true, user_id: userId };
  }
  return data;
};

// ─── ADMIN AI BLACK SWAN MARKET CRASH ─────────────────────────────────────────
export const adminTriggerMarketCrash = async ({
  headline = '',
  body = '',
  stockDropPct = 15.0,
  commodityDropPct = 8.0,
  fundDropPct = 6.0,
  recoveryTicks = 20,
}) => {
  const cleanHeadline = String(headline || '').trim();

  const { data, error } = await supabase.rpc('admin_trigger_market_crash', {
    p_headline: cleanHeadline,
    p_body: cleanHeadline ? (body || 'Emergency economic broadcast: mass institutional sell-offs trigger an aggressive market-wide correction.') : '',
    p_stock_drop_pct: Number(stockDropPct) || 15.0,
    p_commodity_drop_pct: Number(commodityDropPct) || 8.0,
    p_fund_drop_pct: Number(fundDropPct) || 6.0,
    p_recovery_ticks: Number(recoveryTicks) || 20,
  });

  if (error) {
    console.error('adminTriggerMarketCrash error:', error);
    throw error;
  }
  return data;
};

// ─── ADMIN AI BULLISH MARKET BOOM ────────────────────────────────────────────
export const adminTriggerMarketBoom = async ({
  headline = '',
  body = '',
  stockGainPct = 25.0,
  commodityGainPct = 10.0,
  fundGainPct = 8.0,
  durationMinutes = 0,
}) => {
  const cleanHeadline = String(headline || '').trim();

  const { data, error } = await supabase.rpc('admin_trigger_market_boom', {
    p_headline: cleanHeadline,
    p_body: cleanHeadline ? (body || 'Historic economic stimulus and surging institutional inflows ignite a broad bull rally across equities, metals, and funds.') : '',
    p_stock_gain_pct: Number(stockGainPct) || 25.0,
    p_commodity_gain_pct: Number(commodityGainPct) || 10.0,
    p_fund_gain_pct: Number(fundGainPct) || 8.0,
    p_duration_minutes: Math.max(0, parseInt(durationMinutes, 10) || 0),
  });

  if (error) {
    console.error('adminTriggerMarketBoom error:', error);
    throw error;
  }
  return data;
};

// ─── HOLDINGS ─────────────────────────────────────────────────────────────────
export const getUserHoldings = async (userId) => {
  const { data, error } = await supabase
    .from('holdings')
    .select('*')
    .eq('user_id', userId)
    .gt('quantity', 0);

  if (error) return [];
  return data.map((h) => ({
    ticker: h.ticker,
    quantity: h.quantity,
    avgPrice: Number(h.avg_price),
  }));
};

export const subscribeHoldings = (userId, callback) => {
  getUserHoldings(userId).then(callback);

  const handleRefresh = () => {
    getUserHoldings(userId).then(callback);
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('mudra-trade-executed', handleRefresh);
    window.addEventListener('focus', handleRefresh);
  }

  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('mudra-trade-executed', handleRefresh);
      window.removeEventListener('focus', handleRefresh);
    }
  };
};

export const isOfficialParticipant = (participantId, name = '', email = '') => {
  if (participantId) {
    const match = String(participantId).trim().toUpperCase().match(/^MUDRA(\d{1,3})$/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num >= 1 && num <= 200) return true;
    }
  }
  if (email) {
    const match = String(email).trim().toLowerCase().match(/^mudra(\d{1,3})@/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num >= 1 && num <= 200) return true;
    }
  }
  if (name) {
    const match = String(name).trim().toUpperCase().match(/MUDRA(\d{1,3})/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num >= 1 && num <= 200) return true;
    }
  }
  return false;
};

export const isTesterParticipant = (participantId, name = '', email = '') => {
  if (participantId) {
    const match = String(participantId).trim().toUpperCase().match(/^TRIAL(\d{1,3})$/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num >= 1 && num <= 50) return true;
    }
  }
  if (email) {
    const match = String(email).trim().toLowerCase().match(/^trial(\d{1,3})@/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num >= 1 && num <= 50) return true;
    }
  }
  if (name) {
    const match = String(name).trim().toUpperCase().match(/TRIAL(\d{1,3})/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num >= 1 && num <= 50) return true;
    }
  }
  return false;
};

// ─── LEADERBOARD ─────────────────────────────────────────────────────────────
export const getLeaderboard = async () => {
  const { data, error } = await supabase.rpc('get_public_leaderboard');
  if (error || !data) {
    console.error('Leaderboard RPC error:', error);
    return [];
  }
  return data
    .filter((item) => {
      const pid = String(item.participant_id || '').toUpperCase().trim();
      return pid.startsWith('MUDRA') && !pid.startsWith('TRIAL');
    })
    .map((item, idx) => ({
      uid: item.participant_id,
      name: item.name,
      participantId: item.participant_id,
      totalValue: Number(item.net_worth || 0),
      rank: idx + 1,
      officialRank: idx + 1,
      isOfficial: true,
    }));
};

// ─── USER PROFILE & ADMIN INSPECTION APIS ────────────────────────────────────
export const updateUserName = async (userId, newName) => {
  const cleanName = String(newName || '').trim();
  if (!cleanName) throw new Error('Name cannot be empty.');
  if (cleanName.length < 2) throw new Error('Name must be at least 2 characters.');

  // Try secure RPC first
  const { error: rpcError } = await supabase.rpc('update_user_name', {
    p_name: cleanName,
  });

  if (rpcError) {
    // Fallback to direct column update
    const { error } = await supabase
      .from('profiles')
      .update({ name: cleanName, updated_at: new Date().toISOString() })
      .eq('id', userId);

    if (error) throw error;
  }

  try {
    await supabase.auth.updateUser({
      data: { name: cleanName },
    });
  } catch {
    // Non-fatal if auth metadata update fails
  }

  return cleanName;
};

export const getUserTradeHistory = async (userId) => {
  const { data, error } = await supabase
    .from('trades')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(100);

  if (error) return [];
  return data;
};

// Get user's trades for a specific stock ticker (for chart buy/sell markers)
export const getUserTradesForTicker = async (userId, ticker) => {
  const { data, error } = await supabase
    .from('trades')
    .select('type, price, quantity, total_value, created_at')
    .eq('user_id', userId)
    .eq('ticker', ticker)
    .order('created_at', { ascending: true });

  if (error) return [];
  return data.map((t) => ({
    type: t.type,
    price: Number(t.price),
    quantity: Number(t.quantity),
    totalValue: Number(t.total_value),
    timestamp: new Date(t.created_at).getTime(),
  }));
};

const isUuid = (val) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);

export const getUserDetailedPortfolio = async (userIdOrPid) => {
  if (!userIdOrPid) throw new Error('User ID is required');

  let userId = userIdOrPid;
  let adminUserFallback = null;
  if (!isUuid(userId)) {
    const allUsers = await getAllUsers();
    const targetPid = String(userIdOrPid).trim().toUpperCase();
    const match = allUsers.find(
      (u) => (u.participantId || '').trim().toUpperCase() === targetPid || u.uid === userIdOrPid
    );
    if (match?.uid) {
      userId = match.uid;
      adminUserFallback = match;
    } else {
      const { data: resolved, error: resErr } = await supabase
        .from('profiles')
        .select('id')
        .eq('participant_id', userIdOrPid)
        .maybeSingle();
      if (resErr || !resolved?.id) {
        throw new Error(`Could not resolve user UUID for "${userIdOrPid}"`);
      }
      userId = resolved.id;
    }
  }

  const fetchProfileSafe = async () => {
    const res = await supabase
      .from('profiles')
      .select('id, name, email, participant_id, role, cash, is_hidden_from_leaderboard, force_loss, created_at')
      .eq('id', userId)
      .single();
    if (res.error && (res.error.message?.includes('is_hidden_from_leaderboard') || res.error.message?.includes('force_loss'))) {
      return supabase
        .from('profiles')
        .select('id, name, email, participant_id, role, cash, created_at')
        .eq('id', userId)
        .single();
    }
    if ((res.error || !res.data) && adminUserFallback) {
      return {
        data: {
          id: adminUserFallback.uid,
          name: adminUserFallback.name,
          email: adminUserFallback.email,
          participant_id: adminUserFallback.participantId,
          role: adminUserFallback.role,
          cash: adminUserFallback.cash,
          is_hidden_from_leaderboard: adminUserFallback.isHiddenFromLeaderboard,
        },
        error: null,
      };
    }
    return res;
  };

  const [
    profileRes,
    holdingsRes,
    stocksRes,
    savingsRes,
    commoditiesRes,
    comHoldingsRes,
    mutualFundsRes,
    mfHoldingsRes,
    tradesRes,
    forceLossIds,
  ] = await Promise.all([
    fetchProfileSafe(),
    supabase.from('holdings').select('id, ticker, quantity, avg_price').eq('user_id', userId).gt('quantity', 0),
    (async () => {
      const p = await supabase.from('stock_prices').select('ticker, current_price');
      if (p.data && p.data.length > 0) return p;
      return supabase.from('stocks').select('ticker, current_price');
    })(),
    supabase.from('savings').select('*').eq('user_id', userId),
    supabase.from('commodities').select('*'),
    supabase.from('commodity_holdings').select('*').eq('user_id', userId).gt('quantity', 0),
    supabase.from('mutual_funds').select('*'),
    supabase.from('mf_holdings').select('*').eq('user_id', userId).gt('units', 0),
    supabase.from('trades').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(100),
    adminGetForceLossIds().catch(() => []),
  ]);

  const profile = profileRes.data || {};
  const stocks = stocksRes.data || [];
  const stockMap = {};
  stocks.forEach((s) => {
    stockMap[s.ticker] = s;
  });

  const rawHoldings = holdingsRes.data || [];
  const stockHoldings = rawHoldings.map((h) => {
    const stock = stockMap[h.ticker];
    const currentPrice = Number(stock?.current_price || 0);
    const quantity = Number(h.quantity || 0);
    const avgPrice = Number(h.avg_price || 0);
    const currentValue = currentPrice * quantity;
    const costBasis = avgPrice * quantity;
    const pnl = currentValue - costBasis;
    const pnlPct = costBasis > 0 ? (pnl / costBasis) * 100 : 0;
    return {
      ticker: h.ticker,
      name: stock?.name || h.ticker,
      quantity,
      avgPrice,
      currentPrice,
      currentValue,
      costBasis,
      pnl,
      pnlPct,
    };
  });

  const commodities = commoditiesRes.data || [];
  const comMap = {};
  commodities.forEach((c) => {
    comMap[c.symbol] = c;
  });

  const rawComHoldings = comHoldingsRes.data || [];
  const commodityHoldings = rawComHoldings.map((ch) => {
    const com = comMap[ch.symbol];
    const currentPrice = Number(com?.current_price || 0);
    const quantity = Number(ch.quantity || 0);
    const avgPrice = Number(ch.avg_buy_price || 0);
    const currentValue = currentPrice * quantity;
    const costBasis = avgPrice * quantity;
    const pnl = currentValue - costBasis;
    return {
      symbol: ch.symbol,
      name: com?.name || ch.symbol,
      unit: com?.unit || 'g',
      quantity,
      avgPrice,
      currentPrice,
      currentValue,
      costBasis,
      pnl,
    };
  });

  const mutualFunds = mutualFundsRes.data || [];
  const mfMap = {};
  mutualFunds.forEach((m) => {
    mfMap[m.id] = m;
  });

  const rawMfHoldings = mfHoldingsRes.data || [];
  const mutualFundHoldings = rawMfHoldings.map((mh) => {
    const fund = mfMap[mh.fund_id];
    const nav = Number(fund?.nav || 0);
    const units = Number(mh.units || 0);
    const avgNav = Number(mh.avg_nav || 0);
    const currentValue = nav * units;
    const costBasis = avgNav * units;
    const pnl = currentValue - costBasis;
    return {
      fundId: mh.fund_id,
      name: fund?.name || mh.fund_id,
      category: fund?.category || 'Equity',
      units,
      avgNav,
      currentNav: nav,
      currentValue,
      costBasis,
      pnl,
    };
  });

  const savings = (savingsRes.data || []).map((s) => ({
    id: s.id,
    type: s.type,
    amount: Number(s.amount || 0),
    interestRate: Number(s.interest_rate || 0),
    termMonths: Number(s.term_months || 0),
    startDate: s.start_date,
    maturityDate: s.maturity_date,
    status: s.status,
    totalAtMaturity: Number(s.total_at_maturity || s.amount || 0),
  }));

  const cash = Number(profile.cash || 0);
  const totalStocks = stockHoldings.reduce((sum, h) => sum + h.currentValue, 0);
  const totalSavings = savings.reduce((sum, s) => sum + s.amount, 0);
  const totalCommodities = commodityHoldings.reduce((sum, c) => sum + c.currentValue, 0);
  const totalMFs = mutualFundHoldings.reduce((sum, m) => sum + m.currentValue, 0);
  const totalNetWorth = cash + totalStocks + totalSavings + totalCommodities + totalMFs;
  const initialCapital = profile.role === 'admin' ? 99900000000 : 200000;
  const netPnl = totalNetWorth - initialCapital;

  return {
    profile: {
      id: profile.id,
      name: profile.name,
      email: profile.email,
      participantId: profile.participant_id,
      role: profile.role,
      isHiddenFromLeaderboard: Boolean(profile.is_hidden_from_leaderboard),
      forceLoss: Boolean(profile.force_loss) || (Array.isArray(forceLossIds) && forceLossIds.includes(userId)),
      createdAt: profile.created_at,
    },
    valuation: {
      cash,
      totalStocks,
      totalSavings,
      totalCommodities,
      totalMFs,
      totalNetWorth,
      netPnl,
      netPnlPct: initialCapital > 0 ? (netPnl / initialCapital) * 100 : 0,
    },
    holdings: {
      stocks: stockHoldings,
      savings,
      commodities: commodityHoldings,
      mutualFunds: mutualFundHoldings,
    },
    trades: tradesRes.data || [],
  };
};

export const subscribeLeaderboard = (callback) => {
  getLeaderboard().then(callback);

  // Poll every 25s, pausing when tab is hidden (saves bandwidth)
  const interval = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    getLeaderboard().then(callback);
  }, 25000);

  const handleVisibility = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      getLeaderboard().then(callback);
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility);
  }

  return () => {
    clearInterval(interval);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
  };
};

// ─── NEWS ─────────────────────────────────────────────────────────────────────
export const getAllNews = async () => {
  const { data, error } = await supabase
    .from('news')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(30);

  if (error) return [];
  return data.map(normalizeNews);
};

export const subscribeNews = (callback) => {
  getAllNews().then(callback);

  const channel = supabase
    .channel(`news-realtime-${randId()}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'news' },
      () => {
        getAllNews().then(callback);
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

export const publishNews = async (newsData) => {
  // 1. Try secure RPC that handles both news insertion and stock shocks atomically
  const { data: rpcData, error: rpcErr } = await supabase.rpc('publish_autonomous_news', {
    p_headline: newsData.headline,
    p_body: newsData.body || '',
    p_tickers: newsData.tickers || [],
    p_sentiment: newsData.sentiment || 'neutral',
    p_shock_percent: Number(newsData.shockPercent || 0),
    p_ai_reasoning: newsData.aiReasoning || '',
    p_engine: newsData.engine || 'manual',
    p_applied_at: newsData.appliedAt ? Number(newsData.appliedAt) : null,
  });

  if (!rpcErr) {
    return rpcData;
  }

  // Fallback to direct table insert
  const { data, error } = await supabase.from('news').insert({
    headline: newsData.headline,
    body: newsData.body || '',
    tickers: newsData.tickers || [],
    sentiment: newsData.sentiment || 'neutral',
    shock_percent: newsData.shockPercent || 0,
    ai_reasoning: newsData.aiReasoning || '',
    engine: newsData.engine || 'manual',
    status: 'pending',
    applied_at: newsData.appliedAt,
  });
  if (error) throw error;
  return data;
};

export const deleteNews = async (id, clearPendingShock = true) => {
  if (clearPendingShock) {
    try {
      const { data: newsItem } = await supabase.from('news').select('*').eq('id', id).single();
      if (newsItem?.tickers && Array.isArray(newsItem.tickers) && newsItem.tickers.length > 0) {
        const now = Date.now();
        for (const ticker of newsItem.tickers) {
          const { data: st } = await supabase.from('stocks').select('pending_shock_at').eq('ticker', ticker).single();
          // If stock has an unexecuted news shock (> 1) in the future, cancel it
          if (st && Number(st.pending_shock_at) > now) {
            await supabase.from('stocks').update({
              pending_shock: null,
              pending_shock_at: null,
            }).eq('ticker', ticker);
          }
        }
      }
    } catch (e) {
      console.warn('Could not clear pending shock for deleted news:', e);
    }
  }

  const { error } = await supabase.from('news').delete().eq('id', id);
  if (error) throw error;
  return true;
};

const normalizeNews = (n) => ({
  id: n.id,
  headline: n.headline,
  body: n.body,
  tickers: n.tickers || [],
  sentiment: n.sentiment,
  shockPercent: Number(n.shock_percent),
  aiReasoning: n.ai_reasoning,
  engine: n.engine,
  status: n.status,
  appliedAt: n.applied_at,
  publishedAt: n.created_at ? { toMillis: () => new Date(n.created_at).getTime() } : null,
});

// ─── EVENT CONFIG ─────────────────────────────────────────────────────────────
const getIstHHMM = () => {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const h = parts.find((p) => p.type === 'hour')?.value || '00';
    const m = parts.find((p) => p.type === 'minute')?.value || '00';
    return `${h}:${m}`;
  } catch {
    return null;
  }
};

export const computeMarketIsOpen = (cfg) => {
  if (!cfg) return false;
  if (cfg.isActive === false || cfg.isPaused === true) return false;

  const auto = cfg.autoSchedule !== false;
  if (auto) {
    const now = Date.now();
    if (cfg.startDate) {
      const startMs = new Date(cfg.startDate).getTime();
      if (!isNaN(startMs) && now < startMs) return false;
    }
    if (cfg.endDate) {
      const endMs = new Date(cfg.endDate).getTime();
      if (!isNaN(endMs) && now > endMs) return false;
    }

    // Daily Scheduled Close Window (IST)
    const cs = (cfg.closeStartTime || '').trim().slice(0, 5);
    const ce = (cfg.closeEndTime || '').trim().slice(0, 5);
    if (cs && ce && cs !== ce) {
      const cur = getIstHHMM();
      if (cur) {
        if (cs < ce) {
          if (cur >= cs && cur < ce) return false;
        } else {
          if (cur >= cs || cur < ce) return false;
        }
      }
    }
  }
  return true;
};

const formatEventConfig = (data) => {
  const base = {
    startDate: data.start_date,
    endDate: data.end_date,
    isActive: data.is_active,
    isPaused: data.is_paused,
    autoSchedule: data.auto_schedule !== false,
    closeStartTime: data.close_start_time ? String(data.close_start_time).slice(0, 5) : '',
    closeEndTime: data.close_end_time ? String(data.close_end_time).slice(0, 5) : '',
  };
  return { ...base, isOpen: computeMarketIsOpen(base) };
};

export const subscribeEvent = (callback) => {
  const fetchEvent = () => {
    supabase
      .from('event_config')
      .select('*')
      .eq('id', 'main')
      .single()
      .then(({ data }) => {
        if (data) {
          callback(formatEventConfig(data));
        }
      });
  };

  fetchEvent();

  const channel = supabase
    .channel(`event-config-${randId()}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'event_config',
        filter: 'id=eq.main',
      },
      (payload) => {
        if (payload.new) {
          callback(formatEventConfig(payload.new));
        }
      }
    )
    .subscribe();

  // Poll every 5s so manual ON/OFF & scheduled close windows sync across all open tabs
  const timer = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    fetchEvent();
  }, 5000);

  return () => {
    clearInterval(timer);
    supabase.removeChannel(channel);
  };
};

export const adminToggleMarketPower = async (open) => {
  const { data, error } = await supabase.rpc('admin_toggle_market_power', {
    p_open: Boolean(open),
  });
  if (error) throw error;
  return data;
};

export const adminSetMarketEventConfig = async ({
  isActive = true,
  isPaused = false,
  startDate = null,
  endDate = null,
  autoSchedule = true,
  closeStartTime = null,
  closeEndTime = null,
}) => {
  const { data, error } = await supabase.rpc('admin_set_market_status', {
    p_is_active: Boolean(isActive),
    p_is_paused: Boolean(isPaused),
    p_start_date: startDate || null,
    p_end_date: endDate || null,
    p_auto_schedule: Boolean(autoSchedule),
    p_close_start_time: closeStartTime || null,
    p_close_end_time: closeEndTime || null,
  });
  if (error) throw error;
  return data;
};

// ─── TRADES FEED ──────────────────────────────────────────────────────────────
export const subscribeRecentTrades = (callback) => {
  const fetchTrades = async () => {
    const { data } = await supabase
      .from('trades')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(30);

    if (data) {
      callback(
        data.map((t) => ({
          id: t.id,
          userName: t.user_name,
          ticker: t.ticker,
          type: t.type,
          quantity: t.quantity,
          price: Number(t.price),
          totalValue: Number(t.total_value),
          timestamp: { toDate: () => new Date(t.created_at) },
        }))
      );
    }
  };

  fetchTrades();

  const handleRefresh = () => {
    fetchTrades();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('mudra-trade-executed', handleRefresh);
    window.addEventListener('focus', handleRefresh);
  }

  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('mudra-trade-executed', handleRefresh);
      window.removeEventListener('focus', handleRefresh);
    }
  };
};

// ─── ADMIN: ALL USERS ─────────────────────────────────────────────────────────
export const getAllUsers = async () => {
  const { data, error } = await supabase.rpc('admin_get_all_users');
  if (error || !data) {
    // Graceful fallback to direct query if RPC not yet deployed
    const { data: raw } = await supabase.from('profiles').select('*').order('created_at', { ascending: false });
    if (!raw) return [];
    return raw.map(u => ({
      uid: u.id,
      name: u.name,
      email: u.email,
      participantId: u.participant_id,
      cash: Number(u.cash || 0),
      role: u.role,
      isHiddenFromLeaderboard: Boolean(u.is_hidden_from_leaderboard),
    }));
  }
  return data.map((u) => ({
    uid: u.id,
    name: u.name,
    email: u.email,
    participantId: u.participant_id,
    cash: Number(u.cash || 0),
    role: u.role,
    isHiddenFromLeaderboard: Boolean(u.is_hidden_from_leaderboard),
  }));
};

// ─── SAVINGS ACCOUNT ────────────────────────────────────────────────────────
export const getUserSavings = async (userId) => {
  const { data, error } = await supabase
    .from('savings')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });

  if (error) return [];
  const now = Date.now();
  return data.map((s) => {
    const maturesAtMs = new Date(s.matures_at).getTime();
    const isMatured = now >= maturesAtMs;
    return {
      id: s.id,
      userId: s.user_id,
      amount: Number(s.amount),
      rate: Number(s.rate),
      depositedAt: s.deposited_at,
      maturesAt: s.matures_at,
      status: s.status === 'active' && isMatured ? 'matured' : s.status,
      payout: Number(s.payout || (Number(s.amount) * (1 + Number(s.rate)))),
    };
  });
};

export const subscribeSavings = (userId, callback) => {
  getUserSavings(userId).then(callback);

  const channel = supabase
    .channel(`savings-${userId}-${randId()}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'savings',
        filter: `user_id=eq.${userId}`,
      },
      () => {
        getUserSavings(userId).then(callback);
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

export const depositSavings = async ({
  userId,
  amount,
  durationDays = 3,
  durationMinutes = null,
  rate = 0.05,
}) => {
  const depAmount = parseFloat(amount);
  if (isNaN(depAmount) || depAmount <= 0) throw new Error('Invalid deposit amount');

  const mins = durationMinutes || Math.round(durationDays * 24 * 60);

  // Try secure RPC first
  const { data: rpcData, error: rpcErr } = await supabase.rpc('execute_deposit_savings', {
    p_amount: depAmount,
    p_duration_minutes: mins,
    p_rate: parseFloat(rate),
  });

  if (!rpcErr) {
    window.dispatchEvent(new CustomEvent('mudra-trade-executed'));
    return true;
  }

  // 1. Check Cash
  const { data: profile, error: pErr } = await supabase
    .from('profiles')
    .select('cash')
    .eq('id', userId)
    .single();

  if (pErr || !profile) throw new Error('User profile not found');
  const currentCash = Number(profile.cash || 0);
  if (currentCash < depAmount) throw new Error('Insufficient Mudra Coins for deposit');

  // 2. Deduct Cash
  const { error: updErr } = await supabase
    .from('profiles')
    .update({ cash: currentCash - depAmount })
    .eq('id', userId);
  if (updErr) throw updErr;

  // 3. Create Savings Row
  const now = new Date();
  const durationMs = durationMinutes
    ? durationMinutes * 60 * 1000
    : durationDays * 24 * 60 * 60 * 1000;
  const maturesAt = new Date(now.getTime() + durationMs);
  const payout = depAmount * (1 + rate);

  const { error: insErr } = await supabase.from('savings').insert({
    user_id: userId,
    amount: depAmount,
    rate,
    deposited_at: now.toISOString(),
    matures_at: maturesAt.toISOString(),
    status: 'active',
    payout,
  });

  if (insErr) throw insErr;
  return true;
};

export const withdrawSavings = async ({ userId, savingsId }) => {
  // Try secure RPC first
  const { data: rpcData, error: rpcErr } = await supabase.rpc('execute_withdraw_savings', {
    p_savings_id: savingsId,
  });

  if (!rpcErr) {
    window.dispatchEvent(new CustomEvent('mudra-trade-executed'));
    return Number(rpcData?.payout || 0);
  }

  const { data: deposit, error: dErr } = await supabase
    .from('savings')
    .select('*')
    .eq('id', savingsId)
    .eq('user_id', userId)
    .single();

  if (dErr || !deposit) throw new Error('Deposit not found');
  if (deposit.status === 'withdrawn') throw new Error('Deposit already withdrawn');

  const now = Date.now();
  const maturesAtMs = new Date(deposit.matures_at).getTime();
  if (now < maturesAtMs && deposit.status !== 'matured') {
    throw new Error('Deposit has not matured yet! Lock period active.');
  }

  const payout = Number(deposit.payout || (Number(deposit.amount) * (1 + Number(deposit.rate))));

  // 1. Update savings status
  const { error: sUpdErr } = await supabase
    .from('savings')
    .update({ status: 'withdrawn' })
    .eq('id', savingsId);
  if (sUpdErr) throw sUpdErr;

  // 2. Credit cash to profile
  const { data: profile } = await supabase
    .from('profiles')
    .select('cash')
    .eq('id', userId)
    .single();
  const currentCash = Number(profile?.cash || 0);

  const { error: pUpdErr } = await supabase
    .from('profiles')
    .update({ cash: currentCash + payout })
    .eq('id', userId);
  if (pUpdErr) throw pUpdErr;

  return payout;
};

// Auto-process matured savings for a single user (returns money directly to cash wallet)
export const autoProcessMaturedSavings = async (userId) => {
  if (!userId) return [];
  try {
    const { data: deposits, error } = await supabase
      .from('savings')
      .select('*')
      .eq('user_id', userId)
      .neq('status', 'withdrawn');

    if (error || !deposits || deposits.length === 0) return [];

    const now = Date.now();
    const matured = deposits.filter((d) => {
      const maturesAtMs = new Date(d.matures_at).getTime();
      return now >= maturesAtMs;
    });

    if (matured.length === 0) return [];

    const paidOut = [];
    for (const dep of matured) {
      try {
        const payout = await withdrawSavings({ userId, savingsId: dep.id });
        paidOut.push({ id: dep.id, amount: dep.amount, payout });
      } catch (wErr) {
        console.error('Error auto-paying deposit:', dep.id, wErr);
      }
    }

    if (paidOut.length > 0) {
      window.dispatchEvent(new CustomEvent('mudra-savings-autopaid', { detail: { paidOut } }));
    }

    return paidOut;
  } catch (err) {
    console.error('Auto process matured savings error:', err);
    return [];
  }
};

// Global sweep of all matured savings across all users
export const sweepAllMaturedSavings = async () => {
  try {
    const nowIso = new Date().toISOString();
    const { data: matured, error } = await supabase
      .from('savings')
      .select('*')
      .neq('status', 'withdrawn')
      .lte('matures_at', nowIso);

    if (error || !matured || matured.length === 0) return 0;

    let count = 0;
    for (const dep of matured) {
      try {
        await withdrawSavings({ userId: dep.user_id, savingsId: dep.id });
        count++;
      } catch (err) {
        console.error('Error sweeping matured saving:', dep.id, err);
      }
    }
    return count;
  } catch (e) {
    return 0;
  }
};

// ─── COMMODITIES (GOLD & SILVER) ───────────────────────────────────────────
export const getCommodities = async () => {
  const { data, error } = await supabase.from('commodities').select('*');
  if (error || !data) return [];
  return data.map((c) => ({
    symbol: c.symbol,
    name: c.name,
    currentPrice: Number(c.current_price),
    previousPrice: Number(c.previous_price || c.current_price),
    priceHistory: Array.isArray(c.price_history) ? c.price_history : [],
  }));
};

export const subscribeCommodities = (callback) => {
  getCommodities().then(callback);

  const channel = supabase
    .channel(`commodities-realtime-${randId()}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'commodities' },
      () => {
        getCommodities().then(callback);
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

export const getUserCommodityHoldings = async (userId) => {
  const { data, error } = await supabase
    .from('commodity_holdings')
    .select('*')
    .eq('user_id', userId)
    .gt('quantity', 0);

  if (error || !data) return [];
  return data.map((ch) => ({
    symbol: ch.symbol,
    quantity: Number(ch.quantity),
    avgPrice: Number(ch.avg_price),
  }));
};

export const subscribeCommodityHoldings = (userId, callback) => {
  getUserCommodityHoldings(userId).then(callback);

  const channel = supabase
    .channel(`com-holdings-${userId}-${randId()}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'commodity_holdings',
        filter: `user_id=eq.${userId}`,
      },
      () => {
        getUserCommodityHoldings(userId).then(callback);
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

export const tradeCommodity = async ({
  userId,
  userName,
  symbol,
  type,
  quantity,
  price,
}) => {
  const qty = parseFloat(quantity);
  const p = parseFloat(price);
  if (isNaN(qty) || qty <= 0) throw new Error('Invalid quantity');

  // Try secure RPC first
  const { data: rpcData, error: rpcErr } = await supabase.rpc('execute_commodity_trade', {
    p_symbol: symbol,
    p_type: type,
    p_quantity: qty,
  });

  if (!rpcErr) {
    window.dispatchEvent(new CustomEvent('mudra-trade-executed'));
    return rpcData;
  }

  const totalValue = qty * p;

  // 1. Profile cash check
  const { data: profile } = await supabase
    .from('profiles')
    .select('cash')
    .eq('id', userId)
    .single();
  const currentCash = Number(profile?.cash || 0);

  // 2. Existing holding check
  const { data: existing } = await supabase
    .from('commodity_holdings')
    .select('*')
    .eq('user_id', userId)
    .eq('symbol', symbol)
    .single();

  if (type === 'buy') {
    if (currentCash < totalValue) throw new Error('Insufficient Mudra Coins');
    // Deduct cash
    await supabase
      .from('profiles')
      .update({ cash: currentCash - totalValue })
      .eq('id', userId);

    if (existing) {
      const newQty = Number(existing.quantity) + qty;
      const newAvg =
        (Number(existing.avg_price) * Number(existing.quantity) + totalValue) /
        newQty;
      await supabase
        .from('commodity_holdings')
        .update({ quantity: newQty, avg_price: newAvg, updated_at: new Date().toISOString() })
        .eq('id', existing.id);
    } else {
      await supabase.from('commodity_holdings').insert({
        user_id: userId,
        symbol,
        quantity: qty,
        avg_price: p,
      });
    }
  } else {
    // Sell
    if (!existing || Number(existing.quantity) < qty) {
      throw new Error('Insufficient commodity balance to sell');
    }
    // Add cash
    await supabase
      .from('profiles')
      .update({ cash: currentCash + totalValue })
      .eq('id', userId);

    const newQty = Number(existing.quantity) - qty;
    await supabase
      .from('commodity_holdings')
      .update({
        quantity: newQty,
        updated_at: new Date().toISOString(),
      })
      .eq('id', existing.id);
  }

  // 3. Log trade
  await supabase.from('trades').insert({
    user_id: userId,
    user_name: userName,
    ticker: symbol,
    type,
    quantity: qty,
    price: p,
    total_value: totalValue,
  });

  return true;
};

// ─── MUTUAL FUNDS ────────────────────────────────────────────────────────────
export const getMutualFunds = async () => {
  const { data, error } = await supabase.from('mutual_funds').select('*');
  if (error || !data) return [];
  return data.map((m) => ({
    id: m.id,
    name: m.name,
    description: m.description,
    nav: Number(m.nav),
    prevNav: Number(m.prev_nav || m.nav),
    dailyReturnRate: Number(m.daily_return_rate),
    risk: m.risk,
    priceHistory: Array.isArray(m.price_history) ? m.price_history : [],
  }));
};

export const subscribeMutualFunds = (callback) => {
  getMutualFunds().then(callback);

  const channel = supabase
    .channel(`mutual-funds-realtime-${randId()}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'mutual_funds' },
      () => {
        getMutualFunds().then(callback);
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

export const getUserMFHoldings = async (userId) => {
  const { data, error } = await supabase
    .from('mf_holdings')
    .select('*')
    .eq('user_id', userId)
    .gt('units', 0);

  if (error || !data) return [];
  return data.map((mh) => ({
    fundId: mh.fund_id,
    units: Number(mh.units),
    avgNav: Number(mh.avg_nav),
  }));
};

export const subscribeMFHoldings = (userId, callback) => {
  getUserMFHoldings(userId).then(callback);

  const channel = supabase
    .channel(`mf-holdings-${userId}-${randId()}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'mf_holdings',
        filter: `user_id=eq.${userId}`,
      },
      () => {
        getUserMFHoldings(userId).then(callback);
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

export const tradeMutualFund = async ({
  userId,
  userName,
  fundId,
  type, // 'invest' or 'redeem'
  amount, // Coins to invest (for invest) OR units to redeem (for redeem)
  nav,
}) => {
  const cleanAmount = parseFloat(amount);
  if (isNaN(cleanAmount) || cleanAmount <= 0) throw new Error('Invalid amount');

  // Try secure RPC first
  const { data: rpcData, error: rpcErr } = await supabase.rpc('execute_mf_trade', {
    p_fund_id: fundId,
    p_type: type,
    p_amount: cleanAmount,
  });

  if (!rpcErr) {
    window.dispatchEvent(new CustomEvent('mudra-trade-executed'));
    return rpcData;
  }

  const navPrice = parseFloat(nav);
  if (navPrice <= 0) throw new Error('Invalid NAV');

  const { data: profile } = await supabase
    .from('profiles')
    .select('cash')
    .eq('id', userId)
    .single();
  const currentCash = Number(profile?.cash || 0);

  const { data: existing } = await supabase
    .from('mf_holdings')
    .select('*')
    .eq('user_id', userId)
    .eq('fund_id', fundId)
    .single();

  if (type === 'invest') {
    const investAmount = parseFloat(amount);
    if (isNaN(investAmount) || investAmount <= 0) throw new Error('Invalid amount');
    if (currentCash < investAmount) throw new Error('Insufficient Mudra Coins');

    const unitsPurchased = investAmount / navPrice;

    // Deduct cash
    await supabase
      .from('profiles')
      .update({ cash: currentCash - investAmount })
      .eq('id', userId);

    if (existing) {
      const newUnits = Number(existing.units) + unitsPurchased;
      const newAvgNav =
        (Number(existing.avg_nav) * Number(existing.units) + investAmount) /
        newUnits;
      await supabase
        .from('mf_holdings')
        .update({ units: newUnits, avg_nav: newAvgNav, updated_at: new Date().toISOString() })
        .eq('id', existing.id);
    } else {
      await supabase.from('mf_holdings').insert({
        user_id: userId,
        fund_id: fundId,
        units: unitsPurchased,
        avg_nav: navPrice,
      });
    }

    await supabase.from('trades').insert({
      user_id: userId,
      user_name: userName,
      ticker: fundId,
      type: 'buy',
      quantity: unitsPurchased,
      price: navPrice,
      total_value: investAmount,
    });
  } else {
    // Redeem units
    const unitsToRedeem = parseFloat(amount);
    if (isNaN(unitsToRedeem) || unitsToRedeem <= 0) throw new Error('Invalid units to redeem');
    if (!existing || Number(existing.units) < unitsToRedeem) {
      throw new Error('Insufficient fund units to redeem');
    }

    const creditAmount = unitsToRedeem * navPrice;

    await supabase
      .from('profiles')
      .update({ cash: currentCash + creditAmount })
      .eq('id', userId);

    const newUnits = Number(existing.units) - unitsToRedeem;
    await supabase
      .from('mf_holdings')
      .update({ units: newUnits, updated_at: new Date().toISOString() })
      .eq('id', existing.id);

    await supabase.from('trades').insert({
      user_id: userId,
      user_name: userName,
      ticker: fundId,
      type: 'sell',
      quantity: unitsToRedeem,
      price: navPrice,
      total_value: creditAmount,
    });
  }

  return true;
};

// ─── MUDRA SHOP (COUPONS & PERKS) ───────────────────────────────────────────
export const getShopItems = async () => {
  const { data, error } = await supabase
    .from('shop_items')
    .select('*')
    .eq('is_active', true)
    .order('price', { ascending: true });

  if (error || !data) return [];
  return data.map((item) => ({
    id: item.id,
    name: item.name,
    description: item.description,
    imageUrl: item.image_url,
    price: Number(item.price),
    quantityAvailable: Number(item.quantity_available || 0),
    category: item.category,
    isActive: item.is_active,
  }));
};

export const subscribeShopItems = (callback) => {
  getShopItems().then(callback);

  const channel = supabase
    .channel(`shop-items-realtime-${randId()}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'shop_items' },
      () => {
        getShopItems().then(callback);
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

export const buyShopItem = async ({ userId, userName, itemId }) => {
  // 1. Fetch item
  const { data: item, error: iErr } = await supabase
    .from('shop_items')
    .select('*')
    .eq('id', itemId)
    .single();

  if (iErr || !item) throw new Error('Item not found');
  if (item.quantity_available <= 0) throw new Error('Item is out of stock!');

  const itemPrice = Number(item.price);

  // 2. Fetch user profile
  const { data: profile } = await supabase
    .from('profiles')
    .select('cash')
    .eq('id', userId)
    .single();
  const currentCash = Number(profile?.cash || 0);

  if (currentCash < itemPrice) throw new Error('Insufficient Mudra Coins to purchase this item');

  // 3. Deduct cash
  const { error: pErr } = await supabase
    .from('profiles')
    .update({ cash: currentCash - itemPrice })
    .eq('id', userId);
  if (pErr) throw pErr;

  // 4. Decrement stock
  await supabase
    .from('shop_items')
    .update({ quantity_available: item.quantity_available - 1 })
    .eq('id', itemId);

  // 5. Generate coupon code
  const randomSuffix = Math.random().toString(36).substring(2, 8).toUpperCase();
  const prefix = item.name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5) || 'MUDRA';
  const couponCode = `${prefix}-${randomSuffix}`;

  // 6. Record purchase
  const { data: purchase, error: purErr } = await supabase
    .from('shop_purchases')
    .insert({
      user_id: userId,
      item_id: itemId,
      item_name: item.name,
      price_paid: itemPrice,
      coupon_code: couponCode,
      status: 'delivered',
    })
    .select()
    .single();

  if (purErr) throw purErr;
  return purchase;
};

export const getUserPurchases = async (userId) => {
  const { data, error } = await supabase
    .from('shop_purchases')
    .select('*')
    .eq('user_id', userId)
    .order('purchased_at', { ascending: false });

  if (error || !data) return [];
  return data.map((p) => ({
    id: p.id,
    itemName: p.item_name,
    pricePaid: Number(p.price_paid),
    couponCode: p.coupon_code,
    status: p.status,
    purchasedAt: p.purchased_at,
  }));
};

export const subscribeUserPurchases = (userId, callback) => {
  getUserPurchases(userId).then(callback);

  const channel = supabase
    .channel(`shop-purchases-${userId}-${randId()}`)
    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: 'shop_purchases',
        filter: `user_id=eq.${userId}`,
      },
      () => {
        getUserPurchases(userId).then(callback);
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
};

// ─── ADMIN SHOP ACTIONS ───────────────────────────────────────────────────────
export const addShopItem = async ({ name, description, imageUrl, price, quantity, category }) => {
  const { data, error } = await supabase.from('shop_items').insert({
    name,
    description: description || '',
    image_url: imageUrl || '',
    price: parseFloat(price),
    quantity_available: parseInt(quantity) || 1,
    category: category || 'voucher',
    is_active: true,
  });
  if (error) throw error;
  return data;
};

export const updateShopItem = async (id, fields) => {
  const { error } = await supabase.from('shop_items').update(fields).eq('id', id);
  if (error) throw error;
};

export const deleteShopItem = async (id) => {
  const { error } = await supabase.from('shop_items').delete().eq('id', id);
  if (error) throw error;
};

export const getAllPurchases = async () => {
  const { data, error } = await supabase
    .from('shop_purchases')
    .select('*, profiles(name, email)')
    .order('purchased_at', { ascending: false });

  if (error || !data) return [];
  return data.map((p) => ({
    id: p.id,
    userName: p.profiles?.name || 'Trader',
    userEmail: p.profiles?.email || '',
    itemName: p.item_name,
    pricePaid: Number(p.price_paid),
    couponCode: p.coupon_code,
    status: p.status,
    purchasedAt: p.purchased_at,
  }));
};

