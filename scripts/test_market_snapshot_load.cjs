const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = 'https://iwxznhslzdyykpguefjm.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_A_--z4fB5Ma3PSh4zPX-5Q_dYbr9llZ';

async function runSnapshotLoadTest() {
  console.log('================================================================');
  console.log('⚡ SIMULATING 90 WEBSOCKET CLIENTS SUBSCRIBED TO market_snapshot');
  console.log('================================================================\n');

  const CLIENT_COUNT = 90;
  const clients = [];
  const messageCounts = new Array(CLIENT_COUNT).fill(0);
  let totalMessagesReceived = 0;
  let startTime = null;

  console.log(`Connecting ${CLIENT_COUNT} concurrent WebSocket clients to Supabase Realtime...`);

  const connectPromises = [];

  for (let i = 0; i < CLIENT_COUNT; i++) {
    const clientIndex = i;
    const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false },
      realtime: { params: { eventsPerSecond: 10 } }
    });
    clients.push(client);

    const promise = new Promise((resolve) => {
      const channel = client
        .channel(`snapshot-load-${clientIndex}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'market_snapshot', filter: 'id=eq.1' },
          (payload) => {
            if (!startTime) startTime = Date.now();
            messageCounts[clientIndex]++;
            totalMessagesReceived++;
          }
        )
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            resolve();
          }
        });
    });

    connectPromises.push(promise);
  }

  // Wait for all 90 clients to connect
  await Promise.all(connectPromises);
  console.log(`✅ All ${CLIENT_COUNT} clients connected and SUBSCRIBED to market_snapshot.\n`);

  console.log('Triggering execute_market_cycle() once...');
  const triggerClient = clients[0];
  const cycleStart = Date.now();
  const { data: cycleData, error: cycleErr } = await triggerClient.rpc('execute_market_cycle');
  console.log('execute_market_cycle response:', cycleData || cycleErr);

  // Wait 4 seconds to collect all broadcast events
  console.log('Observing message deliveries across all 90 clients for 4 seconds...');
  await new Promise((res) => setTimeout(res, 4000));
  const durationSec = ((Date.now() - (startTime || cycleStart)) / 1000).toFixed(2);

  const messagesPerSec = (totalMessagesReceived / (durationSec || 1)).toFixed(1);
  const minMsgs = Math.min(...messageCounts);
  const maxMsgs = Math.max(...messageCounts);
  const avgMsgs = (totalMessagesReceived / CLIENT_COUNT).toFixed(2);

  console.log('\n====================================================');
  console.log('📊 REALTIME MESSAGE DELIVERY REPORT');
  console.log('====================================================');
  console.log(`Connected Clients:               ${CLIENT_COUNT}`);
  console.log(`Total Table Update Events:       1 (Single-row market_snapshot update)`);
  console.log(`Total Messages Received by Swarm: ${totalMessagesReceived}`);
  console.log(`Messages Per Client:             ${avgMsgs} (Min: ${minMsgs}, Max: ${maxMsgs})`);
  console.log(`Broadcast Observation Time:      ${durationSec}s`);
  console.log(`Realtime Rate:                   ${messagesPerSec} messages/second`);
  console.log(`Free Plan Limit:                 100 messages/second`);
  console.log(`Headroom Remaining:              ${(100 - messagesPerSec).toFixed(1)} messages/second`);
  console.log('====================================================');

  // Disconnect all sockets
  console.log('Disconnecting all 90 test sockets...');
  for (const client of clients) {
    client.removeAllChannels();
  }
  console.log('All test connections closed cleanly.');
}

runSnapshotLoadTest().catch((err) => {
  console.error('Load test error:', err);
});
