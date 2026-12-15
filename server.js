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

function extractLabel(val, fallback) {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (val && typeof val === 'object') {
    const picked = val.ar || val.en || Object.values(val)[0];
    if (typeof picked === 'string' && picked.trim()) return picked.trim();
  }
  return fallback;
}

async function exchangeOAuthCode(code) {
  return requestJson(`${HEEIZ_BASE_URL}/api/v1/marketplace/oauth/token`, {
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
}

async function refreshStoreData() {
  if (!stateStore.accessToken) return;
  const headers = {
    Authorization: `Bearer ${stateStore.accessToken}`,
    Accept: 'application/json',
  };

  const [meRes, ordersRes, productsRes] = await Promise.all([
    requestJson(`${HEEIZ_BASE_URL}/api/v1/marketplace/me`, { headers }),
    requestJson(`${HEEIZ_BASE_URL}/api/v1/marketplace/orders?per_page=25`, { headers }),
    requestJson(`${HEEIZ_BASE_URL}/api/v1/marketplace/products?per_page=50`, { headers }),
  ]);

  if (meRes.ok) stateStore.storeInfo = meRes.data;
  if (ordersRes.ok) stateStore.orders = ordersRes.data.data || ordersRes.data.orders || [];
  if (productsRes.ok) stateStore.products = productsRes.data.data || productsRes.data.products || [];
}

function buildStatePayload() {
  const normalizedProducts = (stateStore.products || []).map((p, idx) => ({
    id: p.id !== undefined ? p.id : idx + 1,
    sku: p.sku || '',
    name: extractLabel(p.title !== undefined ? p.title : p.name, `منتج #${idx + 1}`),
    price: Number(p.price || p.sale_price || 0),
    cost: Number(p.cost || p.purchase_price || 0),
    stock: Number(p.qty_available_in_inventory !== undefined ? p.qty_available_in_inventory : (p.stock || p.quantity || 0)),
  }));

  const orders = (stateStore.orders || []).map((o, idx) => ({
    id: o.id !== undefined ? o.id : idx + 1,
    order_number: o.order_number || `#${o.id || idx + 1}`,
    user_name: o.user_name || 'عميل',
    total_cost: Number(o.total_cost || 0),
    created_at: o.created_at || '',
  }));

  const totalOrderValue = orders.reduce((acc, o) => acc + o.total_cost, 0);
  const avgOrderValue = orders.length ? Math.round(totalOrderValue / orders.length) : 0;

  return {
    connected: Boolean(stateStore.accessToken),
    store: stateStore.storeInfo,
    products: normalizedProducts,
    orders,
    ordersCount: orders.length,
    totalOrderValue,
    avgOrderValue,
    webhookEventsCount: stateStore.webhookEvents.length,
  };
}

app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));

app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});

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
  const storeName = (initialState.store && initialState.store.vendor_company && initialState.store.vendor_company.name) || '';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>حاسبة التسعير وصافي ربح COD — Heeiz Profit Studio</title>
  <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@500;600;700;800&display=swap" rel="stylesheet">
  <style>
    :root { --hz:#0D7377; --hz-dark:#064B50; --hz-blue:#01698F; --bg:#F7FAFA; --text:#172B2C; --muted:#718184; --border:#E5ECEC; --ok:#16865B; --warn:#D97706; --err:#D94848; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:'Cairo',sans-serif; background:${isEmbedded ? 'transparent' : 'var(--bg)'}; color:var(--text); padding:${isEmbedded ? '2px 0 12px' : '24px 16px'}; }
    .wrap { max-width:${isEmbedded ? '100%' : '1160px'}; margin:0 auto; }
    .hero { background:linear-gradient(135deg,#064B50,#0D7377 56%,#01698F); color:#fff; border-radius:15px; padding:18px 22px; display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:14px; margin-bottom:14px; }
    .btn { display:inline-flex; align-items:center; gap:6px; height:36px; padding:0 14px; border-radius:9px; font-family:inherit; font-size:12.5px; font-weight:700; text-decoration:none; border:0; cursor:pointer; transition:all .15s ease; white-space:nowrap; }
    .btn-light { background:#fff; color:var(--hz-dark); }
    .btn-light:hover { background:#eef7f7; }
    .btn-soft { background:#eef7f7; color:var(--hz); border:1px solid #cce6e6; height:30px; padding:0 10px; font-size:11.5px; }
    .btn-soft:hover { background:var(--hz); color:#fff; }
    .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); gap:10px; margin-bottom:14px; }
    .kpi { background:#fff; border:1px solid var(--border); border-radius:13px; padding:12px 14px; }
    .kpi-lbl { font-size:11.5px; color:var(--muted); font-weight:700; }
    .kpi-val { font-size:18px; font-weight:800; margin-top:3px; }
    .panel { background:#fff; border:1px solid var(--border); border-radius:14px; padding:16px; margin-bottom:14px; }
    .controls { display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); gap:10px; margin-bottom:14px; }
    label { display:block; font-size:11.5px; font-weight:700; color:var(--muted); margin-bottom:4px; }
    input[type=number], input[type=text] { width:100%; height:36px; border:1.5px solid var(--border); border-radius:9px; padding:0 10px; font-family:inherit; font-size:13px; font-weight:600; background:var(--bg); color:var(--text); }
    input:focus { outline:none; border-color:var(--hz); background:#fff; }
    .toolbar { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:10px; margin-bottom:12px; padding-bottom:12px; border-bottom:1px solid #F1F5F5; }
    .tabs { display:inline-flex; background:var(--bg); border:1px solid var(--border); border-radius:10px; padding:3px; gap:3px; }
    .tab-btn { height:30px; padding:0 12px; border-radius:7px; border:0; background:transparent; font-family:inherit; font-size:12px; font-weight:700; color:var(--muted); cursor:pointer; }
    .tab-btn.active { background:var(--hz); color:#fff; }
    .filter-pills { display:inline-flex; flex-wrap:wrap; gap:6px; }
    .fpill { padding:4px 10px; border-radius:999px; border:1px solid var(--border); background:var(--bg); color:var(--muted); font-family:inherit; font-size:11.5px; font-weight:700; cursor:pointer; }
    .fpill.active { background:#eef7f7; border-color:var(--hz); color:var(--hz); }
    .tbl-wrap { overflow-x:auto; }
    table { width:100%; border-collapse:collapse; font-size:12.5px; }
    th, td { padding:9px 10px; border-bottom:1px solid #F1F5F5; text-align:start; white-space:nowrap; }
    th { font-size:11.5px; color:var(--muted); background:var(--bg); font-weight:800; }
    tr:hover td { background:#F9FCFC; }
    .pill { display:inline-block; padding:2px 9px; border-radius:999px; font-size:11px; font-weight:800; }
    .pill-ok { background:#edf7f2; color:var(--ok); }
    .pill-warn { background:#fef3c7; color:var(--warn); }
    .pill-err { background:#fdf2f2; color:var(--err); }
    .pill-stock { background:#eef7f7; color:var(--hz); margin-inline-start:6px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <div>
        <div style="font-size:11.5px;opacity:.85;">Heeiz Profit &amp; Pricing Studio • متزامن مع كتالوج وطلبات حيّز</div>
        <h1 style="margin:3px 0 2px;font-size:19px;">حاسبة تسعير المنتجات وصافي ربح الـ COD</h1>
        <div style="font-size:12.5px;opacity:.85;">اضبط تكلفة المنتج وسعر البيع واحصل فوراً على صافي الربح ونقطة تعادل الإعلانات.</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button type="button" id="exportCsvBtn" class="btn btn-light">تصدير CSV</button>
        <a href="${BASE_PATH}/connect${isEmbedded ? '?embedded=1' : ''}" class="btn btn-light">${stateStore.accessToken ? ('متصل: ' + (storeName || 'متجر حيّز') + ' ✓') : 'ربط متجر حيّز (OAuth)'}</a>
      </div>
    </div>

    <div class="kpis">
      <div class="kpi"><div class="kpi-lbl">حالة المتجر</div><div class="kpi-val" style="font-size:14.5px;color:${stateStore.accessToken ? 'var(--ok)' : 'var(--hz)'};">${stateStore.accessToken ? ('متصل: ' + (storeName || 'متجر حيّز')) : 'وضع المعاينة'}</div></div>
      <div class="kpi"><div class="kpi-lbl">المنتجات المحلّلة</div><div class="kpi-val" id="kpiCount">0</div></div>
      <div class="kpi"><div class="kpi-lbl">الطلبات المسحوبة</div><div class="kpi-val" style="font-size:15px;">${initialState.ordersCount} طلب <small style="font-size:11px;color:var(--muted);">(متوسط ${initialState.avgOrderValue.toLocaleString()} د.ع)</small></div></div>
      <div class="kpi"><div class="kpi-lbl">متوسط صافي الربح/طلب</div><div class="kpi-val" id="kpiAvgProfit">0 د.ع</div></div>
      <div class="kpi"><div class="kpi-lbl">تحتاج مراجعة تسعير</div><div class="kpi-val" id="kpiAlerts" style="color:var(--err);">0</div></div>
    </div>

    <div class="panel">
      <div class="toolbar">
        <div class="tabs">
          <button type="button" class="tab-btn active" data-tab="pricing">حاسبة التسعير والأرباح</button>
          <button type="button" class="tab-btn" data-tab="orders">آخر الطلبات (${initialState.ordersCount})</button>
        </div>
        <div id="pricingFilters" style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
          <input type="text" id="prodSearch" placeholder="ابحث عن منتج..." style="width:190px;height:32px;font-size:12px;">
          <div class="filter-pills">
            <button type="button" class="fpill active" data-status="all">الكل</button>
            <button type="button" class="fpill" data-status="ok">مربح</button>
            <button type="button" class="fpill" data-status="warn">هامش منخفض</button>
            <button type="button" class="fpill" data-status="err">خاسر</button>
          </div>
        </div>
      </div>

      <div id="tabPricing">
        <div class="controls">
          <div><label>تكلفة التوصيل + التغليف (د.ع)</label><input type="number" id="deliveryCost" value="5000" min="0" step="250"></div>
          <div><label>تكلفة الإعلان للطلب CPA (د.ع)</label><input type="number" id="adCost" value="3500" min="0" step="250"></div>
          <div><label>نسبة المرتجع المتوقعة RTO %</label><input type="number" id="rtoPct" value="15" min="0" max="80" step="1"></div>
          <div><label>هامش الربح المستهدف %</label><input type="number" id="targetMargin" value="25" min="5" max="80" step="1"></div>
        </div>
        <div class="tbl-wrap">
          <table>
            <thead>
              <tr>
                <th>المنتج والمخزون</th>
                <th>سعر البيع (د.ع)</th>
                <th>تكلفة المنتج (د.ع)</th>
                <th>صافي الربح الفعلي</th>
                <th>نقطة تعادل الإعلان</th>
                <th>السعر المقترح</th>
                <th>التقييم</th>
              </tr>
            </thead>
            <tbody id="calcBody"></tbody>
          </table>
        </div>
      </div>

      <div id="tabOrders" style="display:none;">
        <div class="tbl-wrap">
          <table>
            <thead><tr><th>رقم الطلب</th><th>العميل</th><th>القيمة الإجمالية</th><th>التاريخ</th></tr></thead>
            <tbody id="ordersBody"></tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

  <script>
    const BASE_PATH = ${JSON.stringify(BASE_PATH)};
    const INITIAL_STATE = ${JSON.stringify(initialState)};
    const STORE_KEY = 'hz_profit_store_' + ((INITIAL_STATE.store && INITIAL_STATE.store.vendor_company && INITIAL_STATE.store.vendor_company.id) || 'demo');
    const sampleProducts = [
      { id: 1, name: 'عطر رجالي فاخر 100مل', price: 35000, cost: 14000, stock: 24 },
      { id: 2, name: 'ساعة ذكية رياضية Pro', price: 45000, cost: 24000, stock: 12 },
      { id: 3, name: 'سماعة لاسلكية عازلة للضوضاء', price: 28000, cost: 16500, stock: 40 }
    ];

    let products = (INITIAL_STATE.products && INITIAL_STATE.products.length) ? INITIAL_STATE.products : sampleProducts;
    let orders = INITIAL_STATE.orders || [];
    let statusFilter = 'all';
    let searchQuery = '';

    function loadSavedOverrides() {
      try {
        const raw = localStorage.getItem(STORE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw);
        if (saved.globals) {
          ['deliveryCost', 'adCost', 'rtoPct', 'targetMargin'].forEach(k => {
            if (saved.globals[k] !== undefined) document.getElementById(k).value = saved.globals[k];
          });
        }
        if (saved.items) {
          products.forEach(p => {
            const ov = saved.items[p.id];
            if (ov) {
              if (ov.price !== undefined) p.price = Number(ov.price);
              if (ov.cost !== undefined) p.cost = Number(ov.cost);
            }
          });
        }
      } catch (_) {}
    }

    function saveOverrides() {
      try {
        const items = {};
        products.forEach(p => { items[p.id] = { price: p.price, cost: p.cost }; });
        localStorage.setItem(STORE_KEY, JSON.stringify({
          globals: {
            deliveryCost: document.getElementById('deliveryCost').value,
            adCost: document.getElementById('adCost').value,
            rtoPct: document.getElementById('rtoPct').value,
            targetMargin: document.getElementById('targetMargin').value
          },
          items
        }));
      } catch (_) {}
    }

    function notifyResize() {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'hz-app-resize', height: document.documentElement.scrollHeight + 16 }, '*');
      }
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

      let status = { key: 'ok', cls: 'pill-ok', label: 'مربح' };
      if (netProfit <= 0) status = { key: 'err', cls: 'pill-err', label: 'خاسر' };
      else if (netProfit < p.price * 0.12) status = { key: 'warn', cls: 'pill-warn', label: 'هامش منخفض' };

      return { netProfit, breakEvenCpa, suggestedPrice, status };
    }

    function render() {
      const tbody = document.getElementById('calcBody');
      let sumProfit = 0;
      let alerts = 0;
      const rowsHtml = [];

      products.forEach((p, idx) => {
        const r = calcRow(p);
        sumProfit += r.netProfit;
        if (r.status.key !== 'ok') alerts++;
        if (statusFilter !== 'all' && r.status.key !== statusFilter) return;
        if (searchQuery && !String(p.name).toLowerCase().includes(searchQuery)) return;

        rowsHtml.push(
          '<tr>' +
          '<td><strong>' + escapeHtml(p.name) + '</strong>' + (p.stock > 0 ? '<span class="pill pill-stock">مخزون: ' + p.stock + '</span>' : '') + '</td>' +
          '<td><input type="number" class="hz-num-inp" data-idx="' + idx + '" data-key="price" value="' + p.price + '" min="0" step="500" style="width:105px"></td>' +
          '<td><input type="number" class="hz-num-inp" data-idx="' + idx + '" data-key="cost" value="' + p.cost + '" min="0" step="500" style="width:105px"></td>' +
          '<td style="font-weight:800;color:' + (r.netProfit > 0 ? 'var(--ok)' : 'var(--err)') + '">' + r.netProfit.toLocaleString() + ' د.ع</td>' +
          '<td>' + r.breakEvenCpa.toLocaleString() + ' د.ع</td>' +
          '<td><span style="font-weight:800;color:var(--hz);margin-inline-end:6px;">' + r.suggestedPrice.toLocaleString() + ' د.ع</span><button type="button" class="btn btn-soft hz-apply-btn" data-idx="' + idx + '" data-price="' + r.suggestedPrice + '">تطبيق</button></td>' +
          '<td><span class="pill ' + r.status.cls + '">' + r.status.label + '</span></td>' +
          '</tr>'
        );
      });

      tbody.innerHTML = rowsHtml.length ? rowsHtml.join('') : '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:24px;">لا توجد منتجات مطابقة للفلتر المحدد.</td></tr>';
      document.getElementById('kpiCount').textContent = products.length;
      document.getElementById('kpiAvgProfit').textContent = (products.length ? Math.round(sumProfit / products.length) : 0).toLocaleString() + ' د.ع';
      document.getElementById('kpiAlerts').textContent = alerts;

      const ordersBody = document.getElementById('ordersBody');
      ordersBody.innerHTML = orders.length ? orders.map(o =>
        '<tr><td dir="ltr"><strong>' + o.order_number + '</strong></td><td>' + o.user_name + '</td><td style="font-weight:800;color:var(--hz);">' + Number(o.total_cost).toLocaleString() + ' د.ع</td><td dir="ltr" style="color:var(--muted);font-size:11.5px;">' + String(o.created_at).slice(0, 16).replace('T', ' ') + '</td></tr>'
      ).join('') : '<tr><td colspan="4" style="text-align:center;color:var(--muted);padding:24px;">لا توجد طلبات مسحوبة بعد.</td></tr>';

      notifyResize();
    }

    function escapeHtml(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    document.getElementById('calcBody').addEventListener('input', function(e) {
      const el = e.target;
      if (!el.classList.contains('hz-num-inp')) return;
      const idx = Number(el.dataset.idx);
      const key = el.dataset.key;
      products[idx][key] = Number(el.value || 0);
      saveOverrides();
      render();
    });

    document.getElementById('calcBody').addEventListener('click', function(e) {
      const btn = e.target.closest('.hz-apply-btn');
      if (!btn) return;
      const idx = Number(btn.dataset.idx);
      products[idx].price = Number(btn.dataset.price || 0);
      saveOverrides();
      render();
    });

    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const isPricing = btn.dataset.tab === 'pricing';
        document.getElementById('tabPricing').style.display = isPricing ? 'block' : 'none';
        document.getElementById('pricingFilters').style.display = isPricing ? 'flex' : 'none';
        document.getElementById('tabOrders').style.display = isPricing ? 'none' : 'block';
        notifyResize();
      });
    });

    document.querySelectorAll('.fpill').forEach(pill => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('.fpill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        statusFilter = pill.dataset.status;
        render();
      });
    });

    document.getElementById('prodSearch').addEventListener('input', function() {
      searchQuery = this.value.trim().toLowerCase();
      render();
    });

    ['deliveryCost', 'adCost', 'rtoPct', 'targetMargin'].forEach(id => {
      document.getElementById(id).addEventListener('input', () => { saveOverrides(); render(); });
    });

    document.getElementById('exportCsvBtn').addEventListener('click', () => {
      const rows = [['Product', 'Stock', 'Price', 'Cost', 'NetProfit', 'BreakEvenCPA', 'SuggestedPrice', 'Status']];
      products.forEach(p => {
        const r = calcRow(p);
        rows.push([p.name, p.stock || 0, p.price, p.cost, r.netProfit, r.breakEvenCpa, r.suggestedPrice, r.status.label]);
      });
      const csv = '\\uFEFF' + rows.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
      a.download = 'heeiz-profit-pricing.csv';
      a.click();
    });

    loadSavedOverrides();
    render();
  </script>
</body>
</html>`);
});

app.use(BASE_PATH || '/', router);

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Heeiz Profit & Pricing Studio listening on http://127.0.0.1:${PORT}${BASE_PATH}`);
});
