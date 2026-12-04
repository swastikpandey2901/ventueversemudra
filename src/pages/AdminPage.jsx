import { useEffect, useState, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import {
  subscribeStocks,
  subscribeRecentTrades,
  subscribeLeaderboard,
  subscribeNews,
  publishNews,
  deleteNews,
  getAllUsers,
  getCommodities,
  getMutualFunds,
  adminUpdateUserCash,
  adminResetUserPortfolio,
  adminToggleLeaderboardVisibility,
  adminToggleForceLoss,
  adminGetForceLossIds,
  adminDeleteUser,
  adminTriggerMarketCrash,
  adminTriggerMarketBoom,
  adminDelistStock,
  subscribeEvent,
  adminToggleMarketPower,
  adminSetMarketEventConfig,
} from '../supabase/api';
import { analyzeNews, generateStockNewsWithAI } from '../ai/newsAnalyzer';
import {
  runPriceCycle,
  seedStocks,
  scheduleNewsShock,
  runCommodityCycle,
  runMutualFundCycle,
  godSetStockPrice,
  godMoveToTargetPrice,
  godCancelTargetPrice,
} from '../engine/priceEngine';
import { triggerAutonomousNewsDrop, getAutonomousNewsStatus } from '../engine/newsEngine';
import { COMPANIES } from '../data/companies';
import { supabase } from '../supabase/client';
import MudraIcon from '../components/MudraIcon';
import UserDetailModal from '../components/UserDetailModal';

const ADMIN_CASH = 99900000000; // 999 Crore

const AdminPage = () => {
  const { userData } = useAuth();
  const navigate = useNavigate();

  // Redirect if not god admin
  useEffect(() => {
    if (userData) {
      const isGodAdmin =
        userData.role === 'admin' ||
        ['adarsh@mudra.internal', 'swastik@mudra.internal', 'harsha@mudra.internal'].includes(userData.email) ||
        ['adarshgod', 'swastikgod', 'harshagodess'].includes(userData.participantId);
      if (!isGodAdmin) navigate('/market');
    }
  }, [userData, navigate]);

  const [stocks, setStocks] = useState([]);
  const [trades, setTrades] = useState([]);
  const [board, setBoard] = useState([]);
  const [users, setUsers] = useState([]);
  const [activeTab, setActiveTab] = useState('god');

  // God Admin User Portfolio Inspection & Fund Calibration Modal
  const [inspectUserId, setInspectUserId] = useState(null);

  // Price engine
  const [engineRunning, setEngineRunning] = useState(false);
  const engineRef = useRef(null);
  const [lastCycle, setLastCycle] = useState(null);

  // God trade
  const [godTicker, setGodTicker] = useState('');
  const [godAmount, setGodAmount] = useState('');
  const [godType, setGodType] = useState('buy');
  const [godMsg, setGodMsg] = useState('');

  // God Direct Stock Price Override & AI Target Shift
  const [priceSetMode, setPriceSetMode] = useState('direct'); // 'direct' | 'move'
  const [overrideTicker, setOverrideTicker] = useState('');
  const [overridePrice, setOverridePrice] = useState('');
  const [overrideMsg, setOverrideMsg] = useState('');
  const [targetDurationMinutes, setTargetDurationMinutes] = useState('10');
  const [targetTimeMode, setTargetTimeMode] = useState('duration'); // 'duration' | 'exact_time'
  const [targetExactTime, setTargetExactTime] = useState('');
  const [clock, setClock] = useState(Date.now());

  // Clock tick every 3s to keep countdowns accurate
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 3000);
    return () => clearInterval(timer);
  }, []);

  // God Quick Player Fund Calibrator
  const [quickPlayerId, setQuickPlayerId] = useState('');
  const [quickPlayerCash, setQuickPlayerCash] = useState('');
  const [quickPlayerMsg, setQuickPlayerMsg] = useState('');

  // News Publisher Controls
  const [newsText, setNewsText] = useState('');
  const [newsHeadline, setNewsHeadline] = useState('');
  const [newsBody, setNewsBody] = useState('');
  const [selectedTickers, setSelectedTickers] = useState([]);
  const [shockPercent, setShockPercent] = useState(0);
  const [sentiment, setSentiment] = useState('neutral');
  const [newsSectorFilter, setNewsSectorFilter] = useState('ALL');
  const [aiResult, setAiResult] = useState(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiStockDirection, setAiStockDirection] = useState('auto');
  const [aiStockGenerating, setAiStockGenerating] = useState(false);
  const [newsPublishing, setNewsPublishing] = useState(false);
  const [newsMsg, setNewsMsg] = useState('');
  const [adminNewsList, setAdminNewsList] = useState([]);
  const [deletingNewsId, setDeletingNewsId] = useState(null);
  const [autoNewsStatus, setAutoNewsStatus] = useState(null);
  const [droppingAutoNews, setDroppingAutoNews] = useState(false);

  // Poll autonomous news drop countdown when news tab is open
  useEffect(() => {
    if (activeTab !== 'news') return;
    const fetchStatus = () => {
      getAutonomousNewsStatus().then(setAutoNewsStatus);
    };
    fetchStatus();
    const timer = setInterval(fetchStatus, 3000);
    return () => clearInterval(timer);
  }, [activeTab]);

  // Event & Master Market Control
  const [eventStart, setEventStart] = useState('');
  const [eventEnd, setEventEnd] = useState('');
  const [closeStartTime, setCloseStartTime] = useState('');
  const [closeEndTime, setCloseEndTime] = useState('');
  const [autoSchedule, setAutoSchedule] = useState(true);
  const [eventConfig, setEventConfig] = useState(null);
  const [powerToggling, setPowerToggling] = useState(false);
  const [eventMsg, setEventMsg] = useState('');

  const toLocalInputValue = (isoStr) => {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  // Finance Admin State
  const [adminCommodities, setAdminCommodities] = useState([]);
  const [adminFunds, setAdminFunds] = useState([]);
  const [adminSavings, setAdminSavings] = useState([]);

  // AI Market Crash State
  const [crashPreset, setCrashPreset] = useState('black_monday');
  const [crashHeadline, setCrashHeadline] = useState(
    'BLACK MONDAY MELTDOWN: Synchronized Institutional Dumping Triggers Pan-Market Circuit Breaker'
  );
  const [crashBody, setCrashBody] = useState(
    'Emergency financial broadcast: Rapid currency volatility and institutional collateral calls force unprecedented asset fire sales across equities, bullion, and capital instruments.'
  );
  const [crashStockDrop, setCrashStockDrop] = useState(18.0);
  const [crashCommodityDrop, setCrashCommodityDrop] = useState(9.0);
  const [crashFundDrop, setCrashFundDrop] = useState(8.0);
  const [crashRecoveryTicks, setCrashRecoveryTicks] = useState(25);
  const [crashLoading, setCrashLoading] = useState(false);
  const [crashAiGenerating, setCrashAiGenerating] = useState(false);
  const [crashMsg, setCrashMsg] = useState('');

  // AI Market Boom State
  const [boomPreset, setBoomPreset] = useState('bull_run');
  const [boomHeadline, setBoomHeadline] = useState(
    'HISTORIC BULL RUN: Sovereign Stimulus & Institutional Buying Spark Pan-Market Surge'
  );
  const [boomBody, setBoomBody] = useState(
    'Breaking market bulletin: Sweeping pro-growth reforms and massive foreign institutional inflows trigger aggressive accumulation across equities, bullion, and mutual funds.'
  );
  const [boomStockGain, setBoomStockGain] = useState(25.0);
  const [boomCommodityGain, setBoomCommodityGain] = useState(10.0);
  const [boomFundGain, setBoomFundGain] = useState(8.0);
  const [boomDurationMinutes, setBoomDurationMinutes] = useState(5);
  const [boomLoading, setBoomLoading] = useState(false);
  const [boomAiGenerating, setBoomAiGenerating] = useState(false);
  const [boomMsg, setBoomMsg] = useState('');

  const [userModerationMsg, setUserModerationMsg] = useState('');
  const [leaderboardSearch, setLeaderboardSearch] = useState('');
  const [forceLossIds, setForceLossIds] = useState(() => new Set());

  useEffect(() => {
    const u1 = subscribeStocks(setStocks);
    const u2 = subscribeRecentTrades(setTrades);
    const u3 = subscribeLeaderboard(setBoard);
    const u4 = subscribeNews(setAdminNewsList);
    const u5 = subscribeEvent((cfg) => {
      if (!cfg) return;
      setEventConfig(cfg);
      setEventStart((prev) => prev || toLocalInputValue(cfg.startDate));
      setEventEnd((prev) => prev || toLocalInputValue(cfg.endDate));
      setCloseStartTime((prev) => prev || cfg.closeStartTime || '');
      setCloseEndTime((prev) => prev || cfg.closeEndTime || '');
      if (typeof cfg.autoSchedule === 'boolean') setAutoSchedule(cfg.autoSchedule);
    });
    getAllUsers().then(setUsers);
    adminGetForceLossIds().then((ids) => setForceLossIds(new Set(ids || [])));
    getCommodities().then(setAdminCommodities);
    getMutualFunds().then(setAdminFunds);
    supabase.from('savings').select('*, profiles(name)').then(({ data }) => {
      if (data) setAdminSavings(data);
    });

    return () => {
      u1();
      u2();
      u3();
      u4();
      u5?.();
    };
  }, []);

  // Price Engine
  const startEngine = () => {
    if (engineRef.current) return;
    setEngineRunning(true);
    const run = async () => {
      await runPriceCycle();
      setLastCycle(new Date());
    };
    run();
    engineRef.current = setInterval(run, 30000);
  };

  const stopEngine = () => {
    if (engineRef.current) {
      clearInterval(engineRef.current);
      engineRef.current = null;
    }
    setEngineRunning(false);
  };

  // God Trade
  const handleGodTrade = async () => {
    if (!godTicker || !godAmount) return;
    setGodMsg('');
    try {
      const amount = parseFloat(godAmount);
      const stock = stocks.find((s) => s.ticker === godTicker);
      if (!stock) throw new Error('Stock not found');
      const qty = Math.floor(amount / stock.currentPrice);
      if (qty < 1) throw new Error('Amount too small for even 1 share');

      // Update pending volume in stocks table directly
      const { data: stockRow } = await supabase
        .from('stocks')
        .select('buy_volume, sell_volume')
        .eq('ticker', godTicker)
        .single();

      const existingBuy = Number(stockRow?.buy_volume || 0);
      const existingSell = Number(stockRow?.sell_volume || 0);

      await supabase
        .from('stocks')
        .update({
          buy_volume: godType === 'buy' ? existingBuy + amount : existingBuy,
          sell_volume: godType === 'sell' ? existingSell + amount : existingSell,
        })
        .eq('ticker', godTicker);

      // Log the admin trade
      await supabase.from('trades').insert({
        user_id: '00000000-0000-0000-0000-000000000000',
        user_name: '🔱 Market',
        ticker: godTicker,
        type: godType,
        quantity: qty,
        price: stock.currentPrice,
        total_value: amount,
      });

      setGodMsg(
        `✅ God trade queued: ${godType.toUpperCase()} 🪙${Number(amount).toLocaleString('en-IN')} of ${godTicker}`
      );
    } catch (err) {
      setGodMsg(`❌ ${err.message}`);
    }
  };

  // God Direct Stock Price Override & AI Target Shift
  const handleOverridePrice = async () => {
    if (!overrideTicker || !overridePrice) return;
    setOverrideMsg('');
    try {
      const price = parseFloat(overridePrice);
      if (isNaN(price) || price < 1) throw new Error('Please enter a valid price (minimum 🪙1.00)');

      if (priceSetMode === 'direct') {
        await godSetStockPrice(overrideTicker, price);
        setOverrideMsg(`⚡ [DIRECT SET] ${overrideTicker} price overridden to 🪙${price.toFixed(2)} instantly!`);
      } else {
        const timeVal = targetTimeMode === 'exact_time' ? targetExactTime : Number(targetDurationMinutes);
        if (targetTimeMode === 'exact_time' && !targetExactTime) {
          throw new Error('Please pick an exact target reach time.');
        }
        const res = await godMoveToTargetPrice(overrideTicker, price, timeVal);
        const reachTimeStr = res.targetTimestamp
          ? new Date(res.targetTimestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : `${targetDurationMinutes} min`;
        setOverrideMsg(`🤖 [MOVE TO TARGET] ${overrideTicker} target set to 🪙${price.toFixed(2)} (Reach by ${reachTimeStr}). AI will dynamically shift the price smoothly cycle-by-cycle!`);
      }
      setOverridePrice('');
    } catch (err) {
      setOverrideMsg(`❌ ${err.message}`);
    }
  };

  const handleCancelTargetShift = async (ticker) => {
    try {
      await godCancelTargetPrice(ticker);
      setOverrideMsg(`ℹ️ Cancelled AI target shift for ${ticker}.`);
    } catch (err) {
      setOverrideMsg(`❌ ${err.message}`);
    }
  };

  // God Quick Player Cash Calibrator Action
  const handleQuickPlayerCashAction = async (actionType) => {
    if (!quickPlayerId) {
      return setQuickPlayerMsg('❌ Please select a player or tester first.');
    }
    const targetUser = users.find((u) => (u.uid || u.id) === quickPlayerId);
    if (!targetUser) return setQuickPlayerMsg('❌ Player not found.');

    setQuickPlayerMsg('');
    try {
      const currentCash = Number(targetUser.cash || 0);
      const inputAmount = Number(quickPlayerCash);

      if (actionType === 'reset') {
        // Liquidate all assets (FD, stocks, commodities, funds) and reset cash to 200,000
        await adminResetUserPortfolio(quickPlayerId, 200000);
        setQuickPlayerMsg(`✅ Reset ${targetUser.name}'s entire portfolio (liquid cash, FDs, stocks, funds) to 🪙2,00,000!`);
      } else if (actionType === 'set') {
        if (isNaN(inputAmount) || inputAmount < 0) {
          throw new Error('Please enter a valid positive cash amount.');
        }
        // Liquidate all assets (FD, stocks, commodities, funds) and bring total net worth to exact amount
        await adminResetUserPortfolio(quickPlayerId, inputAmount);
        setQuickPlayerMsg(`✅ All assets (FD, stocks, funds) liquidated & set ${targetUser.name}'s total net worth to 🪙${inputAmount.toLocaleString('en-IN')}!`);
      } else if (actionType === 'bonus') {
        if (isNaN(inputAmount) || inputAmount <= 0) {
          throw new Error('Please enter a bonus amount greater than 0.');
        }
        const newCash = currentCash + inputAmount;
        await adminUpdateUserCash(quickPlayerId, newCash);
        setQuickPlayerMsg(`✅ Added 🪙${inputAmount.toLocaleString('en-IN')} bonus to ${targetUser.name}! (New liquid balance: 🪙${newCash.toLocaleString('en-IN')})`);
      } else if (actionType === 'deduct') {
        if (isNaN(inputAmount) || inputAmount <= 0) {
          throw new Error('Please enter a deduction amount greater than 0.');
        }
        const newCash = Math.max(0, currentCash - inputAmount);
        await adminUpdateUserCash(quickPlayerId, newCash);
        setQuickPlayerMsg(`✅ Deducted 🪙${inputAmount.toLocaleString('en-IN')} from ${targetUser.name}! (New liquid balance: 🪙${newCash.toLocaleString('en-IN')})`);
      } else if (actionType === 'wipe') {
        if (!window.confirm(`Are you sure you want to completely wipe all holdings and reset ${targetUser.name} to 🪙2,00,000?`)) return;
        await adminResetUserPortfolio(quickPlayerId, 200000);
        setQuickPlayerMsg(`⚠️ Wiped all holdings for ${targetUser.name} and restored initial 🪙2,00,000 cash!`);
      }

      setQuickPlayerCash('');
      const updatedUsers = await getAllUsers();
      setUsers(updatedUsers);
    } catch (err) {
      setQuickPlayerMsg(`❌ ${err.message}`);
    }
  };

  // AI / Built-in News Analyze
  const handleAnalyze = async () => {
    if (!newsText.trim()) return;
    setAiLoading(true);
    setAiResult(null);
    setNewsMsg('');
    try {
      const result = await analyzeNews(newsText);
      setAiResult(result);
      if (result.headline) setNewsHeadline(result.headline);
      if (Array.isArray(result.affectedTickers) && result.affectedTickers.length > 0) {
        setSelectedTickers(result.affectedTickers);
      }
      if (typeof result.shockPercent === 'number') {
        setShockPercent(result.shockPercent);
      }
      if (result.sentiment) {
        setSentiment(result.sentiment);
      }
    } catch (err) {
      setNewsMsg(`❌ ${err.message}`);
    } finally {
      setAiLoading(false);
    }
  };

  // AI Generate News for Selected Stock(s) (and optionally publish immediately)
  const handleGenerateForSelectedStocks = async (autoPublish = false) => {
    if (selectedTickers.length === 0) {
      return setNewsMsg('❌ Please select at least one stock first.');
    }
    setAiStockGenerating(true);
    setNewsMsg('');
    try {
      const gen = await generateStockNewsWithAI(selectedTickers, aiStockDirection);
      setAiResult(gen);
      setNewsHeadline(gen.headline || '');
      setNewsBody(gen.body || '');
      setSentiment(gen.sentiment || 'neutral');
      setShockPercent(Number(gen.shockPercent || 0));

      if (autoPublish) {
        const finalShock = Number(gen.shockPercent) || 0;
        const shockAt = Date.now() + 5 * 60 * 1000;
        await publishNews({
          headline: gen.headline,
          body: gen.body || '',
          tickers: selectedTickers,
          sentiment: gen.sentiment || 'neutral',
          shockPercent: finalShock,
          aiReasoning: gen.reasoning || `AI news targeting ${selectedTickers.join(', ')}`,
          appliedAt: shockAt,
          engine: gen.engine || 'built-in-ai',
        });
        if (finalShock !== 0) {
          await scheduleNewsShock(selectedTickers, finalShock);
        }
        setNewsMsg(
          `✅ AI generated & published news for [${selectedTickers.join(', ')}]! Market shock: ${finalShock > 0 ? '+' : ''}${finalShock}% in 5 mins.`
        );
        setNewsText('');
        setNewsHeadline('');
        setNewsBody('');
        setSelectedTickers([]);
        setShockPercent(0);
        setSentiment('neutral');
        setAiResult(null);
      } else {
        setNewsMsg(`✨ AI drafted news for [${selectedTickers.join(', ')}]! Review below and click Publish.`);
      }
    } catch (err) {
      setNewsMsg(`❌ ${err.message}`);
    } finally {
      setAiStockGenerating(false);
    }
  };

  // Publish News
  const handlePublishNews = async () => {
    const finalHeadline = newsHeadline.trim() || aiResult?.headline?.trim();
    if (!finalHeadline) {
      return setNewsMsg('❌ Please enter a headline or click Analyze');
    }
    if (selectedTickers.length === 0) {
      return setNewsMsg('❌ Please select at least one affected stock');
    }
    setNewsPublishing(true);
    try {
      const finalShock = Number(shockPercent) || 0;
      const shockAt = Date.now() + 5 * 60 * 1000;

      await publishNews({
        headline: finalHeadline,
        body: newsBody || newsText,
        tickers: selectedTickers,
        sentiment: sentiment || 'neutral',
        shockPercent: finalShock,
        aiReasoning: aiResult?.reasoning || `Manual news release targeting ${selectedTickers.join(', ')}`,
        appliedAt: shockAt,
        engine: aiResult?.engine || 'manual',
      });

      // Schedule price shock
      if (selectedTickers.length > 0 && finalShock !== 0) {
        await scheduleNewsShock(selectedTickers, finalShock);
      }

      setNewsMsg(
        `✅ News published! Market will react with ${finalShock > 0 ? '+' : ''}${finalShock}% on [${selectedTickers.join(', ')}] in 5 minutes.`
      );
      setNewsText('');
      setNewsHeadline('');
      setNewsBody('');
      setSelectedTickers([]);
      setShockPercent(0);
      setSentiment('neutral');
      setAiResult(null);
    } catch (err) {
      setNewsMsg(`❌ ${err.message}`);
    } finally {
      setNewsPublishing(false);
    }
  };

  // Delete News Article
  const handleDeleteNews = async (id, headline) => {
    const ok = window.confirm(
      `Are you sure you want to delete this news article?\n\n"${headline}"\n\nAny pending stock price shock associated with this news will also be cancelled.`
    );
    if (!ok) return;
    setDeletingNewsId(id);
    try {
      await deleteNews(id);
      setAdminNewsList((prev) => prev.filter((n) => n.id !== id));
      setNewsMsg('✅ News article deleted and any pending price shock cancelled.');
    } catch (err) {
      setNewsMsg(`❌ Failed to delete news: ${err.message}`);
    } finally {
      setDeletingNewsId(null);
    }
  };

  // Trigger immediate Autonomous News Drop
  const handleTriggerAutoNews = async () => {
    setDroppingAutoNews(true);
    try {
      const res = await triggerAutonomousNewsDrop();
      if (res.success) {
        setNewsMsg(`🤖 Dropped autonomous news: "${res.article.headline}"`);
        const st = await getAutonomousNewsStatus();
        setAutoNewsStatus(st);
      }
    } catch (err) {
      setNewsMsg(`❌ Failed to drop auto news: ${err.message}`);
    } finally {
      setDroppingAutoNews(false);
    }
  };

  // ─── AI BLACK SWAN MARKET CRASH CONTROLS ─────────────────────────────────────
  const handleSelectCrashPreset = (key) => {
    setCrashPreset(key);
    if (key === 'black_monday') {
      setCrashHeadline('BLACK MONDAY MELTDOWN: Synchronized Institutional Dumping Triggers Pan-Market Circuit Breaker');
      setCrashBody('Emergency financial broadcast: Rapid currency volatility and institutional collateral calls force unprecedented asset fire sales across equities, bullion, and capital instruments.');
      setCrashStockDrop(18.0);
      setCrashCommodityDrop(9.0);
      setCrashFundDrop(8.0);
      setCrashRecoveryTicks(25);
    } else if (key === 'flash_crash') {
      setCrashHeadline('FLASH CRASH: Algorithmic Feedback Loop Plunges Bourses — Broad Equities Dumped');
      setCrashBody('High-frequency liquidity providers withdraw bids simultaneously amidst sudden geopolitical volatility, creating an instant vacuum across domestic share counters.');
      setCrashStockDrop(12.5);
      setCrashCommodityDrop(6.0);
      setCrashFundDrop(5.0);
      setCrashRecoveryTicks(15);
    } else if (key === 'central_bank') {
      setCrashHeadline('CENTRAL BANK SHOCK: Emergency 250 Bps Rate Hike Crushes Corporate Valuations');
      setCrashBody('Monetary authorities announce unprecedented emergency policy tightening to curb rampant inflation, crushing earnings multiples and sparking broad risk-off rotation.');
      setCrashStockDrop(15.0);
      setCrashCommodityDrop(7.0);
      setCrashFundDrop(6.0);
      setCrashRecoveryTicks(20);
    } else if (key === 'credit_crunch') {
      setCrashHeadline('CREDIT CRUNCH: International Ratings Agency Downgrades Sovereign Debt to Junk');
      setCrashBody('Foreign institutional investors (FIIs) trigger relentless sell-orders across large-cap leaders, industrial heavyweights, and sovereign bullion reserves.');
      setCrashStockDrop(20.0);
      setCrashCommodityDrop(12.0);
      setCrashFundDrop(10.0);
      setCrashRecoveryTicks(30);
    }
  };

  const handleGenerateCrashStory = async () => {
    setCrashAiGenerating(true);
    setCrashMsg('');
    try {
      const promptText = crashHeadline || 'A catastrophic financial meltdown hits the stock market causing widespread panic selling across all sectors and commodities.';
      const res = await analyzeNews(
        `Generate a breaking, high-impact financial market crash story: "${promptText}". Output an alarming headline and a 2-sentence market collapse summary.`
      );
      if (res.headline) setCrashHeadline(res.headline);
      if (res.reasoning) setCrashBody(res.reasoning);
      setCrashMsg('✨ AI successfully drafted breaking crash story!');
    } catch (err) {
      setCrashMsg(`⚠️ AI generation note: ${err.message}`);
    } finally {
      setCrashAiGenerating(false);
    }
  };

  const handleTriggerCrash = async () => {
    const cleanHeadline = crashHeadline.trim();
    const confirm = window.confirm(
      `💥 TOTAL MARKET CRASH WARNING:\n\n` +
      `Headline: ${cleanHeadline ? `"${cleanHeadline}"` : '(Silent — No News Post)'}\n\n` +
      `Are you sure you want to trigger this Black Swan event?\n` +
      `- ALL 30 stocks will drop by ~${crashStockDrop}%\n` +
      `- Gold & Silver will drop by ~${crashCommodityDrop}%\n` +
      `- Mutual Funds will drop by ~${crashFundDrop}%\n` +
      `- V-shaped gradual recovery will take ~${Math.round((crashRecoveryTicks * 10) / 60)} minutes (${crashRecoveryTicks} cycles)\n\n` +
      `Proceed with market plunge?`
    );
    if (!confirm) return;

    setCrashLoading(true);
    setCrashMsg('');
    try {
      const res = await adminTriggerMarketCrash({
        headline: crashHeadline,
        body: crashBody,
        stockDropPct: crashStockDrop,
        commodityDropPct: crashCommodityDrop,
        fundDropPct: crashFundDrop,
        recoveryTicks: crashRecoveryTicks,
      });
      setCrashMsg(`💥 Black Swan crash triggered! All 30 stocks, metals, and funds plunged. Slow recovery armed for ${crashRecoveryTicks} cycles.`);
      subscribeStocks(setStocks);
      getCommodities().then(setAdminCommodities);
      getMutualFunds().then(setAdminFunds);
    } catch (err) {
      setCrashMsg(`❌ Crash execution failed: ${err.message}`);
    } finally {
      setCrashLoading(false);
    }
  };

  // ─── AI BULLISH MARKET BOOM CONTROLS ─────────────────────────────────────────
  const handleSelectBoomPreset = (key) => {
    setBoomPreset(key);
    if (key === 'bull_run') {
      setBoomHeadline('HISTORIC BULL RUN: Sovereign Stimulus & Institutional Buying Spark Pan-Market Surge');
      setBoomBody('Breaking market bulletin: Sweeping pro-growth reforms and massive foreign institutional inflows trigger aggressive accumulation across equities, bullion, and mutual funds.');
      setBoomStockGain(25);
      setBoomCommodityGain(10);
      setBoomFundGain(8);
      setBoomDurationMinutes(5);
    } else if (key === 'short_squeeze') {
      setBoomHeadline('MEGA SHORT SQUEEZE: Panic Short-Covering Sends Broad Equities Skyrocketing');
      setBoomBody('Forced short-covering across major index heavyweights ignites an explosive vertical rally as buyers overwhelm order books across all sectors.');
      setBoomStockGain(50);
      setBoomCommodityGain(15);
      setBoomFundGain(15);
      setBoomDurationMinutes(2);
    } else if (key === 'mega_rally') {
      setBoomHeadline('GOLDEN ERA BREAKOUT: Record GDP Surge & Global Capital Floods Mudra Exchange');
      setBoomBody('Unprecedented economic expansion and sovereign wealth allocations lift valuations across every listed company, precious metal, and capital fund.');
      setBoomStockGain(100);
      setBoomCommodityGain(30);
      setBoomFundGain(25);
      setBoomDurationMinutes(10);
    } else if (key === 'stimulus') {
      setBoomHeadline('CENTRAL BANK RATE CUT: Surprise 150 Bps Easing Triggers Market-Wide Rally');
      setBoomBody('Monetary authorities slash benchmark lending rates to boost corporate credit and liquidity, driving immediate buying across banking, tech, and industrial counters.');
      setBoomStockGain(15);
      setBoomCommodityGain(6);
      setBoomFundGain(5);
      setBoomDurationMinutes(0);
    }
  };

  const handleGenerateBoomStory = async () => {
    setBoomAiGenerating(true);
    setBoomMsg('');
    try {
      const promptText = boomHeadline || 'A massive economic stimulus and record institutional buying spark a historic bull rally across all stocks and commodities.';
      const res = await analyzeNews(
        `Generate a breaking, high-impact bullish market rally story: "${promptText}". Output an exciting positive headline and a 2-sentence market boom summary.`
      );
      if (res.headline) setBoomHeadline(res.headline);
      if (res.reasoning) setBoomBody(res.reasoning);
      setBoomMsg('✨ AI successfully drafted breaking boom story!');
    } catch (err) {
      setBoomMsg(`⚠️ AI generation note: ${err.message}`);
    } finally {
      setBoomAiGenerating(false);
    }
  };

  const handleTriggerBoom = async () => {
    const cleanHeadline = boomHeadline.trim();
    const mins = Math.max(0, parseInt(boomDurationMinutes, 10) || 0);
    const modeDesc = mins > 0 ? `Gradual AI Rally over ${mins} minute(s)` : 'INSTANT Boom';
    const confirm = window.confirm(
      `🚀 TOTAL MARKET BOOM CONFIRMATION:\n\n` +
      `Headline: ${cleanHeadline ? `"${cleanHeadline}"` : '(Silent — No News Post)'}\n` +
      `Timing: ${modeDesc}\n\n` +
      `- ALL 30 stocks will rise by ~+${boomStockGain}%\n` +
      `- Gold & Silver will rise by ~+${boomCommodityGain}%\n` +
      `- Mutual Funds will rise by ~+${boomFundGain}%\n\n` +
      `Proceed with market boom?`
    );
    if (!confirm) return;

    setBoomLoading(true);
    setBoomMsg('');
    try {
      await adminTriggerMarketBoom({
        headline: boomHeadline,
        body: boomBody,
        stockGainPct: boomStockGain,
        commodityGainPct: boomCommodityGain,
        fundGainPct: boomFundGain,
        durationMinutes: mins,
      });
      setBoomMsg(
        mins > 0
          ? `🚀 Timed Market Boom armed! All 30 stocks will rally +${boomStockGain}% smoothly over ${mins} minute(s).`
          : `🚀 Instant Market Boom executed! All 30 stocks, metals, and funds surged.`
      );
      subscribeStocks(setStocks);
      getCommodities().then(setAdminCommodities);
      getMutualFunds().then(setAdminFunds);
    } catch (err) {
      setBoomMsg(`❌ Boom execution failed: ${err.message}`);
    } finally {
      setBoomLoading(false);
    }
  };

  // ─── USER MODERATION CONTROLS (LEADERBOARD HIDE & PURGE) ────────────────────
  const handleToggleLeaderboardVisibility = async (user) => {
    const willHide = !user.isHiddenFromLeaderboard;
    const confirm = window.confirm(
      willHide
        ? `Hide ${user.name} (${user.participantId}) from the public leaderboard? Other participants will no longer see this user.`
        : `Make ${user.name} (${user.participantId}) visible on the public leaderboard again?`
    );
    if (!confirm) return;

    try {
      await adminToggleLeaderboardVisibility(user.uid || user.id, willHide);
      setUserModerationMsg(willHide ? `🙈 ${user.name} is now hidden from leaderboard.` : `👁️ ${user.name} is now visible on leaderboard.`);
      const updated = await getAllUsers();
      setUsers(updated);
    } catch (err) {
      setUserModerationMsg(`❌ ${err.message}`);
    }
  };

  const handleDeleteUserDirect = async (user) => {
    const confirm = window.confirm(
      `⚠️ PERMANENT USER PURGE\n\nAre you sure you want to permanently delete:\n- ${user.name} (${user.participantId})\n\nThis will wipe all their holdings, trades, savings, and account permanently!`
    );
    if (!confirm) return;

    const typed = window.prompt(`Type "DELETE" to confirm purging ${user.participantId}:`);
    if (typed !== 'DELETE') {
      alert('Deletion cancelled.');
      return;
    }

    try {
      await adminDeleteUser(user.uid || user.id);
      setUserModerationMsg(`🗑️ Participant ${user.name} (${user.participantId}) was permanently deleted.`);
      const updated = await getAllUsers();
      setUsers(updated);
    } catch (err) {
      setUserModerationMsg(`❌ ${err.message}`);
    }
  };

  const handleDelistStock = async (ticker, stockName = '') => {
    const label = stockName ? `${ticker} (${stockName})` : ticker;
    const ok = window.confirm(
      `🗑️ DELIST STOCK WARNING:\n\nAre you sure you want to permanently delist ${label}?\n\n• Open student holdings will be settled at current price.\n• The stock will be removed from the Market & Price Engine.`
    );
    if (!ok) return;

    try {
      const res = await adminDelistStock(ticker);
      if (overrideTicker === ticker) {
        setOverrideTicker('');
        setOverridePrice('');
      }
      setStocks((prev) => prev.filter((s) => s.ticker !== ticker));
      setOverrideMsg(
        `🗑️ Delisted ${ticker}! Settled ${res?.settled_holders || 0} holder(s) @ 🪙${Number(res?.settled_price || 0).toFixed(2)}.`
      );
    } catch (err) {
      alert(`❌ Delist failed: ${err.message}`);
    }
  };

  const handleToggleForceLossDirect = async (targetUid, label) => {
    const isCurrentlyOn = forceLossIds.has(targetUid);
    const next = !isCurrentlyOn;
    const msg = next
      ? `Enable FORCE LOSS for ${label}?\n\nAll buy & sell trades they execute will result in a loss to normalize the market.`
      : `Turn OFF Force Loss for ${label}?`;
    if (!window.confirm(msg)) return;
    try {
      await adminToggleForceLoss(targetUid, next);
      setForceLossIds((prev) => {
        const copy = new Set(prev);
        if (next) copy.add(targetUid);
        else copy.delete(targetUid);
        return copy;
      });
    } catch (err) {
      alert(`❌ ${err.message}`);
    }
  };

  // Seed Stocks
  const handleSeed = async () => {
    try {
      await seedStocks(COMPANIES);
      alert('✅ All 30 stocks seeded to Supabase!');
    } catch (err) {
      alert(`❌ Error seeding stocks: ${err.message}`);
    }
  };

  // Master Market ON / OFF Toggle (strictly manual, never self-starts when OFF)
  const handleToggleMarketPower = async (turnOn) => {
    setPowerToggling(true);
    setEventMsg('');
    try {
      const res = await adminToggleMarketPower(turnOn);
      setEventMsg(
        turnOn
          ? '🟢 Market Master Switch turned ON.'
          : '🔴 Market Master Switch turned OFF. Trading & ticks are halted and will NOT self-start.'
      );
      if (res) {
        setEventConfig((prev) => ({
          ...(prev || {}),
          isActive: res.is_active,
          isPaused: res.is_paused,
          isOpen: res.is_open,
        }));
      }
    } catch (err) {
      setEventMsg(`❌ ${err.message}`);
    } finally {
      setPowerToggling(false);
    }
  };

  // Event Setup (Calendar Start / End + Auto-Schedule)
  const handleSetEvent = async () => {
    setEventMsg('');
    try {
      const isMasterOn = eventConfig ? eventConfig.isActive !== false && !eventConfig.isPaused : true;
      const res = await adminSetMarketEventConfig({
        isActive: isMasterOn,
        isPaused: !isMasterOn,
        startDate: eventStart ? new Date(eventStart).toISOString() : null,
        endDate: eventEnd ? new Date(eventEnd).toISOString() : null,
        autoSchedule,
        closeStartTime: closeStartTime || null,
        closeEndTime: closeEndTime || null,
      });
      setEventMsg('✅ Calendar schedule & market config saved!');
      if (res) {
        setEventConfig((prev) => ({
          ...(prev || {}),
          isActive: res.is_active,
          isPaused: res.is_paused,
          isOpen: res.is_open,
          startDate: res.start_date,
          endDate: res.end_date,
          autoSchedule: res.auto_schedule,
          closeStartTime: res.close_start_time || '',
          closeEndTime: res.close_end_time || '',
        }));
      }
    } catch (err) {
      setEventMsg(`❌ Error: ${err.message}`);
    }
  };

  const handleManualCommodityCycle = async () => {
    await runCommodityCycle();
    const updated = await getCommodities();
    setAdminCommodities(updated);
    alert('✅ Commodity prices updated!');
  };

  const handleManualMFCycle = async () => {
    await runMutualFundCycle();
    const updated = await getMutualFunds();
    setAdminFunds(updated);
    alert('✅ Mutual Fund NAVs updated!');
  };

  const tabs = [
    { id: 'god', label: '⚡ God Mode' },
    { id: 'news', label: '📰 News Publisher' },
    { id: 'finance', label: '🏦 Finance Control' },
    { id: 'trades', label: '📋 Trade Feed' },
    { id: 'board', label: '🏆 Leaderboard' },
    { id: 'players', label: '👥 Players' },
    { id: 'setup', label: '⚙️ Setup' },
  ];

  return (
    <div className="max-w-6xl mx-auto px-4 py-6">
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-3xl font-black text-white">
            ⚡ <span className="text-mudra-gold">God Panel</span>
          </h1>
          <p className="text-mudra-muted text-sm">God Admin Control Suite — 999 Crore Mudra Capital</p>
        </div>

        {/* Master Market ON / OFF Control */}
        {(() => {
          const isMasterOn = eventConfig ? eventConfig.isActive !== false && !eventConfig.isPaused : true;
          const isOpen = eventConfig ? eventConfig.isOpen : true;
          return (
            <div
              className={`card flex flex-wrap items-center gap-3 px-4 py-2.5 ${
                isOpen
                  ? 'border-emerald-500/30 bg-emerald-950/20'
                  : 'border-red-500/40 bg-red-950/25'
              }`}
            >
              <div
                className={`w-2.5 h-2.5 rounded-full ${
                  isOpen ? 'bg-mudra-green animate-ping' : 'bg-red-500'
                }`}
              />
              <div className="text-xs">
                <div className="font-bold text-white flex items-center gap-1.5">
                  <span>{isOpen ? 'Market LIVE' : !isMasterOn ? 'Market OFF (Manual)' : 'Market CLOSED (Schedule)'}</span>
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded font-mono font-bold ${
                      isOpen
                        ? 'text-emerald-300 bg-emerald-900/50'
                        : 'text-red-300 bg-red-900/50'
                    }`}
                  >
                    {isOpen ? 'ON' : 'OFF'}
                  </span>
                </div>
                <div className="text-mudra-muted text-[11px] mt-0.5">
                  {!isMasterOn
                    ? 'Halted — will NOT self-start'
                    : eventConfig?.autoSchedule && eventConfig?.startDate && new Date() < new Date(eventConfig.startDate)
                    ? `Opens: ${new Date(eventConfig.startDate).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`
                    : eventConfig?.autoSchedule && eventConfig?.endDate
                    ? `Closes: ${new Date(eventConfig.endDate).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`
                    : 'Live 10s ticks'}
                </div>
              </div>
              <button
                type="button"
                disabled={powerToggling}
                onClick={() => handleToggleMarketPower(!isMasterOn)}
                className={`text-xs px-3 py-1.5 rounded-lg font-bold transition-all border ${
                  isMasterOn
                    ? 'bg-red-600/20 text-red-300 border-red-500/50 hover:bg-red-600/35'
                    : 'bg-emerald-600/25 text-emerald-300 border-emerald-500/50 hover:bg-emerald-600/40'
                } disabled:opacity-50`}
                title={isMasterOn ? 'Turn Market OFF (Halts all ticks & trading)' : 'Turn Market ON'}
              >
                {powerToggling ? '...' : isMasterOn ? '🛑 Turn OFF' : '▶️ Turn ON'}
              </button>
              {isMasterOn && !isOpen && (
                <button
                  type="button"
                  disabled={powerToggling}
                  onClick={async () => {
                    setPowerToggling(true);
                    try {
                      const res = await adminSetMarketEventConfig({
                        isActive: true,
                        isPaused: false,
                        startDate: eventConfig?.startDate || null,
                        endDate: eventConfig?.endDate || null,
                        autoSchedule: false,
                        closeStartTime: eventConfig?.closeStartTime || null,
                        closeEndTime: eventConfig?.closeEndTime || null,
                      });
                      setAutoSchedule(false);
                      if (res) {
                        setEventConfig((prev) => ({
                          ...(prev || {}),
                          isActive: true,
                          isPaused: false,
                          autoSchedule: false,
                          isOpen: res.is_open,
                        }));
                      }
                    } catch (err) {
                      alert(`❌ ${err.message}`);
                    } finally {
                      setPowerToggling(false);
                    }
                  }}
                  className="text-xs px-3 py-1.5 rounded-lg font-bold bg-emerald-600/25 text-emerald-300 border border-emerald-500/50 hover:bg-emerald-600/40 transition-all"
                  title="Disable auto-schedule and open the market immediately"
                >
                  🔓 Open Now
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  const ok = await runPriceCycle();
                  if (!ok) {
                    alert('🛑 Market is currently CLOSED (or cooldown active). Turn ON the market first!');
                    return;
                  }
                  setLastCycle(new Date());
                  alert('⚡ Market tick executed!');
                }}
                className="btn-outline text-xs px-2.5 py-1.5 text-mudra-gold border-mudra-gold/40 hover:bg-mudra-gold/10 font-bold"
                title="Force immediate price update"
              >
                ⚡ Force Tick
              </button>
            </div>
          );
        })()}
      </div>

      {/* Tabs */}
      <div className="flex gap-2 flex-wrap mb-6">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setActiveTab(t.id)}
            className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all ${
              activeTab === t.id
                ? t.id === 'god'
                  ? 'bg-amber-500 text-black font-black shadow-lg shadow-amber-500/25 border border-amber-400'
                  : 'bg-mudra-accent text-white'
                : 'bg-mudra-card border border-mudra-border text-mudra-muted hover:text-white'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ── ⚡ GOD MODE ── */}
      {(activeTab === 'god' || activeTab === 'market') && (
        <div className="space-y-6">
          {/* Top Grid: God Trade & Direct Price Override */}
          <div className="grid md:grid-cols-2 gap-6">
            {/* 1. 💰 God Trade (Volume Pump / Dump) */}
            <div className="card space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-mudra-gold text-lg flex items-center gap-1.5">
                  <span>💰</span> God Trade (Volume Mover)
                </h2>
                <span className="text-[11px] font-mono text-emerald-400 bg-emerald-950/40 border border-emerald-500/30 px-2 py-0.5 rounded">
                  999 Crore Capital
                </span>
              </div>
              <p className="text-mudra-muted text-xs">
                Pump or dump any stock realistically using massive admin volume. Buys push prices up; sells push prices down.
              </p>

              <div className="space-y-3">
                <div>
                  <label className="text-xs text-mudra-muted block mb-1">Select Company</label>
                  <select
                    className="input text-sm"
                    value={godTicker}
                    onChange={(e) => setGodTicker(e.target.value)}
                  >
                    <option value="">-- Select company --</option>
                    {stocks.map((s) => (
                      <option key={s.ticker} value={s.ticker}>
                        {s.ticker} – {s.name} (🪙{s.currentPrice?.toFixed(2)})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="text-xs text-mudra-muted block mb-1">
                    Amount (Mudra Coins)
                  </label>
                  <input
                    type="number"
                    className="input text-sm font-mono"
                    placeholder="e.g. 10000000 (1 Crore)"
                    value={godAmount}
                    onChange={(e) => setGodAmount(e.target.value)}
                  />
                  <div className="flex gap-2 mt-1">
                    {['1000000', '10000000', '100000000', '1000000000'].map((v) => (
                      <button
                        key={v}
                        onClick={() => setGodAmount(v)}
                        className="text-xs text-mudra-accent hover:underline font-mono"
                      >
                        {parseInt(v) >= 10000000
                          ? `${parseInt(v) / 10000000}Cr`
                          : `${parseInt(v) / 100000}L`}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex gap-2">
                  <button
                    onClick={() => setGodType('buy')}
                    className={`flex-1 py-2 rounded-lg font-bold text-xs transition-all ${
                      godType === 'buy'
                        ? 'bg-mudra-green text-black shadow-md'
                        : 'bg-mudra-bg border border-mudra-border text-mudra-muted hover:text-white'
                    }`}
                  >
                    📈 Pump (Buy Order)
                  </button>
                  <button
                    onClick={() => setGodType('sell')}
                    className={`flex-1 py-2 rounded-lg font-bold text-xs transition-all ${
                      godType === 'sell'
                        ? 'bg-mudra-red text-white shadow-md'
                        : 'bg-mudra-bg border border-mudra-border text-mudra-muted hover:text-white'
                    }`}
                  >
                    📉 Dump (Sell Order)
                  </button>
                </div>

                <button onClick={handleGodTrade} className="btn-primary w-full py-2.5 font-bold text-sm shadow-md">
                  Execute God Volume Trade 🔱
                </button>

                {godMsg && (
                  <div
                    className={`text-xs rounded-lg p-2 font-semibold ${
                      godMsg.startsWith('✅')
                        ? 'text-mudra-green bg-emerald-950/40 border border-emerald-500/30'
                        : 'text-mudra-red bg-red-950/40 border border-red-500/30'
                    }`}
                  >
                    {godMsg}
                  </div>
                )}
              </div>
            </div>

            {/* 2. 🎯 God Company Price Control: Direct Set & AI Shift to Target */}
            <div className="card space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-mudra-gold text-lg flex items-center gap-1.5">
                  <span>🎯</span> Company Price Setter
                </h2>
                <div className="flex gap-1 bg-mudra-bg p-0.5 rounded-lg border border-mudra-border">
                  <button
                    type="button"
                    onClick={() => setPriceSetMode('direct')}
                    className={`px-2 py-0.5 text-xs rounded-md font-bold transition-all ${
                      priceSetMode === 'direct'
                        ? 'bg-amber-500 text-black shadow'
                        : 'text-mudra-muted hover:text-white'
                    }`}
                  >
                    ⚡ Direct Set
                  </button>
                  <button
                    type="button"
                    onClick={() => setPriceSetMode('move')}
                    className={`px-2 py-0.5 text-xs rounded-md font-bold transition-all ${
                      priceSetMode === 'move'
                        ? 'bg-mudra-accent text-white shadow'
                        : 'text-mudra-muted hover:text-white'
                    }`}
                  >
                    🤖 Move to Target
                  </button>
                </div>
              </div>

              <p className="text-mudra-muted text-xs">
                {priceSetMode === 'direct' ? (
                  <span>
                    <strong className="text-amber-400">⚡ Direct Set Mode:</strong> Sets the stock price to your target immediately across all users.
                  </span>
                ) : (
                  <span>
                    <strong className="text-mudra-accent">🤖 Move to Target Mode:</strong> Instructs the AI engine to shift the market price smoothly towards your target cycle-by-cycle with organic candles.
                  </span>
                )}
              </p>

              <div className="space-y-3">
                <div>
                  <label className="text-xs text-mudra-muted block mb-1">Select Target Stock</label>
                  <select
                    className="input text-sm"
                    value={overrideTicker}
                    onChange={(e) => {
                      setOverrideTicker(e.target.value);
                      const st = stocks.find((s) => s.ticker === e.target.value);
                      if (st) setOverridePrice(st.currentPrice?.toString() || '');
                    }}
                  >
                    <option value="">-- Choose company --</option>
                    {stocks.map((s) => {
                      const shockAtNum = Number(s.pendingShockAt);
                      const isDrifting = s.pendingShock !== null && (shockAtNum < 0 || shockAtNum === 1);
                      return (
                        <option key={s.ticker} value={s.ticker}>
                          {s.ticker} – {s.name} (Now: 🪙{s.currentPrice?.toFixed(2)}){isDrifting ? ` 🤖 [Target: 🪙${s.pendingShock}]` : ''}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="text-xs text-mudra-muted">
                      {priceSetMode === 'direct' ? 'New Price' : 'Target Price to Shift To'} (Mudra Coins)
                    </label>
                    {overrideTicker && (
                      <span className="text-[11px] text-mudra-gold font-mono">
                        Current: 🪙{stocks.find((s) => s.ticker === overrideTicker)?.currentPrice?.toFixed(2) || '--'}
                      </span>
                    )}
                  </div>
                  <input
                    type="number"
                    step="0.01"
                    min="1"
                    className="input text-sm font-mono"
                    placeholder="e.g. 750.00"
                    value={overridePrice}
                    onChange={(e) => setOverridePrice(e.target.value)}
                  />

                  {/* Quick percentage adjustment shortcuts */}
                  {overrideTicker && (
                    <div className="flex gap-1.5 mt-1.5 flex-wrap">
                      {[
                        { label: '+25%', factor: 1.25 },
                        { label: '+50%', factor: 1.5 },
                        { label: '+100%', factor: 2.0 },
                        { label: '-25%', factor: 0.75 },
                        { label: '-50%', factor: 0.5 },
                      ].map((adj) => (
                        <button
                          key={adj.label}
                          type="button"
                          onClick={() => {
                            const cur = stocks.find((s) => s.ticker === overrideTicker)?.currentPrice || 100;
                            setOverridePrice((cur * adj.factor).toFixed(2));
                          }}
                          className="text-[11px] px-2 py-0.5 rounded bg-mudra-bg border border-mudra-border text-mudra-muted hover:text-white"
                        >
                          {adj.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* ⏱️ Timing Configuration (Only when priceSetMode is 'move') */}
                {priceSetMode === 'move' && (
                  <div className="space-y-2 bg-purple-950/20 border border-purple-500/20 rounded-xl p-3">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-semibold text-purple-200 flex items-center gap-1.5">
                        <span>⏱️</span> Target Reach Timing
                      </label>
                      <div className="flex gap-1 bg-black/40 p-0.5 rounded-lg border border-purple-500/30">
                        <button
                          type="button"
                          onClick={() => setTargetTimeMode('duration')}
                          className={`px-2 py-0.5 text-[11px] rounded font-medium transition-all ${
                            targetTimeMode === 'duration'
                              ? 'bg-mudra-accent text-white shadow'
                              : 'text-mudra-muted hover:text-white'
                          }`}
                        >
                          Duration (Mins)
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setTargetTimeMode('exact_time');
                            if (!targetExactTime) {
                              const d = new Date(Date.now() + 15 * 60 * 1000);
                              const hh = String(d.getHours()).padStart(2, '0');
                              const mm = String(d.getMinutes()).padStart(2, '0');
                              setTargetExactTime(`${hh}:${mm}`);
                            }
                          }}
                          className={`px-2 py-0.5 text-[11px] rounded font-medium transition-all ${
                            targetTimeMode === 'exact_time'
                              ? 'bg-mudra-accent text-white shadow'
                              : 'text-mudra-muted hover:text-white'
                          }`}
                        >
                          Exact Clock Time
                        </button>
                      </div>
                    </div>

                    {targetTimeMode === 'duration' ? (
                      <div className="space-y-2">
                        {/* Quick duration presets */}
                        <div className="grid grid-cols-5 gap-1.5">
                          {[
                            { label: '2 min', val: '2' },
                            { label: '5 min', val: '5' },
                            { label: '10 min', val: '10' },
                            { label: '15 min', val: '15' },
                            { label: '30 min', val: '30' },
                          ].map((preset) => (
                            <button
                              key={preset.val}
                              type="button"
                              onClick={() => setTargetDurationMinutes(preset.val)}
                              className={`py-1 text-xs rounded border transition-all ${
                                targetDurationMinutes === preset.val
                                  ? 'bg-mudra-accent text-white font-bold border-purple-400 shadow-sm'
                                  : 'bg-mudra-bg border-mudra-border text-mudra-muted hover:text-white'
                              }`}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>

                        <div className="flex items-center gap-2">
                          <label className="text-[11px] text-mudra-muted whitespace-nowrap">Custom Duration:</label>
                          <input
                            type="number"
                            min="1"
                            max="720"
                            className="input text-xs font-mono py-1 flex-1"
                            placeholder="e.g. 10"
                            value={targetDurationMinutes}
                            onChange={(e) => setTargetDurationMinutes(e.target.value)}
                          />
                          <span className="text-xs text-mudra-muted">minutes</span>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <label className="text-[11px] text-mudra-muted whitespace-nowrap">Reach Price At:</label>
                          <input
                            type="time"
                            className="input text-xs font-mono py-1 flex-1"
                            value={targetExactTime}
                            onChange={(e) => setTargetExactTime(e.target.value)}
                          />
                        </div>
                        <p className="text-[10px] text-mudra-muted">
                          Stock will organically reach the target price precisely by this clock time.
                        </p>
                      </div>
                    )}

                    {/* Live AI Drift Preview */}
                    {overrideTicker && overridePrice && (
                      <div className="bg-black/40 rounded-lg p-2 text-[11px] font-mono border border-purple-500/20 text-purple-200">
                        {(() => {
                          const cur = stocks.find((s) => s.ticker === overrideTicker)?.currentPrice || 0;
                          const target = parseFloat(overridePrice) || 0;
                          const diff = target - cur;
                          const pct = cur > 0 ? ((diff / cur) * 100).toFixed(1) : 0;
                          let mins = Number(targetDurationMinutes) || 10;
                          if (targetTimeMode === 'exact_time' && targetExactTime) {
                            const [hh, mm] = targetExactTime.split(':').map(Number);
                            const d = new Date();
                            d.setHours(hh, mm, 0, 0);
                            if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
                            mins = Math.max(1, Math.round((d.getTime() - Date.now()) / 60000));
                          }
                          const cycles = Math.max(1, Math.round((mins * 60) / 30));
                          const perCycle = (diff / cycles).toFixed(2);
                          return (
                            <div className="space-y-0.5">
                              <div className="flex justify-between">
                                <span className="text-mudra-muted">Trajectory:</span>
                                <span className={diff >= 0 ? 'text-mudra-green font-bold' : 'text-mudra-red font-bold'}>
                                  🪙{cur.toFixed(2)} → 🪙{target.toFixed(2)} ({diff >= 0 ? '+' : ''}{pct}%)
                                </span>
                              </div>
                              <div className="flex justify-between">
                                <span className="text-mudra-muted">Target Time:</span>
                                <span className="text-white">~{mins} mins ({cycles} cycles of 30s)</span>
                              </div>
                              <div className="flex justify-between">
                                <span className="text-mudra-muted">Pace:</span>
                                <span className="text-mudra-gold">{perCycle >= 0 ? '+' : ''}🪙{perCycle} / cycle</span>
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex gap-2">
                  <button
                    onClick={handleOverridePrice}
                    disabled={!overrideTicker || !overridePrice}
                    className={`flex-1 py-2.5 font-bold text-sm shadow-md rounded-lg transition-all ${
                      priceSetMode === 'direct'
                        ? 'bg-amber-500 hover:bg-amber-400 text-black shadow-amber-500/20'
                        : 'bg-mudra-accent hover:bg-purple-600 text-white shadow-purple-500/20'
                    }`}
                  >
                    {priceSetMode === 'direct'
                      ? '⚡ Set Price Instantly 🔱'
                      : '🤖 Shift Market to This Price (AI Drift) 📈'}
                  </button>
                  {overrideTicker && (
                    <button
                      type="button"
                      onClick={() => {
                        const st = stocks.find((s) => s.ticker === overrideTicker);
                        handleDelistStock(overrideTicker, st?.name);
                      }}
                      className="px-3 py-2.5 rounded-lg text-xs font-bold border border-red-500/50 text-red-300 bg-red-950/40 hover:bg-red-900/60 transition-all shrink-0"
                      title={`Delist ${overrideTicker} from the market`}
                    >
                      🗑️ Delist
                    </button>
                  )}
                </div>

                {overrideMsg && (
                  <div
                    className={`text-xs rounded-lg p-2 font-semibold ${
                      overrideMsg.startsWith('✅') || overrideMsg.startsWith('⚡') || overrideMsg.startsWith('🤖')
                        ? 'text-mudra-green bg-emerald-950/40 border border-emerald-500/30'
                        : 'text-mudra-red bg-red-950/40 border border-red-500/30'
                    }`}
                  >
                    {overrideMsg}
                  </div>
                )}

                {/* Active AI Target Shifts Monitor */}
                {stocks.some((s) => s.pendingShock !== null && (Number(s.pendingShockAt) < 0 || Number(s.pendingShockAt) === 1)) && (
                  <div className="pt-2 border-t border-mudra-border/50 space-y-1.5">
                    <span className="text-[11px] font-bold text-mudra-accent flex items-center gap-1">
                      <span>🤖</span> Active AI Price Shifts in Progress:
                    </span>
                    <div className="space-y-1.5 max-h-[140px] overflow-y-auto">
                      {stocks
                        .filter((s) => s.pendingShock !== null && (Number(s.pendingShockAt) < 0 || Number(s.pendingShockAt) === 1))
                        .map((s) => {
                          const shockAt = Number(s.pendingShockAt);
                          const deadline = shockAt < 0 ? Math.abs(shockAt) : null;
                          const remainingMs = deadline ? Math.max(0, deadline - clock) : null;
                          const remainingMins = remainingMs !== null ? Math.floor(remainingMs / 60000) : null;
                          const remainingSecs = remainingMs !== null ? Math.floor((remainingMs % 60000) / 1000) : null;
                          const deadlineTimeStr = deadline ? new Date(deadline).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;

                          return (
                            <div
                              key={s.ticker}
                              className="flex items-center justify-between p-2 rounded-lg bg-purple-950/30 border border-purple-500/30 text-xs gap-2"
                            >
                              <div className="flex flex-col">
                                <span className="font-mono font-bold text-white flex items-center gap-1">
                                  {s.ticker}
                                  <span className="text-[10px] font-normal text-mudra-muted">({s.name})</span>
                                </span>
                                <span className="text-[11px] text-mudra-muted">
                                  🪙{s.currentPrice?.toFixed(2)} → <strong className="text-emerald-400">🪙{s.pendingShock}</strong>
                                </span>
                              </div>

                              <div className="flex items-center gap-3">
                                {deadline ? (
                                  <div className="text-right">
                                    <div className="text-[11px] font-mono text-purple-200">
                                      {remainingMs <= 0 ? '🏁 Finalizing' : `⏱️ ${remainingMins}m ${remainingSecs}s`}
                                    </div>
                                    <div className="text-[10px] text-mudra-muted">
                                      reach {deadlineTimeStr}
                                    </div>
                                  </div>
                                ) : (
                                  <span className="text-[10px] text-purple-300">Drifting</span>
                                )}
                                <button
                                  onClick={() => handleCancelTargetShift(s.ticker)}
                                  className="px-2 py-1 rounded bg-red-950/50 hover:bg-red-900/60 border border-red-500/30 text-[10px] text-red-300 font-bold"
                                >
                                  ✕ Cancel
                                </button>
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 💥 AI BLACK SWAN MARKET CRASH ENGINE */}
          <div className="card bg-gradient-to-br from-red-950/40 via-mudra-surface to-amber-950/20 border-2 border-red-500/50 p-5 rounded-2xl shadow-2xl space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-red-500/30 pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-2xl animate-pulse">💥</span>
                  <h2 className="text-lg font-black text-red-400 uppercase tracking-wider flex items-center gap-2">
                    AI Market Crash (Black Swan Event)
                  </h2>
                  <span className="bg-red-500/20 text-red-300 border border-red-500/40 text-[10px] font-black px-2 py-0.5 rounded uppercase">
                    God Disaster Tool
                  </span>
                </div>
                <p className="text-xs text-mudra-muted mt-0.5">
                  Generates dramatic breaking financial panic news that instantly crashes all 30 equities, gold, silver, and mutual funds — then initiates an organic V-shaped upward recovery.
                </p>
              </div>

              {/* Quick Presets */}
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs font-bold text-mudra-muted mr-1">Presets:</span>
                {[
                  { id: 'black_monday', label: '🩸 Black Monday (-18%)' },
                  { id: 'flash_crash', label: '⚡ Flash Crash (-12%)' },
                  { id: 'central_bank', label: '🏛️ Rate Shock (-15%)' },
                  { id: 'credit_crunch', label: '📉 Sovereign Default (-20%)' },
                ].map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleSelectCrashPreset(p.id)}
                    className={`text-xs px-2.5 py-1 rounded-lg font-semibold transition-all ${
                      crashPreset === p.id
                        ? 'bg-red-600 text-white shadow-lg font-bold shadow-red-600/30'
                        : 'bg-mudra-bg border border-mudra-border text-mudra-muted hover:text-white'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {/* News Generation Row */}
            <div className="grid md:grid-cols-3 gap-4">
              {/* Left 2 Cols: Headline & Story */}
              <div className="md:col-span-2 space-y-3">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-red-300 flex items-center gap-1.5">
                      <span>📢</span> Breaking Crash News Headline
                    </label>
                    <button
                      type="button"
                      disabled={crashAiGenerating}
                      onClick={handleGenerateCrashStory}
                      className="text-xs text-mudra-gold hover:text-amber-300 font-bold flex items-center gap-1 bg-mudra-gold/10 hover:bg-mudra-gold/20 px-2 py-0.5 rounded border border-mudra-gold/30 transition-all"
                    >
                      {crashAiGenerating ? '🤖 AI Writing...' : '🤖 Ask AI to Write Crisis Story'}
                    </button>
                  </div>
                  <input
                    type="text"
                    className="input font-semibold text-sm text-red-200 border-red-500/40 focus:border-red-400 bg-black/50"
                    placeholder="e.g. BREAKING: Panic Sweeps Domestic Exchanges As Apex Liquidity Freezes..."
                    value={crashHeadline}
                    onChange={(e) => setCrashHeadline(e.target.value)}
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-mudra-muted block mb-1">
                    Detailed Economic Dispatch / Broadcast Body
                  </label>
                  <textarea
                    rows={2}
                    className="input text-xs text-mudra-muted border-red-500/30 bg-black/40 resize-none"
                    placeholder="Detailed crisis narrative explaining why the financial sector and commodities are crashing..."
                    value={crashBody}
                    onChange={(e) => setCrashBody(e.target.value)}
                  />
                </div>
              </div>

              {/* Right Col: Crash Impact Controls */}
              <div className="space-y-3 bg-black/40 border border-red-500/30 rounded-xl p-3.5">
                <div className="text-xs font-bold text-white uppercase tracking-wider flex items-center justify-between border-b border-mudra-border/50 pb-1.5">
                  <span>📉 Plunge Calibration</span>
                  <span className="text-[10px] text-amber-400 font-mono">Synchronized Shock</span>
                </div>

                <div className="space-y-2 text-xs">
                  <div>
                    <div className="flex justify-between font-mono mb-1">
                      <span className="text-mudra-muted">Equities (All 30 Stocks):</span>
                      <span className="text-red-400 font-bold">-{crashStockDrop}%</span>
                    </div>
                    <input
                      type="range"
                      min="5"
                      max="95"
                      step="1"
                      value={crashStockDrop}
                      onChange={(e) => setCrashStockDrop(Number(e.target.value))}
                      className="w-full accent-red-500 cursor-pointer"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between font-mono mb-1">
                      <span className="text-mudra-muted">Commodities (Gold & Silver):</span>
                      <span className="text-amber-400 font-bold">-{crashCommodityDrop}%</span>
                    </div>
                    <input
                      type="range"
                      min="2"
                      max="85"
                      step="1"
                      value={crashCommodityDrop}
                      onChange={(e) => setCrashCommodityDrop(Number(e.target.value))}
                      className="w-full accent-amber-500 cursor-pointer"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between font-mono mb-1">
                      <span className="text-mudra-muted">Mutual Funds (NAV):</span>
                      <span className="text-purple-300 font-bold">-{crashFundDrop}%</span>
                    </div>
                    <input
                      type="range"
                      min="2"
                      max="85"
                      step="1"
                      value={crashFundDrop}
                      onChange={(e) => setCrashFundDrop(Number(e.target.value))}
                      className="w-full accent-purple-500 cursor-pointer"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between font-mono mb-1">
                      <span className="text-mudra-muted">V-Recovery Pace:</span>
                      <span className="text-emerald-400 font-bold">{crashRecoveryTicks} ticks (~{Math.round((crashRecoveryTicks * 10) / 60)} min)</span>
                    </div>
                    <input
                      type="range"
                      min="10"
                      max="80"
                      step="5"
                      value={crashRecoveryTicks}
                      onChange={(e) => setCrashRecoveryTicks(Number(e.target.value))}
                      className="w-full accent-emerald-500 cursor-pointer"
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Execution CTA & Feedback */}
            <div className="pt-2 flex flex-col sm:flex-row items-center justify-between gap-3 border-t border-red-500/30">
              <div className="text-xs text-mudra-muted flex items-center gap-2">
                <span className="text-amber-400 font-bold">⚠️ Caution:</span>
                <span>Instantly executes price drop across all assets and posts breaking news story.</span>
              </div>

              <button
                type="button"
                disabled={crashLoading}
                onClick={handleTriggerCrash}
                className="btn-red w-full sm:w-auto px-6 py-2.5 font-black text-sm uppercase tracking-wider flex items-center justify-center gap-2 bg-gradient-to-r from-red-600 to-rose-700 hover:from-red-500 hover:to-rose-600 shadow-xl shadow-red-950/80 border border-red-400/50 rounded-lg"
              >
                <span>💥</span>
                <span>{crashLoading ? 'Executing Market Plunge...' : 'TRIGGER TOTAL MARKET CRASH 🩸'}</span>
              </button>
            </div>

            {crashMsg && (
              <div
                className={`text-xs rounded-xl p-3 font-semibold flex items-center gap-2 ${
                  crashMsg.startsWith('💥') || crashMsg.startsWith('✨')
                    ? 'text-emerald-300 bg-emerald-950/60 border border-emerald-500/40'
                    : 'text-red-300 bg-red-950/60 border border-red-500/40'
                }`}
              >
                <span>{crashMsg.startsWith('💥') ? '🚀' : 'ℹ️'}</span>
                <span>{crashMsg}</span>
              </div>
            )}
          </div>

          {/* 2b. 🚀 AI MARKET BOOM (BULLISH RALLY & RECOVERY ENGINE) */}
          <div className="card border-emerald-500/50 bg-gradient-to-br from-emerald-950/35 via-mudra-card to-teal-950/20 space-y-4 shadow-xl shadow-emerald-950/30">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-emerald-500/30 pb-3">
              <div>
                <h2 className="font-black text-emerald-400 text-lg flex items-center gap-2">
                  <span>🚀</span> AI MARKET BOOM (BULLISH RALLY)
                  <span className="text-[10px] font-mono bg-emerald-600/30 text-emerald-200 border border-emerald-500/50 px-2 py-0.5 rounded uppercase">
                    God Rally Tool
                  </span>
                </h2>
                <p className="text-xs text-mudra-muted mt-0.5">
                  Lifts all 30 equities, gold, silver, and mutual funds — either instantly or smoothly over your chosen time duration.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-mudra-muted mr-1">Presets:</span>
                {[
                  { id: 'bull_run', label: '🚀 Bull Run (+25%)' },
                  { id: 'short_squeeze', label: '⚡ Short Squeeze (+50%)' },
                  { id: 'mega_rally', label: '🌟 Mega Rally (+100%)' },
                  { id: 'stimulus', label: '🏛️ Stimulus (+15%)' },
                ].map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleSelectBoomPreset(p.id)}
                    className={`text-xs px-2.5 py-1 rounded-lg font-semibold transition-all ${
                      boomPreset === p.id
                        ? 'bg-emerald-600 text-white shadow-lg font-bold shadow-emerald-600/30'
                        : 'bg-mudra-bg border border-mudra-border text-mudra-muted hover:text-white'
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid md:grid-cols-3 gap-4">
              {/* Left 2 Cols: Headline & Story */}
              <div className="md:col-span-2 space-y-3">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-emerald-300 flex items-center gap-1.5">
                      <span>📢</span> Breaking Boom News Headline
                    </label>
                    <button
                      type="button"
                      disabled={boomAiGenerating}
                      onClick={handleGenerateBoomStory}
                      className="text-xs text-mudra-gold hover:text-amber-300 font-bold flex items-center gap-1 bg-mudra-gold/10 hover:bg-mudra-gold/20 px-2 py-0.5 rounded border border-mudra-gold/30 transition-all"
                    >
                      {boomAiGenerating ? '🤖 AI Writing...' : '🤖 Ask AI to Write Boom Story'}
                    </button>
                  </div>
                  <input
                    type="text"
                    className="input font-semibold text-sm text-emerald-200 border-emerald-500/40 focus:border-emerald-400 bg-black/50"
                    placeholder="e.g. HISTORIC BULL RUN: Sovereign Stimulus Ignites Broad Market Rally..."
                    value={boomHeadline}
                    onChange={(e) => setBoomHeadline(e.target.value)}
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-mudra-muted block mb-1">
                    Detailed Economic Dispatch / Broadcast Body
                  </label>
                  <textarea
                    rows={2}
                    className="input text-xs text-mudra-muted border-emerald-500/30 bg-black/40 resize-none"
                    placeholder="Bullish economic narrative explaining the market-wide surge..."
                    value={boomBody}
                    onChange={(e) => setBoomBody(e.target.value)}
                  />
                </div>

                {/* Timing / Duration Selector */}
                <div className="bg-black/35 border border-emerald-500/30 rounded-xl p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-bold text-emerald-300">⏱️ Rally Timing / Duration</span>
                    <span className="text-[11px] font-mono text-mudra-gold">
                      {Number(boomDurationMinutes) > 0
                        ? `Gradual lift over ${boomDurationMinutes} min(s)`
                        : '⚡ Instant Surge'}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5 items-center">
                    {[
                      { mins: 0, label: '⚡ Instant' },
                      { mins: 2, label: '2 min' },
                      { mins: 5, label: '5 min' },
                      { mins: 10, label: '10 min' },
                      { mins: 15, label: '15 min' },
                      { mins: 30, label: '30 min' },
                    ].map((opt) => (
                      <button
                        key={opt.mins}
                        type="button"
                        onClick={() => setBoomDurationMinutes(opt.mins)}
                        className={`text-xs px-2.5 py-1 rounded-lg font-semibold border transition-all ${
                          Number(boomDurationMinutes) === opt.mins
                            ? 'bg-emerald-500 text-black border-emerald-400 font-bold'
                            : 'bg-mudra-bg border-mudra-border text-mudra-muted hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                    <div className="flex items-center gap-1 ml-auto">
                      <input
                        type="number"
                        min="0"
                        max="240"
                        value={boomDurationMinutes}
                        onChange={(e) => setBoomDurationMinutes(Math.max(0, Number(e.target.value) || 0))}
                        className="input w-16 text-xs font-mono py-1 px-2 text-center"
                      />
                      <span className="text-[11px] text-mudra-muted">mins</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Right Col: Rally Calibration Sliders */}
              <div className="space-y-3 bg-black/40 border border-emerald-500/30 rounded-xl p-3.5">
                <div className="text-xs font-bold text-white uppercase tracking-wider flex items-center justify-between border-b border-mudra-border/50 pb-1.5">
                  <span>📈 Rally Calibration</span>
                  <span className="text-[10px] text-emerald-400 font-mono">Synchronized Surge</span>
                </div>

                <div className="space-y-2.5 text-xs">
                  <div>
                    <div className="flex justify-between font-mono mb-1">
                      <span className="text-mudra-muted">Equities (All 30 Stocks):</span>
                      <span className="text-emerald-400 font-bold">+{boomStockGain}%</span>
                    </div>
                    <input
                      type="range"
                      min="5"
                      max="200"
                      step="1"
                      value={boomStockGain}
                      onChange={(e) => setBoomStockGain(Number(e.target.value))}
                      className="w-full accent-emerald-500 cursor-pointer"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between font-mono mb-1">
                      <span className="text-mudra-muted">Commodities (Gold & Silver):</span>
                      <span className="text-amber-400 font-bold">+{boomCommodityGain}%</span>
                    </div>
                    <input
                      type="range"
                      min="2"
                      max="100"
                      step="1"
                      value={boomCommodityGain}
                      onChange={(e) => setBoomCommodityGain(Number(e.target.value))}
                      className="w-full accent-amber-500 cursor-pointer"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between font-mono mb-1">
                      <span className="text-mudra-muted">Mutual Funds (NAV):</span>
                      <span className="text-teal-300 font-bold">+{boomFundGain}%</span>
                    </div>
                    <input
                      type="range"
                      min="2"
                      max="100"
                      step="1"
                      value={boomFundGain}
                      onChange={(e) => setBoomFundGain(Number(e.target.value))}
                      className="w-full accent-teal-400 cursor-pointer"
                    />
                  </div>
                </div>
              </div>
            </div>

            <div className="pt-2 flex flex-col sm:flex-row items-center justify-between gap-3 border-t border-emerald-500/30">
              <div className="text-xs text-mudra-muted flex items-center gap-2">
                <span className="text-emerald-400 font-bold">🚀 Rally Mode:</span>
                <span>
                  {Number(boomDurationMinutes) > 0
                    ? `Smoothly rallies all 30 stocks over ${boomDurationMinutes} min(s) and posts breaking bullish news.`
                    : 'Instantly surges all 30 stocks, gold, silver, and funds and posts breaking bullish news.'}
                </span>
              </div>

              <button
                type="button"
                disabled={boomLoading}
                onClick={handleTriggerBoom}
                className="w-full sm:w-auto px-6 py-2.5 font-black text-sm uppercase tracking-wider flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white shadow-xl shadow-emerald-950/80 border border-emerald-400/50 rounded-lg transition-all"
              >
                <span>🚀</span>
                <span>{boomLoading ? 'Executing Market Boom...' : 'TRIGGER TOTAL MARKET BOOM 📈'}</span>
              </button>
            </div>

            {boomMsg && (
              <div
                className={`text-xs rounded-xl p-3 font-semibold flex items-center gap-2 ${
                  boomMsg.startsWith('🚀') || boomMsg.startsWith('✨')
                    ? 'text-emerald-300 bg-emerald-950/60 border border-emerald-500/40'
                    : 'text-red-300 bg-red-950/60 border border-red-500/40'
                }`}
              >
                <span>{boomMsg.startsWith('🚀') ? '📈' : 'ℹ️'}</span>
                <span>{boomMsg}</span>
              </div>
            )}
          </div>

          {/* Bottom Grid: Quick Player Calibrator & Realtime Stock Monitor */}
          <div className="grid md:grid-cols-2 gap-6">
            {/* 3. 👑 Quick Player Cash & Balance Calibrator */}
            <div className="card space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-mudra-gold text-lg flex items-center gap-1.5">
                  <span>👑</span> Player & Tester Cash Control
                </h2>
                <span className="text-[11px] font-mono text-purple-400 bg-purple-950/40 border border-purple-500/30 px-2 py-0.5 rounded">
                  God Calibrator
                </span>
              </div>
              <p className="text-mudra-muted text-xs">
                Bring participants or testers to any cash amount, grant event bonus capital, or wipe excess profits.
              </p>

              <div className="space-y-3">
                <div>
                  <label className="text-xs text-mudra-muted block mb-1">Select Player or Tester</label>
                  <select
                    className="input text-sm"
                    value={quickPlayerId}
                    onChange={(e) => setQuickPlayerId(e.target.value)}
                  >
                    <option value="">-- Choose Trader ({users.filter((u) => u.role !== 'admin').length} accounts) --</option>
                    {users
                      .filter((u) => u.role !== 'admin')
                      .map((u) => (
                        <option key={u.uid || u.id} value={u.uid || u.id}>
                          {u.name} [{u.participantId || 'NO-ID'}] – Cash: 🪙{Number(u.cash || 0).toLocaleString('en-IN')}
                        </option>
                      ))}
                  </select>
                </div>

                {quickPlayerId && (
                  <div className="bg-mudra-bg p-3 rounded-xl border border-mudra-border space-y-2">
                    {(() => {
                      const sel = users.find((u) => (u.uid || u.id) === quickPlayerId);
                      if (!sel) return null;
                      return (
                        <div className="flex items-center justify-between text-xs">
                          <div>
                            <span className="text-white font-bold">{sel.name}</span>
                            <span className="text-mudra-muted font-mono ml-1.5">({sel.participantId})</span>
                          </div>
                          <div className="font-mono text-mudra-green font-bold flex items-center gap-1">
                            <MudraIcon className="w-3.5 h-3.5" />
                            {Number(sel.cash || 0).toLocaleString('en-IN')}
                          </div>
                        </div>
                      );
                    })()}

                    <div>
                      <label className="text-[11px] text-mudra-muted block mb-1">
                        Amount to Set / Add / Deduct
                      </label>
                      <input
                        type="number"
                        placeholder="e.g. 50000 or 250000"
                        className="input text-xs font-mono py-1.5"
                        value={quickPlayerCash}
                        onChange={(e) => setQuickPlayerCash(e.target.value)}
                      />
                    </div>

                    <div className="grid grid-cols-3 gap-1.5 pt-1">
                      <button
                        onClick={() => handleQuickPlayerCashAction('set')}
                        className="btn-primary text-xs py-1.5 font-bold"
                        title="Set cash exactly to this amount"
                      >
                        Set Cash
                      </button>
                      <button
                        onClick={() => handleQuickPlayerCashAction('bonus')}
                        className="btn-green text-xs py-1.5 font-bold"
                        title="Add this bonus amount to player"
                      >
                        + Add Bonus
                      </button>
                      <button
                        onClick={() => handleQuickPlayerCashAction('deduct')}
                        className="bg-red-950/60 border border-red-500/50 hover:bg-red-900/60 text-red-300 text-xs py-1.5 rounded-lg font-bold"
                        title="Deduct this amount from player"
                      >
                        - Deduct
                      </button>
                    </div>

                    <div className="flex gap-2 pt-1 border-t border-mudra-border/40">
                      <button
                        onClick={() => handleQuickPlayerCashAction('reset')}
                        className="flex-1 py-1 text-xs rounded bg-mudra-card border border-mudra-border text-mudra-gold hover:text-white font-semibold"
                      >
                        🔄 Reset to 🪙2L
                      </button>
                      <button
                        onClick={() => setInspectUserId(quickPlayerId)}
                        className="flex-1 py-1 text-xs rounded bg-mudra-card border border-mudra-border text-mudra-accent hover:text-white font-semibold"
                      >
                        🔍 Deep Inspect
                      </button>
                    </div>
                  </div>
                )}

                {quickPlayerMsg && (
                  <div
                    className={`text-xs rounded-lg p-2 font-semibold ${
                      quickPlayerMsg.startsWith('✅') || quickPlayerMsg.startsWith('⚠️')
                        ? 'text-mudra-green bg-emerald-950/40 border border-emerald-500/30'
                        : 'text-mudra-red bg-red-950/40 border border-red-500/30'
                    }`}
                  >
                    {quickPlayerMsg}
                  </div>
                )}
              </div>
            </div>

            {/* 4. 📈 Real-Time 30-Stock Price Monitor */}
            <div className="card space-y-2">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-white text-base">📈 Live Market Prices ({stocks.length})</h2>
                <span className="text-[11px] font-mono text-mudra-muted">Continuous 30s</span>
              </div>
              <div className="space-y-1 overflow-y-auto max-h-[300px] pr-1">
                {stocks.map((s) => {
                  const chg = s.previousPrice
                    ? ((s.currentPrice - s.previousPrice) / s.previousPrice) * 100
                    : 0;
                  return (
                    <div
                      key={s.ticker}
                      className="flex items-center justify-between py-1.5 px-2 rounded hover:bg-mudra-bg/70 border-b border-mudra-border/40 text-xs transition-colors"
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-white font-bold w-14">{s.ticker}</span>
                        <span className="text-[11px] text-mudra-muted truncate max-w-[120px]">{s.name}</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="font-mono text-white font-bold flex items-center gap-0.5">
                          <MudraIcon className="w-3 h-3" />{s.currentPrice?.toFixed(2)}
                        </span>
                        <span
                          className={`font-mono text-xs w-16 text-right font-semibold ${
                            chg >= 0 ? 'text-mudra-green' : 'text-mudra-red'
                          }`}
                        >
                          {chg >= 0 ? '+' : ''}
                          {chg.toFixed(2)}%
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setOverrideTicker(s.ticker);
                            setOverridePrice(s.currentPrice?.toString() || '');
                            window.scrollTo({ top: 0, behavior: 'smooth' });
                          }}
                          className="text-[10px] text-mudra-gold hover:underline font-bold"
                          title="Override this stock's price"
                        >
                          ⚡ Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelistStock(s.ticker, s.name)}
                          className="text-[10px] px-1.5 py-0.5 rounded border border-red-500/40 text-red-400 hover:bg-red-950/60 font-bold"
                          title={`Delist ${s.ticker}`}
                        >
                          🗑️ Delist
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── NEWS PUBLISHER ── */}
      {activeTab === 'news' && (
        <div className="space-y-6">
          {/* Autonomous 10-Minute News Broadcaster Card */}
          <div className="card border-mudra-gold/30 bg-gradient-to-r from-mudra-card via-amber-950/20 to-mudra-card space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="font-bold text-mudra-gold text-lg flex items-center gap-2">
                    <span>🤖</span> Autonomous Mudra News Broadcaster
                  </h2>
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-emerald-950/70 text-emerald-400 border border-emerald-500/40 font-bold animate-pulse">
                    🟢 AUTO 10-MIN
                  </span>
                </div>
                <p className="text-xs text-mudra-muted mt-0.5">
                  Autonomous news cycle broadcasts fresh stories for country <strong>Mudra</strong> every 10 minutes.
                  Mixes real corporate market shocks with celebrity/actor rumors, parliamentary debates, and quirky gibberish decoys to keep traders sharp.
                </p>
              </div>

              <div className="flex items-center gap-2 flex-shrink-0">
                <div className="bg-mudra-bg border border-mudra-border/60 px-3 py-1.5 rounded-lg text-right">
                  <div className="text-[10px] text-mudra-muted uppercase tracking-wider font-semibold">Next Drop In</div>
                  <div className="text-sm font-mono font-bold text-amber-400">
                    {autoNewsStatus?.remainingSeconds > 0 ? (
                      `⏱️ ${Math.floor(autoNewsStatus.remainingSeconds / 60)}m ${String(autoNewsStatus.remainingSeconds % 60).padStart(2, '0')}s`
                    ) : (
                      '⚡ Imminent / Ready'
                    )}
                  </div>
                </div>

                <button
                  onClick={handleTriggerAutoNews}
                  disabled={droppingAutoNews}
                  className="btn-primary text-xs px-3.5 py-2.5 font-bold flex items-center gap-1.5 shadow-md shadow-mudra-accent/20"
                  title="Force drop a random autonomous news story immediately"
                >
                  {droppingAutoNews ? (
                    <span>⏳ Broadcasting...</span>
                  ) : (
                    <span>⚡ Drop News Now</span>
                  )}
                </button>
              </div>
            </div>

            {/* Variety Pills */}
            <div className="flex items-center gap-1.5 flex-wrap pt-2 border-t border-mudra-border/40 text-[11px]">
              <span className="text-mudra-muted font-medium">Rotation Pool:</span>
              <span className="px-2 py-0.5 rounded bg-pink-950/50 border border-pink-500/30 text-pink-300">
                🎬 Cinema & Actor Gossip (Decoy)
              </span>
              <span className="px-2 py-0.5 rounded bg-blue-950/50 border border-blue-500/30 text-blue-300">
                🏛️ Parliament & Politics (Decoy)
              </span>
              <span className="px-2 py-0.5 rounded bg-purple-950/50 border border-purple-500/30 text-purple-300">
                📰 Quirky Gibberish & Lore (Decoy)
              </span>
              <span className="px-2 py-0.5 rounded bg-emerald-950/50 border border-emerald-500/30 text-emerald-300 font-semibold">
                💼 Corporate Earnings & Contracts (Real ±4% to ±14%)
              </span>
            </div>

            {autoNewsStatus?.latestHeadline && (
              <div className="text-[11px] text-mudra-muted flex items-center gap-1.5 truncate">
                <span className="text-mudra-gold font-bold">Latest Broadcast:</span>
                <span className="text-white italic truncate">"{autoNewsStatus.latestHeadline}"</span>
              </div>
            )}
          </div>

          <div className="grid lg:grid-cols-12 gap-6">
          <div className="lg:col-span-7 card space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="font-bold text-mudra-gold text-lg">📰 News & Market Shock Publisher</h2>
                <p className="text-xs text-mudra-muted">
                  Publish market news to move the 30 Mudra stocks. Works 100% autonomously without external API keys.
                </p>
              </div>
              <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-emerald-950/60 text-emerald-400 border border-emerald-500/30">
                ⚡ 5-Min Reaction Timer
              </span>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-xs text-mudra-muted block mb-1">
                  News Text or Social Caption (Paste from Instagram / YouTube / Press Release)
                </label>
                <textarea
                  className="input min-h-[90px] resize-y text-sm"
                  placeholder="e.g. State Bank of Mudra reports massive Q3 profit growth; RBI cuts repo rates boost banking sector..."
                  value={newsText}
                  onChange={(e) => setNewsText(e.target.value)}
                />
              </div>

              <button
                onClick={handleAnalyze}
                disabled={aiLoading || !newsText.trim()}
                className="btn-primary w-full py-2.5 flex items-center justify-center gap-2"
              >
                {aiLoading ? (
                  <span>🤖 Analyzing News & Detecting Affected Stocks...</span>
                ) : (
                  <span>🤖 Auto-Detect Affected Stocks & Sentiment</span>
                )}
              </button>

              {/* AI / Engine Result Banner */}
              {aiResult && (
                <div className="bg-mudra-bg rounded-xl p-3.5 border border-mudra-border space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-bold text-mudra-gold flex items-center gap-1">
                      <span>⚡ Engine:</span>
                      <span className="text-white font-mono uppercase bg-mudra-card px-1.5 py-0.5 rounded border border-mudra-border">
                        {aiResult.engine}
                      </span>
                    </span>
                    <span className="text-mudra-muted text-[11px]">
                      {aiResult.engine === 'built-in' ? 'Zero-Key Autonomous Parser' : 'Cloud LLM'}
                    </span>
                  </div>

                  <div className="text-xs flex items-center gap-2 flex-wrap">
                    <span className="text-mudra-muted">Suggested Stocks:</span>
                    <span className="text-white font-mono font-bold">
                      {aiResult.affectedTickers?.length > 0
                        ? aiResult.affectedTickers.join(', ')
                        : 'None auto-detected (pick manually below)'}
                    </span>
                  </div>

                  <div className="text-xs text-mudra-muted italic bg-mudra-card/50 p-2 rounded border border-mudra-border/40">
                    "{aiResult.reasoning}"
                  </div>
                </div>
              )}

              {/* Headline & Body Inputs */}
              <div>
                <label className="text-xs text-mudra-muted block mb-1">
                  Headline <span className="text-mudra-red">*</span>
                </label>
                <input
                  className="input text-sm"
                  value={newsHeadline}
                  onChange={(e) => setNewsHeadline(e.target.value)}
                  placeholder="e.g. Banking Stocks Surge on RBI Liquidity Boost"
                />
              </div>

              <div>
                <label className="text-xs text-mudra-muted block mb-1">Detailed Story / Body (Optional)</label>
                <textarea
                  className="input text-xs min-h-[50px]"
                  value={newsBody}
                  onChange={(e) => setNewsBody(e.target.value)}
                  placeholder="Additional context or full news body for students..."
                />
              </div>

              {/* ── 30-Stock Visual Selector Chips ── */}
              <div className="border-t border-mudra-border/60 pt-3">
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-bold text-white">Target Mudra Stocks</span>
                    <span className="text-[11px] font-mono font-bold bg-mudra-accent/20 text-mudra-accent px-2 py-0.2 rounded-full">
                      {selectedTickers.length} selected
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => {
                        const visible = (newsSectorFilter === 'ALL'
                          ? COMPANIES
                          : COMPANIES.filter((c) => c.sector === newsSectorFilter)
                        ).map((c) => c.ticker);
                        setSelectedTickers((prev) => Array.from(new Set([...prev, ...visible])));
                      }}
                      className="text-mudra-accent hover:underline text-[11px]"
                    >
                      + Add All Visible
                    </button>
                    <span className="text-mudra-muted">|</span>
                    <button
                      type="button"
                      onClick={() => setSelectedTickers([])}
                      className="text-mudra-muted hover:text-white text-[11px]"
                    >
                      Clear All
                    </button>
                  </div>
                </div>

                {/* Sector filter pills */}
                <div className="flex gap-1 flex-wrap mb-2">
                  {['ALL', ...Array.from(new Set(COMPANIES.map((c) => c.sector).filter(Boolean)))].map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() => setNewsSectorFilter(sec)}
                      className={`text-[10px] px-2 py-0.5 rounded-full transition-all ${
                        newsSectorFilter === sec
                          ? 'bg-mudra-gold text-black font-bold'
                          : 'bg-mudra-bg border border-mudra-border/60 text-mudra-muted hover:text-white'
                      }`}
                    >
                      {sec}
                    </button>
                  ))}
                </div>

                {/* Chips Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 max-h-[170px] overflow-y-auto p-2 bg-mudra-bg/80 rounded-xl border border-mudra-border/60">
                  {COMPANIES.filter((c) => newsSectorFilter === 'ALL' || c.sector === newsSectorFilter).map((comp) => {
                    const isSelected = selectedTickers.includes(comp.ticker);
                    return (
                      <button
                        key={comp.ticker}
                        type="button"
                        onClick={() => {
                          if (isSelected) {
                            setSelectedTickers(selectedTickers.filter((t) => t !== comp.ticker));
                          } else {
                            setSelectedTickers([...selectedTickers, comp.ticker]);
                          }
                        }}
                        className={`flex items-center justify-between px-2 py-1.5 rounded-lg text-xs transition-all border text-left ${
                          isSelected
                            ? 'bg-amber-500/20 border-mudra-gold text-white font-bold shadow'
                            : 'bg-mudra-card/50 border-mudra-border/40 text-mudra-muted hover:border-mudra-border hover:text-white'
                        }`}
                      >
                        <div className="flex items-center gap-1.5 truncate">
                          <span>{comp.logo || '📈'}</span>
                          <span className="font-mono">{comp.ticker}</span>
                        </div>
                        {isSelected ? (
                          <span className="text-mudra-gold text-[11px] font-bold">✓</span>
                        ) : (
                          <span className="text-[10px] text-mudra-muted/60">{comp.sector}</span>
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* AI Generate News for Selected Stock(s) */}
                <div className="mt-3 p-3 rounded-xl bg-gradient-to-r from-indigo-950/40 to-amber-950/20 border border-mudra-gold/30 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-bold text-mudra-gold flex items-center gap-1.5">
                      <span>🤖</span> AI News for Selected Stock(s)
                    </span>
                    <div className="flex gap-1">
                      {[
                        { id: 'auto', label: '🎲 Auto' },
                        { id: 'positive', label: '📈 Bullish' },
                        { id: 'negative', label: '📉 Bearish' },
                        { id: 'neutral', label: '⚖️ Neutral' },
                      ].map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          onClick={() => setAiStockDirection(d.id)}
                          className={`text-[10px] px-2 py-1 rounded-md border font-semibold transition-all ${
                            aiStockDirection === d.id
                              ? 'bg-mudra-gold text-black border-mudra-gold font-bold'
                              : 'bg-mudra-bg border-mudra-border text-mudra-muted hover:text-white'
                          }`}
                        >
                          {d.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={aiStockGenerating || selectedTickers.length === 0}
                      onClick={() => handleGenerateForSelectedStocks(false)}
                      className="btn-outline py-2 text-xs font-bold border-mudra-accent/50 text-mudra-accent hover:bg-mudra-accent/15 disabled:opacity-40"
                    >
                      {aiStockGenerating ? '⏳ Generating...' : `✨ AI Draft (${selectedTickers.length} selected)`}
                    </button>
                    <button
                      type="button"
                      disabled={aiStockGenerating || selectedTickers.length === 0}
                      onClick={() => handleGenerateForSelectedStocks(true)}
                      className="btn-primary py-2 text-xs font-bold disabled:opacity-40"
                    >
                      {aiStockGenerating ? '⏳ Publishing...' : '⚡ AI Generate & Publish Now'}
                    </button>
                  </div>
                </div>
              </div>

              {/* ── Sentiment & Market Shock Impact Controls ── */}
              <div className="border-t border-mudra-border/60 pt-3 space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs text-mudra-muted block mb-1">Market Sentiment</label>
                    <div className="flex gap-1">
                      {[
                        { id: 'positive', label: '📈 Bullish' },
                        { id: 'neutral', label: '⚖️ Neutral' },
                        { id: 'negative', label: '📉 Bearish' },
                      ].map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => setSentiment(s.id)}
                          className={`flex-1 py-1 text-xs rounded-lg font-semibold border transition-all ${
                            sentiment === s.id
                              ? s.id === 'positive'
                                ? 'bg-mudra-green text-black border-mudra-green'
                                : s.id === 'negative'
                                ? 'bg-mudra-red text-white border-mudra-red'
                                : 'bg-mudra-gold text-black border-mudra-gold'
                              : 'bg-mudra-bg border-mudra-border text-mudra-muted hover:text-white'
                          }`}
                        >
                          {s.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="flex justify-between items-center mb-1">
                      <label className="text-xs text-mudra-muted">Shock Magnitude (%)</label>
                      <span
                        className={`text-xs font-mono font-bold ${
                          shockPercent > 0
                            ? 'text-mudra-green'
                            : shockPercent < 0
                            ? 'text-mudra-red'
                            : 'text-mudra-gold'
                        }`}
                      >
                        {shockPercent > 0 ? '+' : ''}
                        {shockPercent}%
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="range"
                        min="-25"
                        max="25"
                        step="1"
                        value={shockPercent}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          setShockPercent(val);
                          if (val > 0) setSentiment('positive');
                          else if (val < 0) setSentiment('negative');
                        }}
                        className="flex-1 accent-mudra-gold cursor-pointer"
                      />
                      <input
                        type="number"
                        min="-25"
                        max="25"
                        value={shockPercent}
                        onChange={(e) => setShockPercent(Number(e.target.value))}
                        className="input w-16 text-center text-xs py-1 px-1 font-mono"
                      />
                    </div>
                  </div>
                </div>

                {/* Quick Presets */}
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[11px] text-mudra-muted">Quick Shocks:</span>
                  {[
                    { label: '+15% Rally', val: 15, sent: 'positive' },
                    { label: '+7% Up', val: 7, sent: 'positive' },
                    { label: '0% Flat', val: 0, sent: 'neutral' },
                    { label: '-7% Down', val: -7, sent: 'negative' },
                    { label: '-15% Crash', val: -15, sent: 'negative' },
                  ].map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => {
                        setShockPercent(p.val);
                        setSentiment(p.sent);
                      }}
                      className={`text-[11px] px-2 py-0.5 rounded border transition-all ${
                        shockPercent === p.val
                          ? 'bg-mudra-gold/20 border-mudra-gold text-mudra-gold font-bold'
                          : 'bg-mudra-bg border-mudra-border text-mudra-muted hover:text-white'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Publish Action Button */}
              <button
                onClick={handlePublishNews}
                disabled={newsPublishing || (!newsHeadline && !aiResult)}
                className="btn-green w-full py-3 font-bold text-base mt-2 shadow-lg"
              >
                {newsPublishing
                  ? 'Publishing to Market...'
                  : `🚀 Publish News (${selectedTickers.length} stocks | ${
                      shockPercent > 0 ? '+' : ''
                    }${shockPercent}%)`}
              </button>

              {newsMsg && (
                <div
                  className={`text-sm rounded-lg p-2.5 font-semibold ${
                    newsMsg.startsWith('✅')
                      ? 'text-mudra-green bg-emerald-950/40 border border-emerald-500/30'
                      : 'text-mudra-red bg-red-950/40 border border-red-500/30'
                  }`}
                >
                  {newsMsg}
                </div>
              )}
            </div>
          </div>

          {/* Right Information & Engine Guide */}
          <div className="lg:col-span-5 space-y-4">
            <div className="card space-y-3">
              <h3 className="font-bold text-white flex items-center gap-2">
                <span>🤖</span> Autonomous Built-In News Engine
              </h3>
              <p className="text-xs text-mudra-muted leading-relaxed">
                No external API key is needed! Mudra comes equipped with an internal financial intelligence analyzer that scans keywords, detects sectors, assigns sentiment, and strictly restricts target tickers to our 30 official stocks.
              </p>
              <div className="p-3 bg-mudra-bg rounded-lg border border-mudra-border/60 text-xs space-y-2">
                <div className="font-semibold text-mudra-gold">How News Moves the Market:</div>
                <div className="flex gap-2">
                  <span className="font-bold text-mudra-accent">1.</span>
                  <span className="text-mudra-muted">
                    News is published instantly to the student News Feed and ticker marquee.
                  </span>
                </div>
                <div className="flex gap-2">
                  <span className="font-bold text-mudra-accent">2.</span>
                  <span className="text-mudra-muted">
                    A <strong>5-minute countdown</strong> begins, giving participants time to read and trade ahead of the price shock.
                  </span>
                </div>
                <div className="flex gap-2">
                  <span className="font-bold text-mudra-accent">3.</span>
                  <span className="text-mudra-muted">
                    After 5 minutes, the scheduled price shock triggers, moving target stock prices by your configured percentage.
                  </span>
                </div>
              </div>
            </div>

            <div className="card space-y-2.5">
              <div className="flex items-center justify-between">
                <h4 className="font-bold text-white text-xs uppercase tracking-wider">
                  Official 30 Mudra Companies
                </h4>
                <span className="text-[11px] font-mono text-mudra-muted">30 Stocks</span>
              </div>
              <p className="text-[11px] text-mudra-muted">
                Only these 30 official companies exist in the tournament. News published here strictly effects these tickers:
              </p>
              <div className="flex flex-wrap gap-1 max-h-[160px] overflow-y-auto p-1.5 bg-mudra-bg rounded-lg border border-mudra-border/40">
                {COMPANIES.map((c) => (
                  <span
                    key={c.ticker}
                    className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-mudra-card border border-mudra-border/50 text-white"
                  >
                    {c.ticker}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* ── Published News Articles Management ── */}
        <div className="card space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <h2 className="font-bold text-white text-lg flex items-center gap-2">
                <span>📰</span> Published News Articles
              </h2>
              <span className="text-xs font-mono font-bold px-2 py-0.5 rounded-full bg-mudra-gold/20 text-mudra-gold border border-mudra-gold/30">
                {adminNewsList.length} Total
              </span>
            </div>
            <span className="text-xs text-mudra-muted hidden sm:inline">
              Live student news feed & marquee ticker
            </span>
          </div>

          {adminNewsList.length === 0 ? (
            <div className="text-center py-8 text-mudra-muted text-sm border border-dashed border-mudra-border rounded-xl">
              No news articles published yet. Use the composer above to publish market developments!
            </div>
          ) : (
            <div className="space-y-3 max-h-[500px] overflow-y-auto pr-1">
              {adminNewsList.map((item) => {
                const publishedAtDate = item.publishedAt?.toMillis
                  ? new Date(item.publishedAt.toMillis())
                  : item.appliedAt
                  ? new Date(Number(item.appliedAt) - 5 * 60 * 1000)
                  : new Date();
                const appliedAtMs = typeof item.appliedAt === 'number'
                  ? item.appliedAt
                  : (item.appliedAt?.toMillis ? item.appliedAt.toMillis() : new Date(item.appliedAt).getTime());
                const isPendingShock = appliedAtMs && appliedAtMs > clock && item.shockPercent !== 0;
                const remainingSecs = isPendingShock ? Math.max(0, Math.round((appliedAtMs - clock) / 1000)) : 0;
                const remainingMins = Math.floor(remainingSecs / 60);
                const remainingRemSecs = remainingSecs % 60;

                return (
                  <div
                    key={item.id}
                    className="p-3.5 rounded-xl bg-mudra-bg/70 border border-mudra-border hover:border-mudra-border/80 transition-all flex flex-col sm:flex-row sm:items-start justify-between gap-3"
                  >
                    <div className="space-y-1.5 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`text-[11px] font-bold px-2 py-0.5 rounded ${
                            item.sentiment === 'positive'
                              ? 'bg-emerald-950/60 text-emerald-400 border border-emerald-800/40'
                              : item.sentiment === 'negative'
                              ? 'bg-red-950/60 text-red-400 border border-red-800/40'
                              : 'bg-amber-950/60 text-amber-400 border border-amber-800/40'
                          }`}
                        >
                          {item.sentiment === 'positive' ? '📈 Bullish' : item.sentiment === 'negative' ? '📉 Bearish' : '⚖️ Neutral'}
                        </span>

                        {item.shockPercent !== 0 && (
                          <span
                            className={`text-[11px] font-mono font-bold px-2 py-0.5 rounded ${
                              item.shockPercent > 0
                                ? 'bg-emerald-950/40 text-emerald-300 border border-emerald-500/30'
                                : 'bg-red-950/40 text-red-300 border border-red-500/30'
                            }`}
                          >
                            {item.shockPercent > 0 ? '+' : ''}{item.shockPercent}% Shock
                          </span>
                        )}

                        {isPendingShock ? (
                          <span className="text-[11px] font-mono font-bold text-amber-400 bg-amber-950/50 border border-amber-500/40 rounded px-2 py-0.5 animate-pulse">
                            ⏳ Reaction in {remainingMins}:{String(remainingRemSecs).padStart(2, '0')}
                          </span>
                        ) : (
                          <span className="text-[11px] text-mudra-muted font-mono">
                            ✓ Reaction Triggered
                          </span>
                        )}

                        <span className="text-[11px] text-mudra-muted font-mono ml-auto sm:ml-0">
                          {publishedAtDate.toLocaleString('en-IN', {
                            day: 'numeric',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>

                      <h4 className="text-white font-bold text-sm leading-snug">
                        {item.headline}
                      </h4>

                      {item.body && (
                        <p className="text-xs text-mudra-muted line-clamp-2">
                          {item.body}
                        </p>
                      )}

                      {/* Affected Tickers */}
                      {item.tickers && item.tickers.length > 0 && (
                        <div className="flex items-center gap-1.5 flex-wrap pt-1">
                          <span className="text-[10px] text-mudra-muted">Affected:</span>
                          {item.tickers.map((t) => (
                            <span
                              key={t}
                              className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-black/40 border border-mudra-border text-mudra-accent font-bold"
                            >
                              {t}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Delete Action Button */}
                    <div className="sm:self-center shrink-0">
                      <button
                        onClick={() => handleDeleteNews(item.id, item.headline)}
                        disabled={deletingNewsId === item.id}
                        className="w-full sm:w-auto px-3 py-1.5 rounded-lg bg-red-950/60 hover:bg-red-900 border border-red-500/40 text-red-300 hover:text-white text-xs font-bold transition-all flex items-center justify-center gap-1.5 shadow-sm"
                        title="Delete this news article and cancel any pending price shock"
                      >
                        <span>🗑️</span>
                        <span>{deletingNewsId === item.id ? 'Deleting...' : 'Delete'}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      )}

      {/* ── FINANCE CONTROL ── */}
      {activeTab === 'finance' && (
        <div className="space-y-6">
          <div className="grid md:grid-cols-2 gap-6">
            {/* Commodities Panel */}
            <div className="card space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-amber-400 text-lg">🪙 Commodities (Gold & Silver)</h2>
                <button
                  onClick={handleManualCommodityCycle}
                  className="btn-outline text-xs px-3 py-1 font-semibold"
                >
                  ⚡ Tick Prices
                </button>
              </div>
              <p className="text-xs text-mudra-muted">
                Commodities drift slowly (±0.15% per cycle). You can also manually tick them.
              </p>
              <div className="space-y-2">
                {adminCommodities.map((c) => (
                  <div key={c.symbol} className="bg-mudra-bg p-3 rounded-xl border border-mudra-border flex justify-between items-center text-xs">
                    <div>
                      <div className="font-bold text-white text-sm">{c.name} ({c.symbol})</div>
                      <div className="text-mudra-muted mt-0.5">Base Commodity</div>
                    </div>
                    <div className="text-right">
                      <div className="font-mono text-white font-bold text-sm">
                        🪙{c.currentPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })}/g
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Mutual Funds Panel */}
            <div className="card space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-emerald-400 text-lg">📈 Mutual Funds (NAV)</h2>
                <button
                  onClick={handleManualMFCycle}
                  className="btn-outline text-xs px-3 py-1 font-semibold"
                >
                  ⚡ Tick NAVs
                </button>
              </div>
              <p className="text-xs text-mudra-muted">
                Managed funds gain steady returns according to their fixed target rate.
              </p>
              <div className="space-y-2">
                {adminFunds.map((f) => (
                  <div key={f.id} className="bg-mudra-bg p-3 rounded-xl border border-mudra-border flex justify-between items-center text-xs">
                    <div>
                      <div className="font-bold text-white text-sm">{f.name} ({f.id})</div>
                      <div className="text-mudra-green mt-0.5 font-semibold">
                        +{(f.dailyReturnRate * 100).toFixed(1)}% Daily Target ({f.risk.toUpperCase()})
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-mono text-white font-bold text-sm">
                        NAV 🪙{f.nav.toFixed(3)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Active Savings Deposits Monitor */}
          <div className="card">
            <h2 className="font-bold text-white text-lg mb-3">
              🔒 Student Fixed Savings Deposits ({adminSavings.length})
            </h2>
            <div className="overflow-x-auto max-h-[300px]">
              <table className="w-full text-xs">
                <thead className="text-mudra-muted border-b border-mudra-border">
                  <tr>
                    <th className="text-left pb-2">Student</th>
                    <th className="text-right pb-2">Locked Principal</th>
                    <th className="text-center pb-2">Rate</th>
                    <th className="text-right pb-2">Maturity Payout</th>
                    <th className="text-center pb-2">Status</th>
                    <th className="text-right pb-2">Matures At</th>
                  </tr>
                </thead>
                <tbody>
                  {adminSavings.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-mudra-muted">
                        No student deposits yet
                      </td>
                    </tr>
                  ) : (
                    adminSavings.map((s) => (
                      <tr key={s.id} className="border-b border-mudra-border/40">
                        <td className="py-2 font-semibold text-white">{s.profiles?.name || 'Trader'}</td>
                        <td className="py-2 text-right font-mono text-white">
                          🪙{Number(s.amount).toLocaleString('en-IN')}
                        </td>
                        <td className="py-2 text-center text-mudra-green font-bold">
                          +{(Number(s.rate) * 100).toFixed(0)}%
                        </td>
                        <td className="py-2 text-right font-mono text-mudra-gold font-bold">
                          🪙{Number(s.payout).toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                        </td>
                        <td className="py-2 text-center">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            s.status === 'withdrawn' ? 'bg-mudra-bg text-mudra-muted' : 'bg-emerald-950 text-emerald-400'
                          }`}>
                            {s.status.toUpperCase()}
                          </span>
                        </td>
                        <td className="py-2 text-right text-mudra-muted">
                          {new Date(s.matures_at).toLocaleDateString('en-IN')}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ── TRADE FEED ── */}
      {activeTab === 'trades' && (
        <div className="card">
          <h2 className="font-bold text-white mb-4">Live Trade Feed</h2>
          <div className="space-y-1 max-h-[500px] overflow-y-auto">
            {trades.length === 0 ? (
              <div className="text-mudra-muted text-center py-8">No trades yet</div>
            ) : (
              trades.map((t) => (
                <div
                  key={t.id}
                  className="flex items-center justify-between py-2 border-b border-mudra-border/50 text-sm"
                >
                  <span className="text-mudra-muted text-xs w-24 shrink-0">
                    {t.timestamp?.toDate?.()?.toLocaleTimeString('en-IN') || '--:--'}
                  </span>
                  <span className="font-semibold text-white w-28 truncate">{t.userName}</span>
                  <span
                    className={`font-semibold w-10 ${
                      t.type === 'buy' ? 'text-mudra-green' : 'text-mudra-red'
                    }`}
                  >
                    {t.type === 'buy' ? 'BUY' : 'SELL'}
                  </span>
                  <span className="font-mono text-white w-20">
                    {t.quantity}× {t.ticker}
                  </span>
                  <span className="font-mono text-mudra-muted text-xs flex items-center gap-0.5">
                    <MudraIcon className="w-3 h-3" />{t.totalValue?.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* ── LEADERBOARD ── */}
      {activeTab === 'board' && (
        <div className="card">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="font-bold text-white text-lg">🏆 Live Leaderboard ({board.length})</h2>
              <p className="text-xs text-mudra-muted">Click any player to inspect portfolio and calibrate funds</p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <div className="relative">
                <input
                  type="text"
                  value={leaderboardSearch}
                  onChange={(e) => setLeaderboardSearch(e.target.value)}
                  placeholder="🔍 Search ID (e.g. MUDRA004) or name..."
                  className="input text-xs py-1.5 px-3 w-64 font-mono"
                />
                {leaderboardSearch && (
                  <button
                    type="button"
                    onClick={() => setLeaderboardSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-mudra-muted hover:text-white text-xs font-bold"
                    title="Clear search"
                  >
                    ✕
                  </button>
                )}
              </div>
              <span className="text-xs font-mono text-mudra-gold bg-mudra-gold/10 border border-mudra-gold/30 px-2.5 py-1 rounded-lg">
                Admin Inspection Active
              </span>
            </div>
          </div>
          <div className="space-y-1">
            {board
              .map((entry, idx) => ({ entry, rank: idx + 1 }))
              .filter(({ entry }) => {
                const q = leaderboardSearch.trim().toLowerCase();
                if (!q) return true;
                return (
                  (entry.participantId || '').toLowerCase().includes(q) ||
                  (entry.name || '').toLowerCase().includes(q)
                );
              })
              .map(({ entry, rank }) => {
              const matchedUser = users.find(
                (u) => u.id === entry.uid || u.uid === entry.uid || (entry.participantId && u.participantId === entry.participantId)
              );
              const resolvedUid = matchedUser?.id || matchedUser?.uid || entry.uid;
              return (
              <div
                key={entry.uid}
                onClick={() => setInspectUserId(resolvedUid)}
                className="flex items-center justify-between py-2.5 px-3 rounded-lg border border-transparent hover:border-mudra-border hover:bg-mudra-bg/60 cursor-pointer transition-all text-sm group"
              >
                <span className="text-mudra-muted w-8 font-bold">#{rank}</span>
                <div className="flex-1 min-w-0 pr-2">
                  <div className="text-white font-semibold flex items-center gap-2">
                    <span className="truncate">{entry.name}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.2 rounded font-bold ${
                        entry.isTester
                          ? 'bg-amber-500/20 text-amber-300'
                          : entry.isAdmin
                          ? 'bg-purple-500/20 text-purple-300'
                          : 'bg-emerald-500/20 text-emerald-300'
                      }`}
                    >
                      {entry.isAdmin ? 'Admin' : entry.isTester ? 'Tester' : 'Participant'}
                    </span>
                  </div>
                  <div className="text-xs text-mudra-muted font-mono">{entry.participantId || '—'}</div>
                </div>
                <div className="text-right flex items-center gap-2 flex-wrap justify-end">
                  <span className="font-mono font-bold text-white flex items-center gap-0.5 text-sm">
                    <MudraIcon className="w-3.5 h-3.5" />
                    {(entry.totalValue || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggleForceLossDirect(resolvedUid, `${entry.name} (${entry.participantId || resolvedUid})`);
                    }}
                    className={`text-xs py-1 px-2.5 rounded-lg border font-bold transition-all ${
                      forceLossIds.has(resolvedUid)
                        ? 'bg-red-600/30 border-red-400 text-red-200 hover:bg-red-600/45'
                        : 'border-rose-500/30 text-rose-300 hover:bg-rose-950/50'
                    }`}
                    title="Force all trades by this ID to result in a loss"
                  >
                    {forceLossIds.has(resolvedUid) ? '🔴 Loss ON' : '📉 Hit Loss'}
                  </button>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setInspectUserId(resolvedUid);
                    }}
                    className="btn-outline text-xs py-1 px-2.5 text-mudra-gold border-mudra-gold/30 group-hover:border-mudra-gold font-bold"
                  >
                    ⚙️ Calibrate
                  </button>
                </div>
              </div>
                );
              })}
          </div>
        </div>
      )}

      {/* ── PLAYERS ── */}
      {activeTab === 'players' && (
        <div className="card">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="font-bold text-white text-lg">
                👥 Registered Players & Testers ({users.filter((u) => u.role !== 'admin').length})
              </h2>
              <p className="text-xs text-mudra-muted">
                God Admin controls — inspect live portfolio, grant funds, toggle public leaderboard visibility, or purge accounts.
              </p>
            </div>
            <button
              onClick={() => getAllUsers().then(setUsers)}
              className="btn-outline text-xs px-3 py-1.5 font-semibold text-mudra-gold border-mudra-gold/30 hover:bg-mudra-gold/10 shrink-0"
            >
              🔄 Refresh List
            </button>
          </div>

          {userModerationMsg && (
            <div
              className={`text-xs rounded-lg p-2.5 mb-3 font-semibold flex items-center justify-between ${
                userModerationMsg.startsWith('❌')
                  ? 'bg-red-950/60 border border-red-500/40 text-red-300'
                  : 'bg-emerald-950/60 border border-emerald-500/40 text-emerald-300'
              }`}
            >
              <span>{userModerationMsg}</span>
              <button
                type="button"
                onClick={() => setUserModerationMsg('')}
                className="text-mudra-muted hover:text-white ml-2 text-sm leading-none"
              >
                ✕
              </button>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-mudra-muted text-xs border-b border-mudra-border">
                <tr>
                  <th className="text-left pb-2">Name & Email</th>
                  <th className="text-left pb-2">Participant ID</th>
                  <th className="text-left pb-2">Status</th>
                  <th className="text-right pb-2">Cash Balance</th>
                  <th className="text-right pb-2">Leaderboard & Moderation Controls</th>
                </tr>
              </thead>
              <tbody>
                {users
                  .filter((u) => u.role !== 'admin')
                  .map((u) => (
                    <tr
                      key={u.uid || u.id}
                      className="border-b border-mudra-border/50 hover:bg-mudra-bg/50 transition-colors"
                    >
                      <td className="py-2.5 text-white font-semibold">
                        <div>{u.name}</div>
                        <div className="text-[11px] text-mudra-muted font-normal">{u.email}</div>
                      </td>
                      <td className="py-2.5 text-mudra-muted font-mono">{u.participantId || '—'}</td>
                      <td className="py-2.5">
                        <div className="flex flex-col gap-1 items-start">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              (u.participantId || '').startsWith('TRIAL')
                                ? 'bg-amber-500/20 text-amber-300'
                                : 'bg-emerald-500/20 text-emerald-300'
                            }`}
                          >
                            {(u.participantId || '').startsWith('TRIAL') ? 'Tester' : 'Participant'}
                          </span>
                          {u.isHiddenFromLeaderboard && (
                            <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30">
                              🙈 Hidden
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 text-right font-mono text-mudra-green font-bold">
                        <div className="flex items-center justify-end gap-1">
                          <MudraIcon className="w-3.5 h-3.5" />
                          {(u.cash || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                        </div>
                      </td>
                      <td className="py-2.5 text-right">
                        <div className="flex items-center justify-end gap-1.5 flex-wrap">
                          <button
                            type="button"
                            onClick={() => setInspectUserId(u.uid || u.id)}
                            className="btn-outline text-xs py-1 px-2.5 font-bold text-mudra-gold border-mudra-gold/40 hover:bg-mudra-gold/20"
                            title="Inspect portfolio, holdings, and trades"
                          >
                            ⚙️ Inspect
                          </button>
                          <button
                            type="button"
                            onClick={() => handleToggleLeaderboardVisibility(u)}
                            className={`text-xs py-1 px-2.5 font-bold rounded-lg border transition-all ${
                              u.isHiddenFromLeaderboard
                                ? 'border-emerald-500/40 text-emerald-300 bg-emerald-950/30 hover:bg-emerald-900/40'
                                : 'border-amber-500/40 text-amber-300 bg-amber-950/30 hover:bg-amber-900/40'
                            }`}
                            title={u.isHiddenFromLeaderboard ? 'Unhide from public leaderboard' : 'Hide from public leaderboard'}
                          >
                            {u.isHiddenFromLeaderboard ? '👁️ Show' : '🙈 Hide'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteUserDirect(u)}
                            className="text-xs py-1 px-2 font-bold rounded-lg border border-red-500/40 text-red-400 bg-red-950/30 hover:bg-red-900/40"
                            title="Permanently delete user profile and data"
                          >
                            🗑️
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── SETUP ── */}
      {activeTab === 'setup' && (
        <div className="grid md:grid-cols-2 gap-6">
          <div className="card">
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-bold text-white">⚙️ Event Setup & Market Schedule</h2>
              {eventConfig && (
                <span
                  className={`text-[11px] font-mono font-bold px-2 py-0.5 rounded ${
                    eventConfig.isOpen
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                      : 'bg-red-500/20 text-red-300 border border-red-500/40'
                  }`}
                >
                  {eventConfig.isOpen ? '🟢 MARKET OPEN' : '🔴 MARKET CLOSED'}
                </span>
              )}
            </div>

            {eventMsg && (
              <div className="mb-3 p-2.5 rounded-lg bg-mudra-bg border border-mudra-border text-xs text-white font-semibold">
                {eventMsg}
              </div>
            )}

            {/* Master Manual ON / OFF Switch */}
            {(() => {
              const isMasterOn = eventConfig ? eventConfig.isActive !== false && !eventConfig.isPaused : true;
              return (
                <div className="p-3 rounded-xl bg-mudra-bg border border-mudra-border mb-4 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-bold text-white">Master Market Power</div>
                    <div className="text-[11px] text-mudra-muted">
                      {isMasterOn
                        ? 'ON — follows calendar schedule (or stays open if no dates)'
                        : 'OFF — strictly halted, will never self-start'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={powerToggling || isMasterOn}
                      onClick={() => handleToggleMarketPower(true)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-all ${
                        isMasterOn
                          ? 'bg-emerald-600 text-white border-emerald-400'
                          : 'bg-mudra-card text-mudra-muted border-mudra-border hover:text-white'
                      }`}
                    >
                      ▶️ ON
                    </button>
                    <button
                      type="button"
                      disabled={powerToggling || !isMasterOn}
                      onClick={() => handleToggleMarketPower(false)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-all ${
                        !isMasterOn
                          ? 'bg-red-600 text-white border-red-400'
                          : 'bg-mudra-card text-mudra-muted border-mudra-border hover:text-white'
                      }`}
                    >
                      🛑 OFF
                    </button>
                  </div>
                </div>
              );
            })()}

            <div className="space-y-3">
              <div>
                <label className="text-xs text-mudra-muted block mb-1">Event Start (Calendar Auto-Open)</label>
                <input
                  type="datetime-local"
                  className="input"
                  value={eventStart}
                  onChange={(e) => setEventStart(e.target.value)}
                />
              </div>
              <div>
                <label className="text-xs text-mudra-muted block mb-1">Event End (Calendar Auto-Close)</label>
                <input
                  type="datetime-local"
                  className="input"
                  value={eventEnd}
                  onChange={(e) => setEventEnd(e.target.value)}
                />
              </div>

              {/* Daily Scheduled Close Window (IST) */}
              <div className="p-3 rounded-xl bg-mudra-bg border border-mudra-border/80 space-y-2">
                <div className="text-xs font-bold text-white">⏰ Daily Closed Window (IST)</div>
                <p className="text-[11px] text-mudra-muted">
                  Set a time range during which the market automatically stays closed every day (e.g. 22:00 to 09:00 or 13:00 to 14:00).
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-[11px] text-mudra-muted block mb-1">
                      Close From {closeStartTime ? `(${new Date(`2000-01-01T${closeStartTime}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : ''}
                    </label>
                    <input
                      type="time"
                      className="input text-xs"
                      value={closeStartTime}
                      onChange={(e) => setCloseStartTime(e.target.value)}
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-mudra-muted block mb-1">
                      Reopen At {closeEndTime ? `(${new Date(`2000-01-01T${closeEndTime}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : ''}
                    </label>
                    <input
                      type="time"
                      className="input text-xs"
                      value={closeEndTime}
                      onChange={(e) => setCloseEndTime(e.target.value)}
                    />
                  </div>
                </div>
              </div>

              <label className="flex items-center gap-2.5 text-xs text-white cursor-pointer select-none py-1">
                <input
                  type="checkbox"
                  checked={autoSchedule}
                  onChange={(e) => setAutoSchedule(e.target.checked)}
                  className="rounded border-mudra-border bg-mudra-bg accent-mudra-accent w-4 h-4"
                />
                <span>Auto-start & auto-close market at the scheduled calendar times</span>
              </label>

              <div className="flex gap-2">
                <button type="button" onClick={handleSetEvent} className="btn-primary flex-1">
                  Save Event Config
                </button>
                {(eventStart || eventEnd || closeStartTime || closeEndTime) && (
                  <button
                    type="button"
                    onClick={() => {
                      setEventStart('');
                      setEventEnd('');
                      setCloseStartTime('');
                      setCloseEndTime('');
                    }}
                    className="btn-outline px-3 text-xs"
                    title="Clear start, end & daily close times"
                  >
                    Clear Times
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="card">
            <h2 className="font-bold text-white mb-4">🌱 Initialize Market</h2>
            <p className="text-mudra-muted text-sm mb-4">
              Run this once before the event to seed all 30 company stocks into Supabase.
            </p>
            <button onClick={handleSeed} className="btn-green w-full py-3">
              Seed All 30 Stocks →
            </button>

            <div className="mt-4 p-3 bg-mudra-bg rounded-lg text-xs text-mudra-muted space-y-1">
              <div className="font-semibold text-white mb-2">Stocks that will be seeded:</div>
              {COMPANIES.map((c) => (
                <div key={c.ticker} className="flex justify-between">
                  <span className="font-mono">{c.ticker}</span>
                  <span>🪙{c.startPrice}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Admin Deep-Dive User Inspector & Fund Calibration Modal */}
      {inspectUserId && (
        <UserDetailModal
          userId={inspectUserId}
          onClose={() => {
            setInspectUserId(null);
            getAllUsers().then(setUsers);
          }}
        />
      )}
    </div>
  );
};

export default AdminPage;
