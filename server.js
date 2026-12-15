const crypto = require('crypto');
const express = require('express');

const app = express();
const PORT = process.env.PORT || 3000;

const HEEIZ_BASE_URL = (process.env.HEEIZ_BASE_URL || 'https://app.heeiz.net').replace(/\/$/, '');
const CLIENT_ID = process.env.HEEIZ_CLIENT_ID || '';
const CLIENT_SECRET = process.env.HEEIZ_CLIENT_SECRET || '';
const REDIRECT_URI = process.env.HEEIZ_REDIRECT_URI || `http://localhost:${PORT}/oauth/callback`;
const WEBHOOK_SECRET = process.env.HEEIZ_WEBHOOK_SECRET || '';

// In-memory demo store (use a database like PostgreSQL/Redis in production)
const stateStore = {
  accessToken: null,
  storeInfo: null,
  orders: [],
  products: [],
  webhookEvents: [],
};

app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'heeiz-external-sample-app', connected: Boolean(stateStore.accessToken) });
});

app.get('/connect', (_req, res) => {
  if (!CLIENT_ID) {
    return res.status(400).send('HEEIZ_CLIENT_ID is not configured.');
  }
  const state = crypto.randomBytes(16).toString('hex');
  const authorizeUrl = new URL(`${HEEIZ_BASE_URL}/ar/vendor/apps/oauth/authorize`);
  authorizeUrl.searchParams.set('client_id', CLIENT_ID);
  authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authorizeUrl.searchParams.set('scope', 'orders:read products:read');
  authorizeUrl.searchParams.set('state', state);

  return res.redirect(authorizeUrl.toString());
});

app.get('/oauth/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) {
    return res.status(400).send('Missing OAuth authorization code.');
  }

  try {
    const tokenRes = await fetch(`${HEEIZ_BASE_URL}/api/marketplace/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        code,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      return res.status(400).send(`<pre>Token exchange failed:\n${JSON.stringify(tokenData, null, 2)}</pre>`);
    }

    stateStore.accessToken = tokenData.access_token;
    await refreshStoreData();
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send(`OAuth error: ${err.message}`);
  }
});

app.post('/webhooks/heeiz', (req, res) => {
  const sig = req.get('X-Heeiz-Signature') || '';
  if (WEBHOOK_SECRET && req.rawBody) {
    const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(req.rawBody).digest('hex');
    if (sig !== expected && sig !== `sha256=${expected}`) {
      return res.status(401).json({ error: 'Invalid signature' });
    }
  }

  stateStore.webhookEvents.unshift({
    receivedAt: new Date().toISOString(),
    event: req.body?.event || req.get('X-Heeiz-Event') || 'unknown',
    payload: req.body,
  });
  stateStore.webhookEvents = stateStore.webhookEvents.slice(0, 20);

  return res.json({ received: true });
});

async function refreshStoreData() {
  if (!stateStore.accessToken) return;
  const headers = {
    Authorization: `Bearer ${stateStore.accessToken}`,
    Accept: 'application/json',
  };

  const [meRes, ordersRes, productsRes] = await Promise.all([
    fetch(`${HEEIZ_BASE_URL}/api/marketplace/me`, { headers }),
    fetch(`${HEEIZ_BASE_URL}/api/marketplace/orders?per_page=10`, { headers }),
    fetch(`${HEEIZ_BASE_URL}/api/marketplace/products?per_page=10`, { headers }),
  ]);

  if (meRes.ok) stateStore.storeInfo = await meRes.json();
  if (ordersRes.ok) {
    const o = await ordersRes.json();
    stateStore.orders = o.data || o.orders || [];
  }
  if (productsRes.ok) {
    const p = await productsRes.json();
    stateStore.products = p.data || p.products || [];
  }
}

app.get('/', async (_req, res) => {
  if (stateStore.accessToken) {
    try { await refreshStoreData(); } catch (_) {}
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>تطبيق خارجي تجريبي — Heeiz External App</title>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@500;700;800&display=swap" rel="stylesheet">
  <style>
    body { margin:0; font-family:'Cairo', sans-serif; background:#F7FAFA; color:#172B2C; padding:32px 20px; }
    .wrap { max-width:960px; margin:0 auto; }
    .hero { background:linear-gradient(135deg,#064B50,#0D7377,#01698F); color:#fff; border-radius:16px; padding:24px 28px; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:16px; margin-bottom:20px; }
    .btn { display:inline-flex; align-items:center; gap:8px; padding:10px 18px; border-radius:10px; font-weight:700; text-decoration:none; border:0; cursor:pointer; }
    .btn-light { background:#fff; color:#064B50; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(280px,1fr)); gap:16px; }
    .card { background:#fff; border:1px solid #E5ECEC; border-radius:14px; padding:18px; }
    pre { background:#F7FAFA; border:1px solid #E5ECEC; border-radius:10px; padding:12px; font-size:12px; overflow:auto; direction:ltr; text-align:left; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <div>
        <div style="font-size:12px;opacity:.85;">تطبيق خارجي مربوط عبر Heeiz OAuth & Open API</div>
        <h1 style="margin:4px 0 0;font-size:22px;">Heeiz External Companion App</h1>
      </div>
      <a href="/connect" class="btn btn-light">${stateStore.accessToken ? 'إعادة ربط المتجر عبر OAuth' : 'ربط المتجر بحيّز الآن'}</a>
    </div>
    <div class="grid">
      <div class="card">
        <h3>حالة الربط</h3>
        <p>${stateStore.accessToken ? 'متصل بنجاح بمتجر حيّز' : 'غير متصل بعد — اضغط "ربط المتجر بحيّز الآن" بعد ضبط Client ID.'}</p>
        <pre>${JSON.stringify(stateStore.storeInfo || { connected: false }, null, 2)}</pre>
      </div>
      <div class="card">
        <h3>آخر الطلبات (${stateStore.orders.length})</h3>
        <pre>${JSON.stringify(stateStore.orders.slice(0, 5), null, 2)}</pre>
      </div>
      <div class="card">
        <h3>آخر الأحداث (Webhooks: ${stateStore.webhookEvents.length})</h3>
        <pre>${JSON.stringify(stateStore.webhookEvents.slice(0, 5), null, 2)}</pre>
      </div>
    </div>
  </div>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`Heeiz external sample app listening on http://localhost:${PORT}`);
});
