# نظام بطاقات الولاء عبر المحفظة — مطعم عافيتوز AFIYETUZ

نظام ولاء يعمل **مباشرة بين جوال الكاشير وجوال العميل فقط** (بدون كمبيوتر وبدون راوتر داخلي وبدون تطبيق للعميل)، مع دعم مباشر لـ **Apple Wallet** (الآيفون) و **Google Wallet** (الأندرويد) وتحديث الأختام تلقائياً.

---

## كيف يعمل النظام في المطعم؟

1. **على جوال الكاشير:** يفتح الكاشير رابط النظام (ويثبّته على شاشة جواله كأيقونة «كاشير عافيتوز») ويدخل برمز PIN السري (الافتراضي: `1234`).
2. **العميل الجديد (أول زيارة):**
   * يضغط الكاشير زر **«إصدار كود ختم جديد (+1)»** فيظهر QR مؤقت لمرة واحدة على شاشة جوال الكاشير.
   * يصوّر العميل الكود بكاميرا جواله (باستخدام الإنترنت على جواله) ← يُحتسب له الختم الأول وتفتح فوراً شاشة إذن **«إضافة إلى Apple Wallet»** (للآيفون) أو **«إضافة إلى Google Wallet»** (للأندرويد)!
   * يظهر العميل تلقائياً على شاشة جوال الكاشير لإضافة اسمه ورقم جواله (اختيارياً).
3. **الزيارات القادمة (2، 3، 4، 5):**
   * **الطريقة الأسرع:** يفتح العميل بطاقة عافيتوز من محفظة جواله ← يفتح الكاشير تبويب **«مسح بطاقة»** بكاميرا جواله ويمسح البطاقة ← يزيد الختم فوراً وتتحدث بطاقة العميل داخل **Apple Wallet / Google Wallet** تلقائياً مع إشعار!
   * **أو** يمسح العميل كود الكاشير المؤقت مجدداً فتتحدث محفظته تلقائياً.
4. **الوجبة السادسة مجاناً:** عند وصوله لـ `5 / 5`، تتحول البطاقة للون الذهبي، ويضغط الكاشير **«صرف الوجبة المجانية»** فتتصفّر الدورة تلقائياً في محفظة العميل.

---

## خطوات الرفع السحابي وتفعيل Apple & Google Wallet

لكي يتواصل **جوال الكاشير** مع **جوال العميل** عبر الإنترنت 4G/5G وتعمل محافظ أبل وجوجل رسمياً، نرفع هذا المجلد على استضافة سحابية مجانية بـ HTTPS (مثل **Render.com** أو **Railway** أو **Fly.io**):

### 1) النشر على Alwaysdata (مجاني بقرص دائم لحفظ العملاء + HTTPS تلقائي!)
1. ادخل لوحة تحكم Alwaysdata ← **Environment → Node.js** واختر **Node.js 20** أو **22**.
2. افتح SSH (من Remote access → SSH) ونفّذ الأوامر التالية:
   ```bash
   git clone https://github.com/ahmed7git/afiyetuz-loyalty.git ~/afiyetuz-loyalty
   cd ~/afiyetuz-loyalty
   npm install --omit=dev
   ```
3. من قائمة **Web → Sites** عدّل موقعك الافتراضي (`<account>.alwaysdata.net`) أو أضف موقعاً جديداً:
   * **Type:** `Node.js`
   * **Command:** `node server.js`
   * **Working directory:** `/home/<account>/afiyetuz-loyalty`
   * **Environment:**
     ```env
     CASHIER_PIN=1234
     PUBLIC_URL=https://<account>.alwaysdata.net
     ```
   * من تبويب **SSL** فعّل **Force HTTPS**.
4. احفظ وأعد تشغيل الموقع ← افتح `https://<account>.alwaysdata.net/cashier` من جوال الكاشير وثبّته على الشاشة الرئيسية، واطبع الاستاند من تبويب **«الطباعة»**!

### 1-ب) بديل: الرفع على Render.com (رابط HTTPS جاهز خلال 3 دقائق)
1. ارفع مجلد المشروع على حسابك في GitHub (مستودع خاص Private).
2. ادخل إلى [render.com](https://render.com) ← **New Web Service** ← اربطه بالمستودع (سيتعرف تلقائياً على `render.yaml`).
3. بعد النشر ستحصل على رابط HTTPS مثل `https://afiyetuz-loyalty.onrender.com` — افتحه على جوال الكاشير وثبّته على الشاشة الرئيسية!
   *(ملاحظة للنسخ المجانية: يُفضّل ربط قرص دائم أو ترقية بسيطة بـ ~7\$/شهر إذا أردت حفظ `data/loyalty.json` بشكل دائم عند إعادة تشغيل الخادم).*

### 2) تفعيل Google Wallet للأندرويد (**مجاني \$0 بالكامل!**)
1. ادخل إلى [Google Pay & Wallet Console](https://pay.google.com/business/console) وأنشئ حساب Issuer مجاني، ثم انسخ **Issuer ID** (رقم مثل `3388000000012345678`).
2. من Google Cloud Console أنشئ **Service Account** وحمّل ملف المفتاح `JSON`، ثم أضف بريد هذا الـ Service Account في تبويب Users داخل Google Wallet Console بصلاحية Developer.
3. أضف في متغيرات البيئة (Environment Variables) على الخادم السحابي:
   * `GOOGLE_WALLET_ISSUER_ID` = رقم الـ Issuer ID
   * `GOOGLE_SERVICE_ACCOUNT_JSON` = محتوى ملف الـ JSON
4. فور الحفظ سيتحول مؤشر **Google Wallet** في تطبيق الكاشير إلى **«مفعّل وجاهز»**!

### 3) تفعيل Apple Wallet للآيفون (يتطلب حساب Apple Developer — \$99/سنة)
1. من [developer.apple.com](https://developer.apple.com) ← **Identifiers** ← أنشئ **Pass Type ID** (مثلاً `pass.com.afiyetuz.loyalty`) واستخرج شهادته (`.p12`) وحمّل شهادة Apple WWDR G4 (`.cer`).
2. حوّل الشهادات إلى 3 ملفات PEM (`signerCert.pem`, `signerKey.pem`, `wwdr.pem`) وضعها داخل مجلد `certs/` أو أضفها بصيغة Base64 في متغيرات البيئة:
   * `APPLE_TEAM_ID`
   * `APPLE_PASS_TYPE_ID`
   * `APPLE_SIGNER_CERT_B64`
   * `APPLE_SIGNER_KEY_B64`
   * `APPLE_WWDR_CERT_B64`
3. فور الحفظ سيتحول مؤشر **Apple Wallet** إلى **«مفعّل وجاهز»**، وبمجرد مسح العميل للكود على الآيفون سيظهر له مباشرة إذن **«إضافة إلى Apple Wallet»**!
