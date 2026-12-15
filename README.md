# Heeiz Profit & Pricing Studio (External App)

**حاسبة تسعير المنتجات وصافي ربح الـ COD** — تطبيق خارجي عملي مربوط بمتجر تطبيقات **حيّز (Heeiz App Store)** عبر **OAuth 2.0** و**Heeiz Open API** و**Webhooks**.

## الفكرة والقيمة العملية للتاجر
يساعد التطبيق التاجر على تسعير منتجاته بدقة وتجنّب الخسارة الناتجة عن تكاليف الإعلانات والمرتجعات في نظام الدفع عند الاستلام (COD):
- سحب قائمة المنتجات والطلبات من متجر حيّز عبر `GET /api/marketplace/products` و`GET /api/marketplace/orders`.
- حساب **صافي الربح الفعلي لكل طلب مسلّم** بعد احتساب تكلفة المنتج، التوصيل، الإعلان (`CPA`)، ونسبة المرتجع (`RTO %`).
- حساب **نقطة التعادل للإعلانات (Break-even CPA)** حتى لا يتجاوز التاجر حد الإنفاق المربح.
- اقتراح **أفضل سعر بيع** لتحقيق هامش الربح المستهدف، مع تصدير النتائج بصيغة `CSV`.

## التشغيل المحلي
```bash
npm install
cp .env.example .env
npm start
```

## بيانات التسجيل في بوابة مطوري حيّز
- **Redirect URI:** `https://your-domain.com/oauth/callback`
- **Webhook URL:** `https://your-domain.com/webhooks/heeiz`
- **Scopes:** `orders:read`, `products:read`
