const crypto = require('crypto');
const http = require('http');
const https = require('https');
const express = require('express');

const app = express();
const PORT = process.env.PORT || 3910;
const BASE_PATH = (process.env.BASE_PATH || '').replace(/\/$/, '');

const HEEIZ_BASE_URL = (process.env.HEEIZ_BASE_URL || 'https://app.heeiz.net').replace(/\/$/, '');
const CLIENT_ID = process.env.HEEIZ_CLIENT_ID || '';
const CLIENT_SECRET = process.env.HEEIZ_CLIENT_SECRET || '';
const REDIRECT_URI = process.env.HEEIZ_REDIRECT_URI || `http://localhost:${PORT}${BASE_PATH}/oauth/callback`;
const WEBHOOK_SECRET = process.env.HEEIZ_WEBHOOK_SECRET || '';

const stateStore = {
  accessToken: null,
  storeInfo: null,
  orders: [],
  products: [],
  webhookEvents: [],
};

function requestJson(urlString, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      parsed,
      {
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let data = null;
          try { data = raw ? JSON.parse(raw) : {}; } catch (_) { data = { raw }; }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data });
        });
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));

const router = express.Router();

router.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'heeiz-profit-pricing-studio', connected: Boolean(stateStore.accessToken) });
});

router.get('/connect', (req, res) => {
  if (!CLIENT_ID) {
    return res.status(400).send('HEEIZ_CLIENT_ID is not configured.');
  }
  if (req.query.embedded === '1') {
    res.setHeader('Set-Cookie', 'hz_embedded=1; Path=/; SameSite=Lax');
  }
  const state = crypto.randomBytes(16).toString('hex');
  const authorizeUrl = new URL(`${HEEIZ_BASE_URL}/ar/vendor/apps/oauth/authorize`);
  authorizeUrl.searchParams.set('client_id', CLIENT_ID);
  authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authorizeUrl.searchParams.set('scope', 'orders:read products:read');
  authorizeUrl.searchParams.set('state', state);

  return res.redirect(authorizeUrl.toString());
});

async function exchangeOAuthCode(code) {
  const tokenRes = await requestJson(`${HEEIZ_BASE_URL}/api/v1/marketplace/oauth/token`, {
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
  return tokenRes;
}

router.get('/oauth/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) {
    return res.status(400).send('Missing OAuth authorization code.');
  }

  try {
    const tokenRes = await exchangeOAuthCode(code);
    if (!tokenRes.ok || !tokenRes.data.access_token) {
      return res.status(400).send(`<pre>Token exchange failed:\n${JSON.stringify(tokenRes.data, null, 2)}</pre>`);
    }

    stateStore.accessToken = tokenRes.data.access_token;
    await refreshStoreData();

    const cookies = req.headers.cookie || '';
    const wasEmbedded = cookies.includes('hz_embedded=1');
    return res.redirect(`${BASE_PATH || '/'}${wasEmbedded ? '?embedded=1' : ''}`);
  } catch (err) {
    return res.status(500).send(`OAuth error: ${err.message}`);
  }
});

router.post('/webhooks/heeiz', (req, res) => {
  const sig = req.get('X-Heeiz-Signature') || '';
  if (WEBHOOK_SECRET && req.rawBody) {
    const expected = crypto.createHmac('sha256', WEBHOOK_SECRET).update(req.rawBody).digest('hex');
    if (sig !== expected && sig !== `sha256=${expected}`) {
      return res.status(401).json({ error: 'Invalid signature' });
    }
  }

  stateStore.webhookEvents.unshift({
    receivedAt: new Date().toISOString(),
    event: (req.body && req.body.event) || req.get('X-Heeiz-Event') || 'order.updated',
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
    requestJson(`${HEEIZ_BASE_URL}/api/v1/marketplace/me`, { headers }),
    requestJson(`${HEEIZ_BASE_URL}/api/v1/marketplace/orders?per_page=25`, { headers }),
    requestJson(`${HEEIZ_BASE_URL}/api/v1/marketplace/products?per_page=25`, { headers }),
  ]);

  if (meRes.ok) stateStore.storeInfo = meRes.data;
  if (ordersRes.ok) {
    stateStore.orders = ordersRes.data.data || ordersRes.data.orders || [];
  }
  if (productsRes.ok) {
    stateStore.products = productsRes.data.data || productsRes.data.products || [];
  }
}

function extractLabel(val, fallback) {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (val && typeof val === 'object') {
    const picked = val.ar || val.en || Object.values(val)[0];
    if (typeof picked === 'string' && picked.trim()) return picked.trim();
  }
  return fallback;
}

function buildStatePayload() {
  const normalizedProducts = (stateStore.products || []).map((p, idx) => ({
    id: p.id !== undefined ? p.id : idx + 1,
    name: extractLabel(p.title !== undefined ? p.title : p.name, `منتج #${idx + 1}`),
    price: Number(p.price || p.sale_price || 0),
    cost: Number(p.cost || p.purchase_price || 0),
    stock: Number(p.qty_available_in_inventory ?? p.stock ?? p.quantity ?? 0),
  }));

  const orders = stateStore.orders || [];
  const totalOrderValue = orders.reduce((acc, o) => acc + Number(o.total_cost || 0), 0);
  const avgOrderValue = orders.length ? Math.round(totalOrderValue / orders.length) : 0;

  return {
    connected: Boolean(stateStore.accessToken),
    store: stateStore.storeInfo,
    products: normalizedProducts,
    ordersCount: orders.length,
    avgOrderValue,
    webhookEventsCount: stateStore.webhookEvents.length,
  };
}

router.get('/api/state', async (_req, res) => {
  if (stateStore.accessToken) {
    try { await refreshStoreData(); } catch (_) {}
  }
  res.json(buildStatePayload());
});

router.get('/', async (req, res) => {
  if (req.query.launch_code && CLIENT_ID && CLIENT_SECRET) {
    try {
      const tokenRes = await exchangeOAuthCode(String(req.query.launch_code));
      if (tokenRes.ok && tokenRes.data.access_token) {
        stateStore.accessToken = tokenRes.data.access_token;
      }
    } catch (_) {}
  }

  if (stateStore.accessToken) {
    try { await refreshStoreData(); } catch (_) {}
  }

  const isEmbedded = req.query.embedded === '1';
  const initialState = buildStatePayload();
  const storeName = initialState.store?.vendor_company?.name || '';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>حاسبة التسعير وصافي الربح — Heeiz Profit Studio</title>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root { --hz:#0D7377; --hz-dark:#064B50; --bg:#F7FAFA; --text:#172B2C; --muted:#718184; --border:#E5ECEC; --ok:#16865B; --warn:#D97706; --err:#D94848; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:'Cairo',sans-serif; background:${isEmbedded ? 'transparent' : 'var(--bg)'}; color:var(--text); padding:${isEmbedded ? '4px 0 12px' : '24px 16px'}; }
    .wrap { max-width:${isEmbedded ? '100%' : '1120px'}; margin:0 auto; }
    .hero { background:linear-gradient(135deg,#064B50,#0D7377,#01698F); color:#fff; border-radius:16px; padding:22px 26px; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:16px; margin-bottom:18px; }
    .btn { display:inline-flex; align-items:center; gap:6px; height:38px; padding:0 16px; border-radius:10px; font-family:inherit; font-size:13px; font-weight:700; text-decoration:none; border:0; cursor:pointer; }
    .btn-light { background:#fff; color:var(--hz-dark); }
    .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(200px,1fr)); gap:12px; margin-bottom:18px; }
    .kpi { background:#fff; border:1px solid var(--border); border-radius:14px; padding:14px 16px; }
    .kpi-lbl { font-size:12px; color:var(--muted); font-weight:700; }
    .kpi-val { font-size:22px; font-weight:800; margin-top:4px; }
    .panel { background:#fff; border:1px solid var(--border); border-radius:14px; padding:18px; margin-bottom:18px; overflow-x:auto; }
    .controls { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:12px; margin-bottom:16px; }
    label { display:block; font-size:12px; font-weight:700; color:var(--muted); margin-bottom:5px; }
    input[type=number] { width:100%; height:38px; border:1.5px solid var(--border); border-radius:9px; padding:0 10px; font-family:inherit; font-weight:700; background:var(--bg); }
    input[type=number]:focus { outline:none; border-color:var(--hz); background:#fff; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { padding:10px 12px; border-bottom:1px solid var(--border); text-align:start; white-space:nowrap; }
    th { font-size:12px; color:var(--muted); background:var(--bg); }
    .pill { display:inline-block; padding:3px 10px; border-radius:999px; font-size:11px; font-weight:800; }
    .pill-ok { background:#edf7f2; color:var(--ok); }
    .pill-warn { background:#fef3c7; color:var(--warn); }
    .pill-err { background:#fdf2f2; color:var(--err); }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <div>
        <div style="font-size:12px;opacity:.85;">Heeiz Profit &amp; Pricing Studio • تطبيق خارجي مستضاف من GitHub</div>
        <h1 style="margin:4px 0 2px;font-size:22px;">حاسبة تسعير المنتجات وصافي ربح الـ COD</h1>
        <div style="font-size:13px;opacity:.85;">احسب صافي الربح الحقيقي ونقطة تعادل الإعلانات لكل منتج بعد خصم التوصيل والمرتجعات.</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" id="exportCsvBtn" class="btn btn-light">تصدير CSV</button>
        <a href="${BASE_PATH}/connect${isEmbedded ? '?embedded=1' : ''}" class="btn btn-light">${stateStore.accessToken ? ('متصل: ' + (storeName || 'متجر حيّز') + ' ✓') : 'ربط متجر حيّز (OAuth)'}</a>
      </div>
    </div>

    <div class="panel">
      <div class="controls">
        <div>
          <label>تكلفة التوصيل + التغليف (د.ع)</label>
          <input type="number" id="deliveryCost" value="5000" min="0" step="250">
        </div>
        <div>
          <label>تكلفة الإعلان للطلب CPA (د.ع)</label>
          <input type="number" id="adCost" value="3500" min="0" step="250">
        </div>
        <div>
          <label>نسبة المرتجع المتوقعة RTO %</label>
          <input type="number" id="rtoPct" value="15" min="0" max="80" step="1">
        </div>
        <div>
          <label>هامش الربح المستهدف %</label>
          <input type="number" id="targetMargin" value="25" min="5" max="80" step="1">
        </div>
      </div>

      <div class="kpis">
        <div class="kpi"><div class="kpi-lbl">حالة الربط</div><div class="kpi-val" style="font-size:16px;color:${stateStore.accessToken ? 'var(--ok)' : 'var(--hz)'};">${stateStore.accessToken ? ('متصل: ' + (storeName || 'متجر حيّز')) : 'وضع المعاينة التفاعلية'}</div></div>
        <div class="kpi"><div class="kpi-lbl">المنتجات المحلّلة</div><div class="kpi-val" id="kpiCount">0</div></div>
        <div class="kpi"><div class="kpi-lbl">الطلبات المسحوبة (متوسط السلة)</div><div class="kpi-val" style="font-size:16px;">${initialState.ordersCount} طلب (${initialState.avgOrderValue.toLocaleString()} د.ع)</div></div>
        <div class="kpi"><div class="kpi-lbl">متوسط صافي الربح/طلب</div><div class="kpi-val" id="kpiAvgProfit">0 د.ع</div></div>
        <div class="kpi"><div class="kpi-lbl">تنبيهات التسعير</div><div class="kpi-val" id="kpiAlerts" style="color:var(--err);">0</div></div>
      </div>

      <table>
        <thead>
          <tr>
            <th>المنتج</th>
            <th>سعر البيع (د.ع)</th>
            <th>تكلفة المنتج (د.ع)</th>
            <th>صافي الربح الفعلي</th>
            <th>نقطة تعادل الإعلان (CPA)</th>
            <th>السعر المقترح</th>
            <th>التقييم</th>
          </tr>
        </thead>
        <tbody id="calcBody"></tbody>
      </table>
    </div>
  </div>

  <script>
    const BASE_PATH = ${JSON.stringify(BASE_PATH)};
    const INITIAL_STATE = ${JSON.stringify(initialState)};
    const sampleProducts = [
      { id: 1, name: 'عطر رجالي فاخر 100مل', price: 35000, cost: 14000 },
      { id: 2, name: 'ساعة ذكية رياضية Pro', price: 45000, cost: 24000 },
      { id: 3, name: 'سماعة لاسلكية عازلة للضوضاء', price: 28000, cost: 16500 },
      { id: 4, name: 'حقيبة ظهر جلدية للعمل', price: 39000, cost: 17000 }
    ];

    let products = (INITIAL_STATE.products && INITIAL_STATE.products.length) ? INITIAL_STATE.products : sampleProducts;

    async function loadState() {
      render();
      try {
        const res = await fetch(BASE_PATH + '/api/state');
        const data = await res.json();
        if (data.products && data.products.length) {
          products = data.products;
          render();
        }
      } catch (_) {}
    }

    function calcRow(p) {
      const delivery = Number(document.getElementById('deliveryCost').value || 0);
      const ad = Number(document.getElementById('adCost').value || 0);
      const rto = Math.min(0.8, Math.max(0, Number(document.getElementById('rtoPct').value || 0) / 100));
      const target = Math.min(0.8, Math.max(0.05, Number(document.getElementById('targetMargin').value || 25) / 100));
      const deliverRate = 1 - rto;

      const effectiveAdAndDelivery = deliverRate > 0 ? (ad + delivery) / deliverRate : (ad + delivery);
      const netProfit = Math.round(p.price - p.cost - effectiveAdAndDelivery);
      const breakEvenCpa = Math.max(0, Math.round((p.price - p.cost) * deliverRate - delivery));
      const suggestedPrice = Math.ceil(((p.cost + effectiveAdAndDelivery) / (1 - target)) / 500) * 500;

      let status = { cls: 'pill-ok', label: 'مربح' };
      if (netProfit <= 0) status = { cls: 'pill-err', label: 'خاسر' };
      else if (netProfit < p.price * 0.12) status = { cls: 'pill-warn', label: 'هامش منخفض' };

      return { netProfit, breakEvenCpa, suggestedPrice, status };
    }

    function render() {
      const tbody = document.getElementById('calcBody');
      let sumProfit = 0;
      let alerts = 0;
      tbody.innerHTML = products.map((p, idx) => {
        const r = calcRow(p);
        sumProfit += r.netProfit;
        if (r.netProfit <= 0) alerts++;
        return '<tr>' +
          '<td><strong>' + p.name + '</strong></td>' +
          '<td><input type="number" value="' + p.price + '" min="0" step="500" style="width:110px" oninput="updateField(' + idx + ', \'price\', this.value)"></td>' +
          '<td><input type="number" value="' + p.cost + '" min="0" step="500" style="width:110px" oninput="updateField(' + idx + ', \'cost\', this.value)"></td>' +
          '<td style="font-weight:800;color:' + (r.netProfit > 0 ? 'var(--ok)' : 'var(--err)') + '">' + r.netProfit.toLocaleString() + ' د.ع</td>' +
          '<td>' + r.breakEvenCpa.toLocaleString() + ' د.ع</td>' +
          '<td style="font-weight:800;color:var(--hz)">' + r.suggestedPrice.toLocaleString() + ' د.ع</td>' +
          '<td><span class="pill ' + r.status.cls + '">' + r.status.label + '</span></td>' +
          '</tr>';
      }).join('');

      document.getElementById('kpiCount').textContent = products.length;
      document.getElementById('kpiAvgProfit').textContent = (products.length ? Math.round(sumProfit / products.length) : 0).toLocaleString() + ' د.ع';
      document.getElementById('kpiAlerts').textContent = alerts;

      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'hz-app-resize', height: document.documentElement.scrollHeight + 16 }, '*');
      }
    }

    window.updateField = function(idx, key, val) {
      products[idx][key] = Number(val || 0);
      render();
    };

    ['deliveryCost', 'adCost', 'rtoPct', 'targetMargin'].forEach(id => {
      document.getElementById(id).addEventListener('input', render);
    });

    document.getElementById('exportCsvBtn').addEventListener('click', () => {
      const rows = [['Product', 'Price', 'Cost', 'NetProfit', 'BreakEvenCPA', 'SuggestedPrice']];
      products.forEach(p => {
        const r = calcRow(p);
        rows.push([p.name, p.price, p.cost, r.netProfit, r.breakEvenCpa, r.suggestedPrice]);
      });
      const csv = '\\uFEFF' + rows.map(r => r.map(v => '\"' + String(v).replace(/\"/g, '\"\"') + '\"').join(',')).join('\\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
      a.download = 'heeiz-profit-pricing.csv';
      a.click();
    });

    loadState();
  </script>
</body>
</html>`);
});

app.use(BASE_PATH || '/', router);

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Heeiz Profit & Pricing Studio listening on http://127.0.0.1:${PORT}${BASE_PATH}`);
});
