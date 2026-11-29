const SUPABASE_URL = 'https://iwxznhslzdyykpguefjm.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_A_--z4fB5Ma3PSh4zPX-5Q_dYbr9llZ';

async function fetchAudit() {
  console.log('--- 1. INFORMATION_SCHEMA.ROLE_TABLE_GRANTS (ALL PUBLIC TABLES) ---');
  const resGrants = await fetch(SUPABASE_URL + '/rest/v1/rpc/audit_role_grants', {
    method: 'POST',
    headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  if (resGrants.ok) {
    const grants = await resGrants.json();
    console.log(JSON.stringify(grants, null, 2));
    console.log(`Total write grants for anon/authenticated across all public tables: ${grants.length}`);
  } else {
    console.log('audit_role_grants status:', resGrants.status, await resGrants.text());
  }

  console.log('\n--- 2. PG_PROC LIVE ADMIN FUNCTIONS & ARGUMENTS ---');
  const resProcs = await fetch(SUPABASE_URL + '/rest/v1/rpc/audit_admin_procs', {
    method: 'POST',
    headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  if (resProcs.ok) {
    const procs = await resProcs.json();
    console.log(JSON.stringify(procs, null, 2));
  } else {
    console.log('audit_admin_procs status:', resProcs.status, await resProcs.text());
  }

  console.log('\n--- 3. CLEANING TEST USERS ---');
  const resClean = await fetch(SUPABASE_URL + '/rest/v1/rpc/admin_cleanup_test_users', {
    method: 'POST',
    headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  if (resClean.ok) {
    console.log('Cleanup result:', await resClean.json());
  } else {
    console.log('admin_cleanup_test_users status:', resClean.status, await resClean.text());
  }

  console.log('\n--- 4. CLEAN LEADERBOARD AFTER DELETION ---');
  const resLb = await fetch(SUPABASE_URL + '/rest/v1/rpc/get_public_leaderboard', {
    method: 'POST',
    headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  if (resLb.ok) {
    const lb = await resLb.json();
    console.log(`Remaining leaderboard count: ${lb.length}`);
    console.table(lb);
  }
}

fetchAudit().catch(console.error);
