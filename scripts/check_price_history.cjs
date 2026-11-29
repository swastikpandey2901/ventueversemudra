const SUPABASE_URL = 'https://iwxznhslzdyykpguefjm.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_A_--z4fB5Ma3PSh4zPX-5Q_dYbr9llZ';

async function checkStockHistorySize() {
  const res = await fetch(SUPABASE_URL + '/rest/v1/stocks?select=ticker,price_history', {
    headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + SUPABASE_ANON_KEY }
  });
  const stocks = await res.json();
  console.log('Total stocks fetched:', stocks.length);
  let totalBytes = 0;
  stocks.forEach(s => {
    const jsonStr = JSON.stringify(s.price_history || []);
    const bytes = Buffer.byteLength(jsonStr, 'utf8');
    totalBytes += bytes;
    const len = Array.isArray(s.price_history) ? s.price_history.length : 0;
    console.log(`Ticker: ${s.ticker} | Entries: ${len} | Size: ${bytes} bytes (${(bytes / 1024).toFixed(2)} KB)`);
  });
  console.log(`\nAverage size per row: ${(totalBytes / stocks.length / 1024).toFixed(2)} KB`);
  console.log(`Total payload across all 30 stocks: ${(totalBytes / 1024).toFixed(2)} KB`);
}

checkStockHistorySize().catch(console.error);
