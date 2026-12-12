# منصة بطاقات الولاء متعددة الفروع — مطعم عافيتوز AFIYETUZ

نظام ولاء متكامل لمطعم **عافيتوز (AFIYETUZ)** يعمل عبر **باركود واحد موحّد لجميع الفروع** مع:
* **لوحة إدارة شاملة (`/admin`):** إدارة الفروع وإحداثيات GPS، إدارة الكاشيرات وتوزيع الصلاحيات الدقيقة، ومراقبة أداء كل كاشير وسجل رقابة كامل.
* **تطبيق جوال الكاشير (`/cashier`):** تسجيل دخول مستقل لكل كاشير حسب فرعه وصلاحياته، تفعيل/اعتماد مسح الاستاند، قارئ كاميرا لبطاقات العملاء، وإرسال البطاقة واتساب.
* **بطاقة العميل والمحفظة (`/scan` و `/card`):** بطاقة موحّدة لكل فروع عافيتوز + إشعارات تلقائية على شاشة القفل عند مرور العميل بجانب أي فرع (Apple Wallet / Google Wallet) + قفل صارم يسمح لكل عميل بمسح الباركود **مرة واحدة فقط في اليوم**.
* **قاعدة بيانات MySQL / MariaDB:** إنشاء تلقائي لجميع الجداول (8 جداول مع قيد فريد `UNIQUE (customer_id, visit_day)`).

---

## روابط النظام على Alwaysdata
* **لوحة الأدمن:** `https://wicmn.alwaysdata.net/afiyetuz/admin` *(الافتراضي: `admin` / `1234`)*
* **تطبيق الكاشير:** `https://wicmn.alwaysdata.net/afiyetuz/cashier` *(الافتراضي: `cashier1` / `1234`)*
* **الباركود الموحد لجميع الفروع:** `https://wicmn.alwaysdata.net/afiyetuz/scan`

---

## ربط قاعدة بيانات MySQL على Alwaysdata (3 دقائق)
1. من لوحة Alwaysdata افتح **`Databases → MySQL`**:
   * أنشئ قاعدة بيانات جديدة باسم: `wicmn_afiyetuz` (واحفظ اسم المستخدم وكلمة مرور MySQL).
2. افتح **`Web → Sites`** ← اضغط التعديل (⚙️) على موقع **`wicmn.alwaysdata.net/afiyetuz`** ← أضف في **`Environment variables`** (كل سطر متغير):
   ```text
   PUBLIC_URL=https://wicmn.alwaysdata.net/afiyetuz
   ADMIN_PIN=1234
   CASHIER_PIN=1234
   MYSQL_HOST=mysql-wicmn.alwaysdata.net
   MYSQL_PORT=3306
   MYSQL_USER=wicmn
   MYSQL_PASSWORD=كلمة_مرور_MySQL
   MYSQL_DATABASE=wicmn_afiyetuz
   ```
3. افتح SSH (`Remote access → SSH/SFTP → on the web`) ونفّذ:
   ```bash
   cd ~/afiyetuz-loyalty && git pull && npm install --omit=dev
   ```
4. اضغط **Restart ↻** بجانب موقع `wicmn.alwaysdata.net/afiyetuz` — سيقوم الخادم تلقائياً بإنشاء كل جداول MySQL الـ 8 وسترى شارة **`MySQL متصل ✓`** في لوحة الأدمن!
