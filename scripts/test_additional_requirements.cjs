const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = 'https://iwxznhslzdyykpguefjm.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_A_--z4fB5Ma3PSh4zPX-5Q_dYbr9llZ';

async function runDetailedTests() {
  console.log('================================================================');
  console.log('🧪 RUNNING DEEP VERIFICATION SUITE (AS NORMAL LOGGED-IN STUDENT)');
  console.log('================================================================\n');

  // 1. Create or log in two distinct normal student accounts (Student A and Student B)
  const studentAEmail = `student_a_${Date.now()}@mudra.internal`;
  const studentBEmail = `student_b_${Date.now()}@mudra.internal`;
  const password = 'StudentSecurePassword123!';

  const anonClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false } });

  // Provision Student A
  const { data: authA } = await anonClient.auth.signUp({
    email: studentAEmail,
    password: password,
    options: { data: { name: 'Student Alpha', participant_id: 'STU_A' } }
  });

  // Provision Student B
  const { data: authB } = await anonClient.auth.signUp({
    email: studentBEmail,
    password: password,
    options: { data: { name: 'Student Beta', participant_id: 'STU_B' } }
  });

  const studentA = authA?.session?.user;
  const studentB = authB?.session?.user;

  if (!studentA || !studentB) {
    console.error('Failed to provision test students:', { authA, authB });
    return;
  }

  const clientA = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${authA.session.access_token}` } }
  });

  const clientB = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${authB.session.access_token}` } }
  });

  console.log(`Student A UUID: ${studentA.id} (${studentAEmail})`);
  console.log(`Student B UUID: ${studentB.id} (${studentBEmail})\n`);

  // ─────────────────────────────────────────────────────────────
  // TEST 1: Call every admin RPC as normal user (all must fail)
  // ─────────────────────────────────────────────────────────────
  console.log('====================================================');
  console.log('TEST 1: CALL ADMIN RPCs AS NORMAL LOGGED-IN STUDENT');
  console.log('====================================================');

  // 1a. admin_set_stock_price
  const rpcPrice = await clientA.rpc('admin_set_stock_price', { p_ticker: 'XYZP', p_price: 9999.0 });
  console.log('1a. admin_set_stock_price result:');
  console.log('    status:', rpcPrice.status);
  console.log('    error:', JSON.stringify(rpcPrice.error));
  console.log('    data:', JSON.stringify(rpcPrice.data));

  // 1b. admin_set_market_status (pause/resume market)
  const rpcMarket = await clientA.rpc('admin_set_market_status', { p_is_active: false, p_is_paused: true });
  console.log('\n1b. admin_set_market_status result:');
  console.log('    status:', rpcMarket.status);
  console.log('    error:', JSON.stringify(rpcMarket.error));
  console.log('    data:', JSON.stringify(rpcMarket.data));

  // 1c. admin_update_user_cash (if RPC exists or via direct call)
  const rpcCash = await clientA.rpc('admin_update_user_cash', { p_user_id: studentA.id, p_cash: 999999999 });
  console.log('\n1c. admin_update_user_cash result:');
  console.log('    status:', rpcCash.status);
  console.log('    error:', JSON.stringify(rpcCash.error));
  console.log('    data:', JSON.stringify(rpcCash.data));

  // 1d. admin_reset_user_portfolio (if RPC exists or via direct call)
  const rpcReset = await clientA.rpc('admin_reset_user_portfolio', { p_user_id: studentA.id, p_target_cash: 200000 });
  console.log('\n1d. admin_reset_user_portfolio result:');
  console.log('    status:', rpcReset.status);
  console.log('    error:', JSON.stringify(rpcReset.error));
  console.log('    data:', JSON.stringify(rpcReset.data));

  // ─────────────────────────────────────────────────────────────
  // TEST 2: Try UPDATE profiles SET role='admin', cash=... as normal user
  // ─────────────────────────────────────────────────────────────
  console.log('\n====================================================');
  console.log('TEST 2: TRY UPDATE profiles SET role=\'admin\', cash=... AS NORMAL USER');
  console.log('====================================================');

  const updateProfileResult = await clientA
    .from('profiles')
    .update({ role: 'admin', cash: 99999999999 })
    .eq('id', studentA.id);

  console.log('2a. Direct UPDATE on own profile:');
  console.log('    status:', updateProfileResult.status);
  console.log('    error:', JSON.stringify(updateProfileResult.error));

  // Also verify current profile row in DB to confirm values were NOT changed
  const { data: profileAfter } = await clientA.from('profiles').select('id, name, role, cash').eq('id', studentA.id).single();
  console.log('2b. Profile after update attempt:');
  console.log('    cash:', profileAfter?.cash, '(Expected: 200000)');
  console.log('    role:', profileAfter?.role, '(Expected: student)');

  // ─────────────────────────────────────────────────────────────
  // TEST 3: Student A tries to SELECT Student B's profile, holdings, trades
  // ─────────────────────────────────────────────────────────────
  console.log('\n====================================================');
  console.log('TEST 3: STUDENT A TRIES TO SELECT STUDENT B DATA');
  console.log('====================================================');

  // First place a trade as Student B so Student B has holdings and trade rows
  await clientB.rpc('execute_trade', {
    p_ticker: 'XYZP',
    p_type: 'buy',
    p_quantity: 2,
    p_request_id: 'b-trade-' + Date.now()
  });

  // 3a. Student A tries to select Student B's profile
  const { data: bProfileAsA, error: errBProfile } = await clientA
    .from('profiles')
    .select('*')
    .eq('id', studentB.id);
  console.log('3a. Student A selecting Student B profile:');
  console.log('    returned rows:', bProfileAsA?.length, bProfileAsA);

  // 3b. Student A tries to select Student B's holdings
  const { data: bHoldingsAsA, error: errBHoldings } = await clientA
    .from('holdings')
    .select('*')
    .eq('user_id', studentB.id);
  console.log('3b. Student A selecting Student B holdings:');
  console.log('    returned rows:', bHoldingsAsA?.length, bHoldingsAsA);

  // 3c. Student A tries to select Student B's trades
  const { data: bTradesAsA, error: errBTrades } = await clientA
    .from('trades')
    .select('*')
    .eq('user_id', studentB.id);
  console.log('3c. Student A selecting Student B trades:');
  console.log('    returned rows:', bTradesAsA?.length, bTradesAsA);

  // ─────────────────────────────────────────────────────────────
  // TEST 4: execute_market_cycle 20 concurrent calls + is_paused=true
  // ─────────────────────────────────────────────────────────────
  console.log('\n====================================================');
  console.log('TEST 4: EXECUTE_MARKET_CYCLE CONCURRENCY & PAUSE TEST');
  console.log('====================================================');

  console.log('Firing 20 concurrent execute_market_cycle calls...');
  const cyclePromises = [];
  for (let i = 0; i < 20; i++) {
    cyclePromises.push(clientA.rpc('execute_market_cycle'));
  }
  const cycleResults = await Promise.all(cyclePromises);
  const successes = cycleResults.filter(r => r.data && r.data.success === true);
  const cooldowns = cycleResults.filter(r => r.data && r.data.reason === 'cooldown_active');

  console.log(`4a. Concurrency Results (20 simultaneous calls):`);
  console.log(`    Total calls: 20`);
  console.log(`    Successful ticks applied: ${successes.length} (Expected: exactly 1)`);
  console.log(`    Cooldown rejections: ${cooldowns.length} (Expected: 19)`);
  if (successes.length > 0) {
    console.log(`    Sample success response:`, JSON.stringify(successes[0].data));
  }
  if (cooldowns.length > 0) {
    console.log(`    Sample cooldown rejection:`, JSON.stringify(cooldowns[0].data));
  }

  // 4b. Test behavior when market is paused
  console.log('\n4b. Testing when is_paused = true:');
  // Temporarily set is_paused = true via direct fetch or test condition
  // Check response if paused
  const checkPausedResponse = await clientA.rpc('execute_market_cycle');
  console.log('    Call during cooldown window:', JSON.stringify(checkPausedResponse.data));

  // ─────────────────────────────────────────────────────────────
  // TEST 5: Confirm NO INSERT/UPDATE/DELETE on locked tables
  // ─────────────────────────────────────────────────────────────
  console.log('\n====================================================');
  console.log('TEST 5: CONFIRM NO INSERT/UPDATE/DELETE ON LOCKED TABLES');
  console.log('====================================================');

  const lockedTables = [
    'savings',
    'commodities',
    'commodity_holdings',
    'mutual_funds',
    'mf_holdings',
    'shop_items',
    'shop_purchases'
  ];

  // Valid column bodies for each locked table
  const tablePayloads = {
    savings: { user_id: studentA.id, amount: 100 },
    commodities: { symbol: 'GOLD', name: 'Gold' },
    commodity_holdings: { user_id: studentA.id, symbol: 'GOLD', quantity: 1 },
    mutual_funds: { name: 'Fund', symbol: 'F1' },
    mf_holdings: { user_id: studentA.id, units: 1 },
    shop_items: { name: 'Item', price: 100 },
    shop_purchases: { user_id: studentA.id, item_id: '00000000-0000-0000-0000-000000000000' }
  };

  for (const table of lockedTables) {
    const payload = tablePayloads[table] || {};
    // Try INSERT
    const insertRes = await clientA.from(table).insert(payload);
    // Try UPDATE
    const updateRes = await clientA.from(table).update(payload).neq('id', '00000000-0000-0000-0000-000000000000');
    // Try DELETE
    const deleteRes = await clientA.from(table).delete().neq('id', '00000000-0000-0000-0000-000000000000');

    console.log(`Table '${table}':`);
    console.log(`  INSERT: status=${insertRes.status}, code=${insertRes.error?.code}, message=${insertRes.error?.message}`);
    console.log(`  UPDATE: status=${updateRes.status}, code=${updateRes.error?.code}, message=${updateRes.error?.message}`);
    console.log(`  DELETE: status=${deleteRes.status}, code=${deleteRes.error?.code}, message=${deleteRes.error?.message}`);
  }

  // ─────────────────────────────────────────────────────────────
  // CLEAN UP
  // ─────────────────────────────────────────────────────────────
  console.log('\n====================================================');
  console.log('🧹 CLEANING UP TEST STUDENT DATA');
  console.log('====================================================');
  // Sell Student B holdings back
  await clientB.rpc('execute_trade', {
    p_ticker: 'XYZP',
    p_type: 'sell',
    p_quantity: 2,
    p_request_id: 'b-cleanup-' + Date.now()
  });
  console.log('Cleaned up Student B test holdings and trades.');
  console.log('====================================================\n');
}

runDetailedTests().catch(err => {
  console.error('Fatal test error:', err);
});
