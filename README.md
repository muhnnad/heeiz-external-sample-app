# Heeiz External Sample App

تطبيق خارجي تجريبي يوضح كيفية بناء تطبيق متكامل لمتجر تطبيقات **حيّز (Heeiz App Store)** ورفعه على مصدر خارجي (GitHub) وربطه عبر **OAuth 2.0** و**Heeiz Open API** و**Webhooks**.

## المسارات المتوفرة في التطبيق
- `GET /` — واجهة التطبيق الخارجية للتاجر.
- `GET /connect` — بدء تفويض OAuth عبر `https://app.heeiz.net/ar/vendor/apps/oauth/authorize`.
- `GET /oauth/callback` — استقبال `code` واستبداله بـ `access_token` عبر `POST /api/marketplace/oauth/token`.
- `POST /webhooks/heeiz` — استقبال إشعارات الأحداث من حيّز مع التحقق من توقيع `X-Heeiz-Signature`.
- `GET /health` — فحص جاهزية الخادم.

## التشغيل المحلي
```bash
npm install
cp .env.example .env
npm start
```

## بيانات التسجيل في بوابة مطوري حيّز (`/vendor/developer/apps/create`)
- **Redirect URI:** `https://your-domain.com/oauth/callback`
- **Webhook URL:** `https://your-domain.com/webhooks/heeiz`
- **External URL:** `https://your-domain.com/`
- **Scopes:** `orders:read`, `products:read`
