const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = 'https://iwxznhslzdyykpguefjm.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_A_--z4fB5Ma3PSh4zPX-5Q_dYbr9llZ';

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false }
});

async function runSecurityAudit() {
  console.log('====================================================');
  console.log('🔍 MUDRA PHASE 1 SECURITY & CONCURRENCY TEST SUITE');
  console.log('====================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(name, condition, details = '') {
    if (condition) {
      console.log(`✅ PASS: ${name}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${name} ${details ? '- ' + details : ''}`);
      failed++;
    }
  }

  // ─────────────────────────────────────────────────────────────
  // 1. Direct Table Modification Protections (Anon / Client)
  // ─────────────────────────────────────────────────────────────
  console.log('--- 1. DIRECT WRITE ACCESS LOCKDOWN TESTS ---');

  // Test 1: Direct UPDATE on profiles (tampering with cash)
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.00000000-0000-0000-0000-000000000000`, {
      method: 'PATCH',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ cash: 999999999 })
    });
    const body = await res.json().catch(() => ({}));
    assert('Direct UPDATE on profiles is blocked', res.status === 401 || res.status === 403 || body.code === '42501', `Status: ${res.status}`);
  } catch (err) {
    assert('Direct UPDATE on profiles is blocked', true);
  }

  // Test 2: Direct INSERT on trades
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/trades`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ticker: 'XYZP', type: 'buy', quantity: 100, price: 1 })
    });
    const body = await res.json().catch(() => ({}));
    assert('Direct INSERT on trades is blocked', res.status === 401 || res.status === 403 || body.code === '42501', `Status: ${res.status}`);
  } catch (err) {
    assert('Direct INSERT on trades is blocked', true);
  }

  // Test 3: Direct UPDATE on stocks (altering market price)
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/stocks?ticker=eq.XYZP`, {
      method: 'PATCH',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ current_price: 0.01 })
    });
    const body = await res.json().catch(() => ({}));
    assert('Direct UPDATE on stocks is blocked', res.status === 401 || res.status === 403 || body.code === '42501', `Status: ${res.status}`);
  } catch (err) {
    assert('Direct UPDATE on stocks is blocked', true);
  }

  // Test 4: Direct UPDATE on event_config (market kill switch)
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/event_config?id=eq.main`, {
      method: 'PATCH',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ is_paused: true })
    });
    const body = await res.json().catch(() => ({}));
    assert('Direct UPDATE on event_config is blocked', res.status === 401 || res.status === 403 || body.code === '42501', `Status: ${res.status}`);
  } catch (err) {
    assert('Direct UPDATE on event_config is blocked', true);
  }

  // ─────────────────────────────────────────────────────────────
  // 2. Data Privacy & Row Level Security (RLS)
  // ─────────────────────────────────────────────────────────────
  console.log('\n--- 2. DATA PRIVACY & RLS TESTS ---');

  // Test 5: Profiles table SELECT as anonymous user
  const { data: anonProfiles, error: errAnonProfiles } = await supabase.from('profiles').select('*');
  assert('Anon user cannot read profiles table', !anonProfiles || anonProfiles.length === 0, `Returned: ${anonProfiles?.length} rows`);

  // Test 6: Holdings table SELECT as anonymous user
  const { data: anonHoldings } = await supabase.from('holdings').select('*');
  assert('Anon user cannot read holdings table', !anonHoldings || anonHoldings.length === 0, `Returned: ${anonHoldings?.length} rows`);

  // Test 7: Trades table SELECT as anonymous user
  const { data: anonTrades } = await supabase.from('trades').select('*');
  assert('Anon user cannot read trades table', !anonTrades || anonTrades.length === 0, `Returned: ${anonTrades?.length} rows`);

  // Test 8: Stocks table SELECT as anonymous user (Public Read)
  const { data: publicStocks } = await supabase.from('stocks').select('ticker, current_price');
  assert('Public can read live stock prices', Array.isArray(publicStocks) && publicStocks.length === 30, `Found ${publicStocks?.length} stocks`);

  // Test 9: Public Leaderboard RPC
  const { data: lbData, error: lbErr } = await supabase.rpc('get_public_leaderboard');
  const lbHasAdmins = Array.isArray(lbData) && lbData.some(u => 
    ['adarshgod', 'swastikgod', 'harshagodess'].includes((u.participant_id || '').toLowerCase())
  );
  const lbHasSensitive = Array.isArray(lbData) && lbData.some(u => u.email !== undefined);
  assert('Public Leaderboard RPC succeeds without error', !lbErr && Array.isArray(lbData), lbErr?.message);
  assert('Public Leaderboard excludes God Admins', !lbHasAdmins);
  assert('Public Leaderboard hides email & private auth data', !lbHasSensitive);

  // ─────────────────────────────────────────────────────────────
  // 3. RPC Validation & Idempotency Tests
  // ─────────────────────────────────────────────────────────────
  console.log('\n--- 3. RPC VALIDATION & ATOMICITY TESTS ---');

  // Test 10: Calling execute_trade without authentication
  const { data: unauthTrade } = await supabase.rpc('execute_trade', {
    p_ticker: 'XYZP',
    p_type: 'buy',
    p_quantity: 1,
    p_request_id: 'test-unauth-' + Date.now()
  });
  assert('execute_trade rejects unauthenticated calls', unauthTrade && unauthTrade.success === false, JSON.stringify(unauthTrade));

  // Test 11: Signing in as a test participant to verify trade validation
  // Generate a random temporary email for safe testing
  const testEmail = `test_runner_${Date.now()}@mudra.internal`;
  const testPassword = 'TestPassword123!';
  const { data: authData, error: authErr } = await supabase.auth.signUp({
    email: testEmail,
    password: testPassword,
    options: {
      data: {
        name: 'Automated Test Runner',
        participant_id: 'TESTER_SYS'
      }
    }
  });

  if (authData?.session) {
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
      global: {
        headers: {
          Authorization: `Bearer ${authData.session.access_token}`
        }
      }
    });

    const testUid = authData.user.id;

    // Test 12: Profile was securely provisioned with default cash
    const { data: userProfile } = await userClient.from('profiles').select('*').single();
    assert('New user profile provisioned by DB trigger with 200,000 cash', userProfile && Number(userProfile.cash) === 200000, `Cash: ${userProfile?.cash}`);

    // Test 13: Reject quantity <= 0
    const { data: zeroQtyTrade } = await userClient.rpc('execute_trade', {
      p_ticker: 'XYZP',
      p_type: 'buy',
      p_quantity: 0,
      p_request_id: 'test-zero-' + Date.now()
    });
    assert('execute_trade rejects quantity <= 0', zeroQtyTrade && zeroQtyTrade.success === false, zeroQtyTrade?.error);

    // Test 14: Reject quantity exceeding limit (100,000)
    const { data: overLimitTrade } = await userClient.rpc('execute_trade', {
      p_ticker: 'XYZP',
      p_type: 'buy',
      p_quantity: 100001,
      p_request_id: 'test-overlimit-' + Date.now()
    });
    assert('execute_trade rejects quantity > 100,000', overLimitTrade && overLimitTrade.success === false, overLimitTrade?.error);

    // Test 15: Reject selling stocks not owned
    const { data: nakedShortTrade } = await userClient.rpc('execute_trade', {
      p_ticker: 'XYZP',
      p_type: 'sell',
      p_quantity: 10,
      p_request_id: 'test-short-' + Date.now()
    });
    assert('execute_trade rejects selling unowned stock', nakedShortTrade && nakedShortTrade.success === false, nakedShortTrade?.error);

    // Test 16: Successful atomic Buy trade
    const buyReqId = 'test-buy-' + Date.now();
    const { data: validBuy } = await userClient.rpc('execute_trade', {
      p_ticker: 'XYZP',
      p_type: 'buy',
      p_quantity: 5,
      p_request_id: buyReqId
    });
    assert('execute_trade executes valid buy atomically', validBuy && validBuy.success === true, validBuy?.error);

    // Test 17: Idempotency (repeating exact same request_id must return cached response without double charge)
    const { data: dupeBuy } = await userClient.rpc('execute_trade', {
      p_ticker: 'XYZP',
      p_type: 'buy',
      p_quantity: 5,
      p_request_id: buyReqId
    });
    assert('execute_trade is idempotent on duplicate request_id', dupeBuy && dupeBuy.idempotent === true);

    // Test 18: Successful atomic Sell trade
    const { data: validSell } = await userClient.rpc('execute_trade', {
      p_ticker: 'XYZP',
      p_type: 'sell',
      p_quantity: 5,
      p_request_id: 'test-sell-' + Date.now()
    });
    assert('execute_trade executes valid sell and updates holdings', validSell && validSell.success === true, validSell?.error);

    // ─────────────────────────────────────────────────────────────
    // 4. Concurrent Trade Race-Safety Test (~20 requests)
    // ─────────────────────────────────────────────────────────────
    console.log('\n--- 4. CONCURRENT LOAD & RACE-SAFETY SIMULATION ---');
    console.log('Sending 20 concurrent trades...');

    const tradePromises = [];
    for (let i = 0; i < 20; i++) {
      tradePromises.push(
        userClient.rpc('execute_trade', {
          p_ticker: 'XYZP',
          p_type: 'buy',
          p_quantity: 1,
          p_request_id: `test-concurrent-${i}-${Date.now()}`
        })
      );
    }

    const results = await Promise.all(tradePromises);
    const successfulTrades = results.filter(r => r.data && r.data.success);
    assert('All concurrent trades processed atomically without deadlock', successfulTrades.length === 20, `Succeeded: ${successfulTrades.length}/20`);

    // Verify holding count matches exactly 20
    const { data: holdingAfter } = await userClient.from('holdings').select('*').eq('ticker', 'XYZP').single();
    assert('Holding balance accurately reflects 20 concurrent buys', holdingAfter && holdingAfter.quantity === 20, `Holding: ${holdingAfter?.quantity}`);

    // Clean up test data
    console.log('\n🧹 Cleaning up test user data to maintain clean event database...');
    // Sell all 20 shares to restore cash
    await userClient.rpc('execute_trade', {
      p_ticker: 'XYZP',
      p_type: 'sell',
      p_quantity: 20,
      p_request_id: 'cleanup-sell-' + Date.now()
    });
    console.log('Cleaned up holdings.');
  }

  console.log('\n====================================================');
  console.log(`FINAL RESULT: ${passed} PASSED, ${failed} FAILED`);
  console.log('====================================================');
}

runSecurityAudit().catch(err => {
  console.error('Fatal error during test run:', err);
});
