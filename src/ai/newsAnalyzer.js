import Anthropic from '@anthropic-ai/sdk';
import { COMPANIES } from '../data/companies';

// ─── AI & Autonomous News Analyzer ───────────────────────────────────────────
// 1. Prioritizes Groq / Claude if an API key is configured.
// 2. Seamlessly falls back to an intelligent built-in financial rule-engine
//    (ZERO API KEY REQUIRED) guaranteeing that publishing NEVER fails.
// 3. Strictly enforces that ALL affected tickers belong to the 30 Mudra stocks.

export const VALID_TICKERS = COMPANIES.map((c) => c.ticker);
const VALID_TICKER_SET = new Set(VALID_TICKERS);

const getCompanyList = () =>
  COMPANIES.map((c) => `${c.ticker} (${c.name}, ${c.sector}, Cap: ${c.category})`).join(', ');

const getSystemPrompt = () => `You are the lead algorithmic stock market analyst for MUDRA, a 7-day student trading simulation platform.
The market has EXACTLY these 30 companies (no other tickers exist in this world):
${getCompanyList()}

Analyze the given news article or social media post and determine how it impacts these specific stocks.
Respond with ONLY a valid, raw JSON object (no markdown quotes, no triple backticks, no explanations) in this exact schema:
{
  "affectedTickers": ["TICKER1", "TICKER2"],
  "sentiment": "positive" | "negative" | "neutral",
  "shockPercent": <number between -20.0 and 20.0>,
  "headline": "<punchy, professional financial news headline under 20 words>",
  "reasoning": "<one clear sentence explaining how the news causes this price shock>"
}

Rules:
- Select ONLY tickers that belong strictly to the 30 companies above.
- shockPercent represents immediate price movement (e.g. 8.5 for +8.5%, -6.2 for -6.2%).
- If news affects a sector, choose the matching Mudra companies in that sector.`;

// ─── SECTOR KEYWORD MAPPINGS (MUDRA 30 EQUITIES) ──────────────────────────────
const SECTOR_MAPPINGS = [
  {
    keywords: ['bank', 'banking', 'rbi', 'interest', 'rate', 'loan', 'repo', 'nii', 'credit', 'deposit', 'npa', 'fintech'],
    tickers: ['SBM', 'ICB', 'AXORA'],
  },
  {
    keywords: ['auto', 'car', 'ev', 'battery', 'vehicle', 'motor', 'truck', 'suv', 'mobility', 'automotive'],
    tickers: ['MATA', 'MHNDR', 'MUL'],
  },
  {
    keywords: ['tech', 'software', 'ai', 'cloud', 'chip', 'semiconductor', 'it', 'cyber', 'data', 'digital'],
    tickers: ['VNTR', 'MIS', 'UPDT', 'JIC'],
  },
  {
    keywords: ['oil', 'petrol', 'fuel', 'energy', 'gas', 'power', 'coal', 'solar', 'hydrogen', 'mining', 'port', 'refinery'],
    tickers: ['MPET', 'MDMP', 'COALM', 'ADANI'],
  },
  {
    keywords: ['pharma', 'drug', 'health', 'fda', 'medicine', 'hospital', 'vaccine', 'clinical', 'biotech'],
    tickers: ['DRANNA', 'PIPLA', 'PIO'],
  },
  {
    keywords: ['telecom', '5g', 'spectrum', 'network', 'flight', 'airline', 'aviation', 'airport', 'airfare'],
    tickers: ['AIRPEL', 'VITE', 'JORDAR'],
  },
  {
    keywords: ['fmcg', 'consumer', 'food', 'paint', 'salt', 'beauty', 'retail', 'grocery', 'inflation', 'cosmetics'],
    tickers: ['MDPAINTS', 'PALLEJI', 'SALT', 'LAKHME', 'HUDA'],
  },
  {
    keywords: ['infra', 'rail', 'railway', 'steel', 'forge', 'cement', 'construction', 'bridge', 'highway', 'heavy', 'engineering', 'polymer'],
    tickers: ['MDRAJ', 'MHEL', 'HRNE', 'PVS', 'XYZP'],
  },
];

// ─── BUILT-IN OFFLINE ANALYZER (NO API KEY REQUIRED) ─────────────────────────
export const analyzeBuiltInRuleBased = (newsText) => {
  const lower = newsText.toLowerCase();

  // 1. Direct Ticker and Company Name Matching
  const matchedTickers = new Set();
  COMPANIES.forEach((c) => {
    const tLower = c.ticker.toLowerCase();
    const nameLower = c.name.toLowerCase();
    const shortLower = c.shortName.toLowerCase();
    if (
      new RegExp(`\\b${tLower}\\b`, 'i').test(lower) ||
      lower.includes(nameLower) ||
      lower.includes(shortLower)
    ) {
      matchedTickers.add(c.ticker);
    }
  });

  // 2. Sector Keyword Matching
  if (matchedTickers.size === 0) {
    SECTOR_MAPPINGS.forEach((sec) => {
      const hits = sec.keywords.filter((kw) => lower.includes(kw));
      if (hits.length > 0) {
        sec.tickers.forEach((t) => matchedTickers.add(t));
      }
    });
  }

  // 3. Fallback: If no sector matched, pick 2 bellwether stocks
  if (matchedTickers.size === 0) {
    matchedTickers.add('SBM');
    matchedTickers.add('VNTR');
  }

  // Cap to top 3 relevant tickers to maintain focused price impact
  const affectedTickers = Array.from(matchedTickers).slice(0, 3);

  // 4. Sentiment Scoring
  const posWords = [
    'surge', 'jump', 'gain', 'profit', 'record', 'beat', 'expansion', 'award',
    'contract', 'bullish', 'rise', 'soar', 'upgraded', 'boost', 'grow', 'rally',
    'success', 'high', 'tender', 'dividend', 'revenue', 'green', 'breakthrough',
  ];
  const negWords = [
    'plunge', 'drop', 'loss', 'slump', 'fall', 'crash', 'delay', 'penalty',
    'shortage', 'ban', 'bearish', 'warn', 'decline', 'probe', 'scandal', 'deficit',
    'cut', 'disruption', 'fine', 'inflation', 'downgrade', 'fraud', 'strike',
  ];

  let score = 0;
  posWords.forEach((w) => {
    if (lower.includes(w)) score += 1;
  });
  negWords.forEach((w) => {
    if (lower.includes(w)) score -= 1;
  });

  let sentiment = 'neutral';
  let shockPercent = 1.5;
  if (score > 0) {
    sentiment = 'positive';
    shockPercent = Math.min(14.0, parseFloat((4.0 + score * 1.8).toFixed(1)));
  } else if (score < 0) {
    sentiment = 'negative';
    shockPercent = Math.max(-14.0, parseFloat((-4.0 + score * 1.8).toFixed(1)));
  }

  // 5. Generate Punchy Headline
  const firstSentence = newsText.split(/[.\n]/)[0].trim();
  const headline =
    firstSentence.length > 12 && firstSentence.length < 110
      ? firstSentence
      : `${affectedTickers.join(' & ')} Reacts as Market Evaluates Latest Corporate Developments`;

  const reasoning =
    sentiment === 'positive'
      ? `Favorable operational expansion and sector momentum trigger buying interest in ${affectedTickers.join(', ')}.`
      : sentiment === 'negative'
      ? `Margin pressure and heightened headwinds lead to near-term profit booking across ${affectedTickers.join(', ')}.`
      : `Macroeconomic equilibrium keeps valuation steady for ${affectedTickers.join(', ')}.`;

  return {
    affectedTickers,
    sentiment,
    shockPercent,
    headline,
    reasoning,
    engine: 'Autonomous Financial Engine (Zero Key Required)',
  };
};

// ─── Groq (Llama 3.3) ────────────────────────────────────────────────────────
export const analyzeWithGroq = async (newsText, customApiKey = null) => {
  const apiKey = customApiKey || import.meta.env.VITE_GROQ_API_KEY;
  if (!apiKey) throw new Error('Groq API Key is not configured');

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: getSystemPrompt() },
        { role: 'user', content: newsText },
      ],
      temperature: 0.2,
      response_format: { type: 'json_object' },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Groq API request failed: ${res.status} - ${errBody}`);
  }

  const data = await res.json();
  const raw = data.choices[0].message.content.trim();
  return JSON.parse(raw);
};

// ─── Claude (Anthropic) ───────────────────────────────────────────────────────
export const analyzeWithClaude = async (newsText, customApiKey = null) => {
  const apiKey = customApiKey || import.meta.env.VITE_CLAUDE_API_KEY;
  if (!apiKey) throw new Error('Claude API Key is not configured');

  const client = new Anthropic({
    apiKey: apiKey.trim(),
    dangerouslyAllowBrowser: true,
  });

  const message = await client.messages.create({
    model: 'claude-sonnet-4-5',
    max_tokens: 600,
    system: getSystemPrompt(),
    messages: [{ role: 'user', content: newsText }],
  });

  let raw = message.content[0].text.trim();
  if (raw.startsWith('```')) {
    raw = raw.replace(/^```(json)?\s*/i, '').replace(/```$/i, '').trim();
  }
  return JSON.parse(raw);
};

// ─── Main Dispatcher with Strict 30-Stock Sanitizer ──────────────────────────
export const analyzeNews = async (newsText, preferredEngine = 'groq', customKey = null) => {
  const groqKey = customKey || import.meta.env.VITE_GROQ_API_KEY;
  const claudeKey = customKey || import.meta.env.VITE_CLAUDE_API_KEY;

  let rawResult = null;

  // 1. Try Groq if configured
  if (preferredEngine === 'groq' && groqKey) {
    try {
      const res = await analyzeWithGroq(newsText, groqKey);
      rawResult = { ...res, engine: 'Groq (Llama 3.3 70B)' };
    } catch (err) {
      console.warn('Groq failed, trying Claude or built-in fallback:', err.message);
    }
  }

  // 2. Try Claude if Groq wasn't used or failed
  if (!rawResult && claudeKey) {
    try {
      const res = await analyzeWithClaude(newsText, claudeKey);
      rawResult = { ...res, engine: 'Claude Sonnet' };
    } catch (err) {
      console.warn('Claude failed, using built-in fallback:', err.message);
    }
  }

  // 3. Fallback to Autonomous Built-in Analyzer (No API key needed!)
  if (!rawResult) {
    rawResult = analyzeBuiltInRuleBased(newsText);
  }

  // 4. Strict Sanitizer: Ensure ALL tickers belong to the 30 Mudra companies
  let sanitizedTickers = (rawResult.affectedTickers || []).filter((t) =>
    VALID_TICKER_SET.has(t)
  );

  // If external LLM hallucinated non-existent stocks (e.g. AAPL, TSLA), extract matching Mudra stocks
  if (sanitizedTickers.length === 0) {
    const fallback = analyzeBuiltInRuleBased(newsText);
    sanitizedTickers = fallback.affectedTickers;
  }

  return {
    ...rawResult,
    affectedTickers: sanitizedTickers,
    shockPercent: Number(rawResult.shockPercent || 0),
  };
};

// ─── AI Stock-Targeted News Generator ────────────────────────────────────────
const BUILTIN_STOCK_NEWS_TEMPLATES = {
  positive: [
    (names, tickers, sector) => ({
      headline: `${names} Reports Breakout Quarterly Earnings & Margin Expansion — ${sector} Sentiment Surges`,
      body: `${names} (${tickers}) delivered stronger-than-expected revenue growth and healthy operating cash flows this quarter. Institutional desks raised forward guidance across the ${sector} space, citing robust domestic demand and expanding order books.`,
      shockPercent: 8.5,
    }),
    (names, tickers, sector) => ({
      headline: `${names} Secures Landmark Strategic Contract Worth ₹2,400 Cr`,
      body: `In a regulatory filing today, ${names} (${tickers}) confirmed a multi-year commercial agreement expected to significantly boost ${sector} segment profitability over the coming quarters.`,
      shockPercent: 10.0,
    }),
    (names, tickers, sector) => ({
      headline: `Global Brokerage Upgrades ${names} on Strong ${sector} Tailwinds`,
      body: `Leading equity research desks upgraded ${names} (${tickers}) following accelerating market share gains and disciplined capital allocation.`,
      shockPercent: 6.5,
    }),
  ],
  negative: [
    (names, tickers, sector) => ({
      headline: `${names} Faces Regulatory Scrutiny & Margin Pressure — ${sector} Shares Under Pressure`,
      body: `${names} (${tickers}) disclosed rising input costs and an ongoing compliance review that could weigh on near-term ${sector} earnings. Analysts expect cautious institutional positioning until clarity emerges.`,
      shockPercent: -8.5,
    }),
    (names, tickers, sector) => ({
      headline: `${names} Cuts Full-Year Guidance Amid ${sector} Demand Slowdown`,
      body: `Management at ${names} (${tickers}) trimmed revenue projections for the current fiscal period, citing softer order inflows and supply-chain headwinds.`,
      shockPercent: -10.5,
    }),
    (names, tickers, sector) => ({
      headline: `Block Deal Sell-Off Hits ${names} as Institutional Investors Trim ${sector} Exposure`,
      body: `Heavy block selling weighed on ${names} (${tickers}) today as funds rotated out of high-beta ${sector} counters ahead of macro data.`,
      shockPercent: -7.0,
    }),
  ],
  neutral: [
    (names, tickers, sector) => ({
      headline: `${names} Announces Annual ${sector} Strategy & Board Review`,
      body: `${names} (${tickers}) concluded its quarterly strategic review, reiterating steady operational targets with no immediate changes to capital expenditure.`,
      shockPercent: 0,
    }),
  ],
};

export const generateStockNewsWithAI = async (tickers = [], direction = 'auto') => {
  const cleanTickers = (Array.isArray(tickers) ? tickers : []).filter((t) => VALID_TICKER_SET.has(t));
  if (cleanTickers.length === 0) {
    throw new Error('Please select at least one stock first.');
  }

  const selectedCompanies = cleanTickers
    .map((t) => COMPANIES.find((c) => c.ticker === t))
    .filter(Boolean);

  const resolvedSentiment =
    direction === 'positive' || direction === 'negative' || direction === 'neutral'
      ? direction
      : Math.random() > 0.45
      ? 'positive'
      : 'negative';

  const companySummary = selectedCompanies
    .map((c) => `${c.ticker} (${c.name}, Sector: ${c.sector})`)
    .join(', ');

  const prompt = `Generate a realistic breaking financial news article specifically about these Mudra Exchange companies: ${companySummary}.
Target sentiment: ${resolvedSentiment}.
Return ONLY a raw JSON object:
{
  "headline": "<punchy financial news headline under 18 words naming the company/companies>",
  "body": "<2-3 sentence realistic financial news report>",
  "sentiment": "${resolvedSentiment}",
  "shockPercent": <number: +4 to +14 if positive, -4 to -14 if negative, 0 if neutral>,
  "reasoning": "<1 sentence explaining why this moves the selected stock(s)>"
}`;

  const groqKey = import.meta.env.VITE_GROQ_API_KEY;
  if (groqKey) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${groqKey.trim()}`,
        },
        body: JSON.stringify({
          model: 'llama-3.3-70b-versatile',
          messages: [
            { role: 'system', content: 'You are a financial newswire editor. Output valid JSON only.' },
            { role: 'user', content: prompt },
          ],
          temperature: 0.7,
          response_format: { type: 'json_object' },
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const parsed = JSON.parse(data.choices[0].message.content.trim());
        return {
          headline: parsed.headline,
          body: parsed.body || '',
          sentiment: parsed.sentiment || resolvedSentiment,
          shockPercent: Number(parsed.shockPercent ?? (resolvedSentiment === 'positive' ? 8 : -8)),
          affectedTickers: cleanTickers,
          reasoning: parsed.reasoning || `AI-generated ${resolvedSentiment} catalyst for ${cleanTickers.join(', ')}.`,
          engine: 'Groq (Llama 3.3 70B)',
        };
      }
    } catch (err) {
      console.warn('Groq stock news generation failed, using built-in generator:', err.message);
    }
  }

  const claudeKey = import.meta.env.VITE_CLAUDE_API_KEY;
  if (claudeKey) {
    try {
      const client = new Anthropic({ apiKey: claudeKey.trim(), dangerouslyAllowBrowser: true });
      const msg = await client.messages.create({
        model: 'claude-sonnet-4-5',
        max_tokens: 450,
        messages: [{ role: 'user', content: prompt }],
      });
      let raw = msg.content[0].text.trim();
      if (raw.startsWith('```')) {
        raw = raw.replace(/^```(json)?\s*/i, '').replace(/```$/i, '').trim();
      }
      const parsed = JSON.parse(raw);
      return {
        headline: parsed.headline,
        body: parsed.body || '',
        sentiment: parsed.sentiment || resolvedSentiment,
        shockPercent: Number(parsed.shockPercent ?? (resolvedSentiment === 'positive' ? 8 : -8)),
        affectedTickers: cleanTickers,
        reasoning: parsed.reasoning || `AI-generated ${resolvedSentiment} catalyst for ${cleanTickers.join(', ')}.`,
        engine: 'Claude Sonnet',
      };
    } catch (err) {
      console.warn('Claude stock news generation failed, using built-in generator:', err.message);
    }
  }

  // Zero-key built-in financial newswire fallback
  const names = selectedCompanies.map((c) => c.name).join(' & ');
  const tickerStr = cleanTickers.join(', ');
  const sector = selectedCompanies[0]?.sector || 'Equities';
  const pool = BUILTIN_STOCK_NEWS_TEMPLATES[resolvedSentiment] || BUILTIN_STOCK_NEWS_TEMPLATES.positive;
  const templateFn = pool[Math.floor(Math.random() * pool.length)];
  const generated = templateFn(names, tickerStr, sector);

  return {
    headline: generated.headline,
    body: generated.body,
    sentiment: resolvedSentiment,
    shockPercent: generated.shockPercent,
    affectedTickers: cleanTickers,
    reasoning: `Targeted ${resolvedSentiment} news catalyst generated for ${tickerStr}.`,
    engine: 'built-in-ai',
  };
};
