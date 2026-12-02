import { useState, useRef, useEffect } from 'react';
import { placeTrade, getUserHoldings, subscribeEvent } from '../supabase/api';
import { useAuth } from '../context/AuthContext';
import { getUserLimits, setUserLimit } from '../engine/limitOrderEngine';
import MudraIcon from './MudraIcon';

const TradeModal = ({ stock, onClose, defaultType = 'buy' }) => {
  const { user, userData, refreshUserData } = useAuth();
  const [type, setType] = useState(defaultType);
  const [quantity, setQuantity] = useState(1);
  const [holdingQty, setHoldingQty] = useState(0);
  const [holdingAvgPrice, setHoldingAvgPrice] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [enableLimits, setEnableLimits] = useState(false);
  const [stopLossPrice, setStopLossPrice] = useState('');
  const [takeProfitPrice, setTakeProfitPrice] = useState('');
  const [limitQuantity, setLimitQuantity] = useState('');
  const [eventConfig, setEventConfig] = useState(null);
  const isSubmittingRef = useRef(false);

  useEffect(() => {
    const unsub = subscribeEvent((cfg) => {
      if (cfg) setEventConfig(cfg);
    });
    return () => unsub?.();
  }, []);

  // Fetch current user holding quantity and active limits for this stock
  useEffect(() => {
    const currentUserId = user?.id || user?.uid;
    if (currentUserId && stock?.ticker) {
      getUserHoldings(currentUserId).then((holdings) => {
        const item = holdings.find((h) => h.ticker === stock.ticker);
        setUserHolding(item ? Number(item.quantity) : 0);
        setHoldingAvgPrice(item ? Number(item.avgPrice || item.avg_price || 0) : 0);
      });

      const active = getUserLimits(currentUserId)[stock.ticker];
      if (active) {
        setEnableLimits(true);
        if (active.stopLoss) setStopLossPrice(active.stopLoss.toString());
        if (active.takeProfit) setTakeProfitPrice(active.takeProfit.toString());
        if (active.quantity) setLimitQuantity(active.quantity.toString());
      }
    }
  }, [user, stock?.ticker]);

  const setUserHolding = (qty) => {
    setHoldingQty(qty);
    if (type === 'sell' && qty > 0 && quantity === 1) {
      // Default to 1 or existing
    }
  };

  if (!stock) return null;

  const availableCash = Number(userData?.cash || 0);
  const currentPrice = Number(stock.currentPrice || 1);
  const maxBuyQty = Math.max(0, Math.floor(availableCash / currentPrice));
  const maxSellQty = Math.max(0, holdingQty);

  const validQty = Math.max(0, Math.floor(Number(quantity) || 0));
  const totalCost = validQty * currentPrice;
  const rawProfit = type === 'sell' && holdingAvgPrice > 0 ? (currentPrice - holdingAvgPrice) * validQty : 0;
  const taxableProfit = Math.max(0, rawProfit);
  const estSellTax = type === 'sell' ? parseFloat((taxableProfit * 0.03).toFixed(2)) : 0;
  const netSellProceeds = Math.max(0, totalCost - estSellTax);

  // Quick Action: Buy Max
  const handleBuyMax = () => {
    if (maxBuyQty > 0) {
      setQuantity(maxBuyQty);
      setError('');
    } else {
      setError('Insufficient balance to buy even 1 share.');
    }
  };

  // Quick Action: Sell All Holdings
  const handleSellAll = () => {
    if (maxSellQty > 0) {
      setQuantity(maxSellQty);
      setError('');
    } else {
      setError(`You do not own any shares of ${stock.ticker} to sell.`);
    }
  };

  // Quick Percentage Setter
  const handleSetPercent = (pct) => {
    const max = type === 'buy' ? maxBuyQty : maxSellQty;
    if (max <= 0) return;
    const calc = Math.max(1, Math.floor(max * pct));
    setQuantity(calc);
    setError('');
  };

  const handleTrade = async () => {
    if (isSubmittingRef.current || loading) return;

    const cleanQty = Math.max(1, Math.floor(Number(quantity) || 0));
    if (cleanQty <= 0) {
      setError('Enter a valid quantity of at least 1 share.');
      return;
    }

    if (type === 'buy' && cleanQty > maxBuyQty) {
      setError(`Insufficient cash! Maximum buyable with current balance is ${maxBuyQty} shares.`);
      return;
    }

    if (type === 'sell' && cleanQty > maxSellQty) {
      setError(`You only hold ${maxSellQty} shares of ${stock.ticker}.`);
      return;
    }

    isSubmittingRef.current = true;
    setError('');
    setSuccess('');
    setLoading(true);

    try {
      const currentUserId = user?.id || user?.uid;
      if (!currentUserId) throw new Error('User not logged in. Please sign in to trade.');

      const requestId = typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

      const tradeResult = await placeTrade({
        ticker: stock.ticker,
        type,
        quantity: cleanQty,
        requestId,
      });

      // Save or update active limits if enabled
      if (enableLimits && (stopLossPrice || takeProfitPrice)) {
        const postTradeHolding = type === 'buy' ? holdingQty + cleanQty : Math.max(0, holdingQty - cleanQty);
        const parsedLimitQty = parseInt(limitQuantity, 10);
        const finalLimitQty =
          !isNaN(parsedLimitQty) && parsedLimitQty > 0
            ? postTradeHolding > 0
              ? Math.min(parsedLimitQty, postTradeHolding)
              : parsedLimitQty
            : postTradeHolding;
        if (finalLimitQty > 0) {
          setUserLimit(currentUserId, stock.ticker, {
            stopLoss: stopLossPrice,
            takeProfit: takeProfitPrice,
            quantity: finalLimitQty,
            entryPrice: tradeResult?.price || stock.currentPrice,
          });
        }
      }

      const execPrice = tradeResult?.price || stock.currentPrice;
      const taxPaid = Number(tradeResult?.tax || 0);
      setSuccess(
        `${type === 'buy' ? '✅ Successfully Bought' : '✅ Successfully Sold'} ${cleanQty} share${cleanQty > 1 ? 's' : ''} of ${stock.ticker} @ 🪙${Number(execPrice).toLocaleString('en-IN')}${
          type === 'sell' && taxPaid > 0 ? ` (3% Tax: -🪙${taxPaid.toLocaleString('en-IN', { maximumFractionDigits: 2 })})` : ''
        }`
      );
      await refreshUserData();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mudra-trade-executed', { detail: tradeResult }));
      }
      // Update local holding
      setHoldingQty(tradeResult?.holding_quantity !== undefined ? tradeResult.holding_quantity : (type === 'buy' ? holdingQty + cleanQty : Math.max(0, holdingQty - cleanQty)));
      setTimeout(onClose, 1200);
    } catch (err) {
      setError(err.message || 'Trade execution failed.');
    } finally {
      isSubmittingRef.current = false;
      setLoading(false);
    }
  };

  const isBuyDisabled = type === 'buy' && (maxBuyQty === 0 || validQty > maxBuyQty);
  const isSellDisabled = type === 'sell' && (maxSellQty === 0 || validQty > maxSellQty);

  return (
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
      <div className="card w-full max-w-md max-h-[90vh] overflow-y-auto animate-fadeIn space-y-4 my-auto">
        {/* Header */}
        <div className="flex items-center justify-between pb-2 border-b border-mudra-border/60">
          <div>
            <h2 className="text-lg font-bold text-white">{stock.name}</h2>
            <div className="flex items-center gap-2">
              <span className="text-mudra-muted text-xs font-mono">{stock.ticker}</span>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-mudra-bg border border-mudra-border text-mudra-muted">
                {stock.sector || 'Equities'}
              </span>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-mudra-muted hover:text-white text-xl transition-colors p-1"
          >
            ✕
          </button>
        </div>

        {/* Live Market Price */}
        <div className="bg-mudra-bg/90 rounded-xl p-3 flex justify-between items-center border border-mudra-border/60">
          <span className="text-mudra-muted text-xs">Current Market Price</span>
          <span className="text-2xl font-bold font-mono text-white flex items-center gap-1.5">
            <MudraIcon className="w-5 h-5" />
            {stock.currentPrice?.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
          </span>
        </div>

        {/* Buy / Sell Tab Switcher */}
        <div className="flex gap-2 bg-mudra-bg p-1 rounded-xl border border-mudra-border">
          <button
            type="button"
            onClick={() => {
              setType('buy');
              setError('');
              if (maxBuyQty > 0 && quantity > maxBuyQty) setQuantity(Math.max(1, maxBuyQty));
            }}
            className={`flex-1 py-2 rounded-lg font-bold text-xs transition-all flex items-center justify-center gap-1.5 ${
              type === 'buy'
                ? 'bg-mudra-green text-black shadow-md'
                : 'text-mudra-muted hover:text-white'
            }`}
          >
            <span>📈</span>
            <span>Buy Shares</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setType('sell');
              setError('');
              if (maxSellQty > 0 && (quantity > maxSellQty || quantity === 0)) {
                setQuantity(maxSellQty);
              }
            }}
            className={`flex-1 py-2 rounded-lg font-bold text-xs transition-all flex items-center justify-center gap-1.5 ${
              type === 'sell'
                ? 'bg-mudra-red text-white shadow-md'
                : 'text-mudra-muted hover:text-white'
            }`}
          >
            <span>📉</span>
            <span>Sell Shares</span>
          </button>
        </div>

        {/* Balance / Portfolio Holdings Info Row */}
        <div className="bg-mudra-bg/70 border border-mudra-border/60 rounded-xl p-2.5 flex items-center justify-between text-xs">
          {type === 'buy' ? (
            <>
              <div className="flex items-center gap-1.5">
                <span className="text-mudra-muted">🪙 Cash Balance:</span>
                <span className="font-mono font-bold text-white">
                  🪙{availableCash.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <span className="text-mudra-muted">Max Buy:</span>
                <span className="font-mono font-bold text-mudra-gold">
                  {maxBuyQty.toLocaleString('en-IN')} shares
                </span>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-center gap-1.5">
                <span className="text-mudra-muted">📦 Your Holdings:</span>
                <span className="font-mono font-bold text-white">
                  {holdingQty.toLocaleString('en-IN')} {holdingQty === 1 ? 'share' : 'shares'}
                </span>
              </div>
              <div className="flex items-center gap-1">
                <span className="text-mudra-muted">Holding Value:</span>
                <span className="font-mono font-bold text-mudra-green">
                  🪙{(holdingQty * currentPrice).toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                </span>
              </div>
            </>
          )}
        </div>

        {/* Quantity Controls & Quick-Action Max/All Buttons */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-xs text-mudra-muted font-medium">Quantity to Trade</label>
            {type === 'buy' ? (
              <button
                type="button"
                onClick={handleBuyMax}
                disabled={maxBuyQty === 0}
                className="text-xs text-mudra-accent font-bold hover:underline flex items-center gap-1 disabled:opacity-40 disabled:no-underline"
              >
                <span>⚡ Buy Maximum ({maxBuyQty})</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSellAll}
                disabled={maxSellQty === 0}
                className="text-xs text-mudra-red font-bold hover:underline flex items-center gap-1 disabled:opacity-40 disabled:no-underline"
              >
                <span>⚡ Sell All ({maxSellQty})</span>
              </button>
            )}
          </div>

          <div className="flex gap-2 items-center">
            <button
              type="button"
              onClick={() => setQuantity((q) => Math.max(1, (Number(q) || 1) - 1))}
              className="btn-outline w-12 h-11 text-lg font-bold flex items-center justify-center rounded-xl"
            >
              −
            </button>
            <input
              type="number"
              min="1"
              value={quantity}
              onChange={(e) => {
                const val = e.target.value;
                setQuantity(val === '' ? '' : Math.max(1, parseInt(val, 10) || 1));
              }}
              onBlur={() => {
                if (!quantity || Number(quantity) < 1) setQuantity(1);
              }}
              className="input text-center font-mono text-xl font-bold flex-1 h-11 rounded-xl"
            />
            <button
              type="button"
              onClick={() => setQuantity((q) => (Number(q) || 0) + 1)}
              className="btn-outline w-12 h-11 text-lg font-bold flex items-center justify-center rounded-xl"
            >
              +
            </button>
          </div>

          {/* Quick-Fill Presets (25%, 50%, 75%, Max / All) */}
          <div className="grid grid-cols-4 gap-1.5 pt-1">
            {[
              { label: '25%', factor: 0.25 },
              { label: '50%', factor: 0.50 },
              { label: '75%', factor: 0.75 },
              { label: type === 'buy' ? '⚡ MAX BUY' : '⚡ SELL ALL', factor: 1.0 },
            ].map((p) => {
              const maxAvailable = type === 'buy' ? maxBuyQty : maxSellQty;
              const targetQty = Math.max(1, Math.floor(maxAvailable * p.factor));
              const isSelected = maxAvailable > 0 && Number(quantity) === targetQty;

              return (
                <button
                  key={p.label}
                  type="button"
                  disabled={maxAvailable === 0}
                  onClick={() => (p.factor === 1.0 ? (type === 'buy' ? handleBuyMax() : handleSellAll()) : handleSetPercent(p.factor))}
                  className={`py-1.5 px-1 rounded-lg text-xs font-bold transition-all border disabled:opacity-30 disabled:cursor-not-allowed ${
                    isSelected
                      ? type === 'buy'
                        ? 'bg-mudra-green text-black border-mudra-green shadow'
                        : 'bg-mudra-red text-white border-mudra-red shadow'
                      : 'bg-mudra-bg border-mudra-border text-mudra-muted hover:text-white hover:border-mudra-muted'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* ── Stop Loss & Take Profit Auto-Exit Limits ── */}
        <div className="bg-mudra-bg/70 rounded-xl p-3 border border-mudra-border/60 space-y-2.5">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold text-white flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={enableLimits}
                onChange={(e) => {
                  setEnableLimits(e.target.checked);
                  if (e.target.checked) {
                    if (!stopLossPrice) setStopLossPrice((currentPrice * 0.95).toFixed(2));
                    if (!takeProfitPrice) setTakeProfitPrice((currentPrice * 1.15).toFixed(2));
                    if (!limitQuantity) {
                      const estQty = type === 'buy' ? holdingQty + validQty : Math.max(1, holdingQty);
                      setLimitQuantity(String(Math.max(1, estQty)));
                    }
                  }
                }}
                className="w-4 h-4 rounded accent-mudra-gold cursor-pointer"
              />
              <span className="flex items-center gap-1.5">
                <span>🛡️</span> Auto Limits (Stop Loss / Profit)
              </span>
            </label>
            <span className="text-[10px] text-mudra-muted font-mono">
              Auto-Sell on Target
            </span>
          </div>

          {enableLimits && (
            <div className="space-y-3 pt-2.5 border-t border-mudra-border/40 text-xs">
              {/* Stop Loss Field */}
              <div className="space-y-1">
                <div className="flex justify-between items-center">
                  <span className="text-rose-400 font-semibold flex items-center gap-1">
                    <span>🛑</span> Stop Loss Price
                  </span>
                  {stopLossPrice && (
                    <span className="text-[10px] text-mudra-muted font-mono">
                      {(((parseFloat(stopLossPrice) - currentPrice) / currentPrice) * 100).toFixed(1)}%
                    </span>
                  )}
                </div>
                <div className="flex gap-1.5 items-center">
                  <input
                    type="number"
                    step="0.01"
                    placeholder={`e.g. ${(currentPrice * 0.95).toFixed(2)}`}
                    value={stopLossPrice}
                    onChange={(e) => setStopLossPrice(e.target.value)}
                    className="input text-xs font-mono py-1.5 px-2.5 flex-1"
                  />
                  {[-5, -10, -15].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => setStopLossPrice((currentPrice * (1 + pct / 100)).toFixed(2))}
                      className="text-[11px] px-2 py-1.5 rounded bg-red-950/40 border border-red-500/30 text-red-300 hover:bg-red-900/50 font-mono font-bold"
                    >
                      {pct}%
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-mudra-muted">
                  Auto-sells shares if price drops to or below 🪙{stopLossPrice || '...'}
                </p>
              </div>

              {/* Take Profit Field */}
              <div className="space-y-1">
                <div className="flex justify-between items-center">
                  <span className="text-emerald-400 font-semibold flex items-center gap-1">
                    <span>🎯</span> Take Profit Target
                  </span>
                  {takeProfitPrice && (
                    <span className="text-[10px] text-mudra-muted font-mono">
                      +{(((parseFloat(takeProfitPrice) - currentPrice) / currentPrice) * 100).toFixed(1)}%
                    </span>
                  )}
                </div>
                <div className="flex gap-1.5 items-center">
                  <input
                    type="number"
                    step="0.01"
                    placeholder={`e.g. ${(currentPrice * 1.15).toFixed(2)}`}
                    value={takeProfitPrice}
                    onChange={(e) => setTakeProfitPrice(e.target.value)}
                    className="input text-xs font-mono py-1.5 px-2.5 flex-1"
                  />
                  {[10, 20, 30].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => setTakeProfitPrice((currentPrice * (1 + pct / 100)).toFixed(2))}
                      className="text-[11px] px-2 py-1.5 rounded bg-emerald-950/40 border border-emerald-500/30 text-emerald-300 hover:bg-emerald-900/50 font-mono font-bold"
                    >
                      +{pct}%
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-mudra-muted">
                  Auto-sells shares if price climbs to or above 🪙{takeProfitPrice || '...'}
                </p>
              </div>

              {/* Number of Shares to Auto-Sell */}
              <div className="space-y-1 pt-1 border-t border-mudra-border/30">
                <div className="flex justify-between items-center">
                  <span className="text-mudra-gold font-semibold flex items-center gap-1">
                    <span>🔢</span> Shares to Auto-Sell
                  </span>
                  <span className="text-[10px] text-mudra-muted font-mono">
                    After trade: {type === 'buy' ? holdingQty + validQty : Math.max(0, holdingQty - validQty)} held
                  </span>
                </div>
                <div className="flex gap-1.5 items-center">
                  <input
                    type="number"
                    min="1"
                    step="1"
                    placeholder="Shares qty..."
                    value={limitQuantity}
                    onChange={(e) => setLimitQuantity(e.target.value)}
                    className="input text-xs font-mono py-1.5 px-2.5 flex-1"
                  />
                  {[
                    { label: '50%', val: Math.max(1, Math.floor((type === 'buy' ? holdingQty + validQty : Math.max(1, holdingQty)) * 0.5)) },
                    { label: 'All', val: Math.max(1, type === 'buy' ? holdingQty + validQty : Math.max(1, holdingQty)) },
                  ].map((btn) => (
                    <button
                      key={btn.label}
                      type="button"
                      onClick={() => setLimitQuantity(String(btn.val))}
                      className="text-[11px] px-2.5 py-1.5 rounded bg-amber-950/40 border border-amber-500/30 text-amber-300 hover:bg-amber-900/50 font-mono font-bold"
                    >
                      {btn.label}
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-mudra-muted">
                  Only this many shares will be auto-sold when Stop Loss or Take Profit triggers.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Order Summary */}
        <div className="bg-mudra-bg rounded-xl p-3 space-y-2 text-xs border border-mudra-border/60">
          <div className="flex justify-between text-mudra-muted">
            <span>Price Per Share</span>
            <span className="font-mono text-white flex items-center gap-1 font-semibold">
              <MudraIcon className="w-3.5 h-3.5" />
              {currentPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
            </span>
          </div>
          <div className="flex justify-between text-mudra-muted">
            <span>Order Quantity</span>
            <span className="font-mono text-white font-bold">{validQty.toLocaleString('en-IN')} shares</span>
          </div>
          {type === 'sell' && (
            <>
              <div className="flex justify-between text-mudra-muted">
                <span>Gross Sale Value</span>
                <span className="font-mono text-white">
                  🪙{totalCost.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
                </span>
              </div>
              {holdingAvgPrice > 0 && (
                <div className="flex justify-between text-mudra-muted">
                  <span>Est. Profit (Avg Buy: 🪙{holdingAvgPrice.toFixed(2)})</span>
                  <span className={`font-mono font-semibold ${rawProfit >= 0 ? 'text-mudra-green' : 'text-mudra-red'}`}>
                    {rawProfit >= 0 ? '+' : '-'}🪙{Math.abs(rawProfit).toLocaleString('en-IN', { maximumFractionDigits: 2 })}
                  </span>
                </div>
              )}
              <div className="flex justify-between text-rose-400">
                <span>Profit Tax (3% on Profit)</span>
                <span className="font-mono font-semibold">
                  {estSellTax > 0
                    ? `-🪙${estSellTax.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
                    : '🪙0.00 (No Profit)'}
                </span>
              </div>
            </>
          )}
          <div className="border-t border-mudra-border/60 my-1" />
          <div className="flex justify-between items-center text-sm font-semibold">
            <span className="text-mudra-muted">
              {type === 'buy' ? 'Total Investment' : 'Net Cash Credited'}
            </span>
            <span
              className={`font-mono text-base flex items-center gap-1 font-bold ${
                type === 'buy' ? 'text-amber-400' : 'text-mudra-green'
              }`}
            >
              <MudraIcon className="w-4 h-4" />
              {(type === 'sell' ? netSellProceeds : totalCost).toLocaleString('en-IN', { maximumFractionDigits: 2 })}
            </span>
          </div>

          {/* Remaining Cash preview */}
          {type === 'buy' && (
            <div className="flex justify-between text-[11px] text-mudra-muted pt-1 border-t border-mudra-border/40">
              <span>Remaining Cash:</span>
              <span
                className={`font-mono font-bold ${
                  availableCash >= totalCost ? 'text-white' : 'text-mudra-red'
                }`}
              >
                🪙{Math.max(0, availableCash - totalCost).toLocaleString('en-IN', { maximumFractionDigits: 0 })}
              </span>
            </div>
          )}
        </div>

        {/* Error / Success Feedback */}
        {error && (
          <div className="text-mudra-red text-xs bg-red-950/40 border border-red-500/40 rounded-lg p-2.5 font-semibold">
            {error}
          </div>
        )}
        {success && (
          <div className="text-mudra-green text-xs bg-emerald-950/40 border border-emerald-500/40 rounded-lg p-2.5 font-semibold">
            {success}
          </div>
        )}

        {/* Market Closed Warning */}
        {eventConfig && !eventConfig.isOpen && (
          <div className="text-red-300 text-xs bg-red-950/50 border border-red-500/40 rounded-lg p-2.5 font-semibold">
            ⚠️ Market is currently closed. Trading will resume{' '}
            {eventConfig.startDate && new Date() < new Date(eventConfig.startDate)
              ? `at ${new Date(eventConfig.startDate).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`
              : 'when reopened by administration'}.
          </div>
        )}

        {/* Confirmation Button */}
        <button
          onClick={handleTrade}
          disabled={loading || validQty <= 0 || isBuyDisabled || isSellDisabled || (eventConfig && !eventConfig.isOpen)}
          className={`w-full py-3 rounded-xl font-bold text-sm transition-all shadow-md ${
            type === 'buy' ? 'btn-green' : 'btn-red'
          } disabled:opacity-40 disabled:cursor-not-allowed`}
        >
          {eventConfig && !eventConfig.isOpen
            ? '🛑 Market Closed'
            : loading
            ? 'Executing Trade...'
            : type === 'buy'
            ? maxBuyQty === 0
              ? 'Insufficient Cash to Buy'
              : `Confirm Buy (${validQty.toLocaleString('en-IN')} shares)`
            : maxSellQty === 0
            ? 'No Shares to Sell'
            : `Confirm Sell (${validQty.toLocaleString('en-IN')} shares)`}
        </button>
      </div>
    </div>
  );
};

export default TradeModal;
