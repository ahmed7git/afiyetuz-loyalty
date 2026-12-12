(function () {
  'use strict';

  const state = {
    user: null,
    dbEngine: 'json_fallback',
    settings: {},
    publicBaseUrl: '',
    standUrl: '',
    standQrSvg: '',
    standQrDataUrl: '',
    standArm: null,
    pendingRequests: [],
    isHttps: false,
    walletStatus: { apple: { ready: false, missing: [] }, google: { ready: false, missing: [] } },
    stats: { totalCustomers: 0, readyForReward: 0, totalRewardsRedeemed: 0, stampsToday: 0 },
    customers: [],
    lastScannedCustomer: null,
    scannedCameraCustomer: null,
    filter: 'all',
  };

  function can(perm) {
    if (!state.user) return false;
    if (state.user.role === 'admin') return true;
    return Boolean(state.user.permissions && state.user.permissions[perm]);
  }

  let armTimer = null;
  let toastTimer = null;
  let eventSource = null;
  let cameraStream = null;
  let scanRafId = null;

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function normalizeWhatsAppPhone(phone) {
    let digits = String(phone || '').replace(/[^\d]/g, '');
    if (!digits) return '';
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (digits.length === 10 && digits.startsWith('05')) {
      digits = '966' + digits.slice(1);
    }
    return digits;
  }

  function buildWhatsAppUrl(customer, overridePhone) {
    const s = state.settings || {};
    const req = Math.max(1, Number(s.stampsRequired) || 5);
    const stamps = Math.max(0, Number(customer.stamps) || 0);
    const remaining = Math.max(0, req - stamps);
    const rest = s.restaurantName || 'عافيتوز';
    const reward = s.rewardTitle || 'الوجبة السادسة مجاناً';
    const base = (state.publicBaseUrl || window.location.origin).replace(/\/$/, '');
    const cardUrl = `${base}/card?id=${encodeURIComponent(customer.id)}`;
    const greeting = customer.name ? `أهلاً ${customer.name} في مطعم ${rest}!` : `أهلاً بك في مطعم ${rest}!`;
    const statusLine = stamps >= req
      ? `مبروك! اكتملت أختامك (${stamps}/${req}) وأصبحت «${reward}» جاهزة للصرف!`
      : `رصيد أختامك الآن: ${stamps} من ${req} (تبقّى لك ${remaining === 1 ? 'ختم واحد' : remaining === 2 ? 'ختمان' : remaining + ' أختام'} للحصول على ${reward}).`;
    const text = `${greeting}\nرقم بطاقتك: ${customer.id}\n${statusLine}\n\nاحفظ هذا الرابط لفتح بطاقتك المحدثة دائماً:\n${cardUrl}`;
    const phoneDigits = normalizeWhatsAppPhone(overridePhone !== undefined ? overridePhone : customer.phone);
    return phoneDigits
      ? `https://wa.me/${phoneDigits}?text=${encodeURIComponent(text)}`
      : `https://wa.me/?text=${encodeURIComponent(text)}`;
  }

  function renderDots(stamps, req) {
    const full = stamps >= req;
    let html = '<span class="mini-dots" aria-hidden="true">';
    for (let i = 1; i <= req; i++) {
      html += `<span class="mini-dot${i <= stamps ? (full ? ' is-gold' : ' is-filled') : ''}"></span>`;
    }
    return `${html}</span> <strong class="tabular">${stamps}/${req}</strong>`;
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json();
    if (res.status === 401 && data.code === 'AUTH_REQUIRED') {
      showPinGate();
      throw new Error(data.message || 'الرجاء تسجيل الدخول');
    }
    if (!res.ok) throw new Error(data.message || 'حدث خطأ');
    return data;
  }

  function upsertCustomer(c) {
    const idx = state.customers.findIndex((x) => x.id === c.id);
    if (idx >= 0) state.customers[idx] = c;
    else state.customers.unshift(c);
    state.customers.sort((a, b) => String(b.lastVisitAt || '').localeCompare(String(a.lastVisitAt || '')));
  }

  // -------------------------------------------------------------------------
  // Auth / PIN Gate
  // -------------------------------------------------------------------------
  function showPinGate() {
    stopCamera();
    if (eventSource) { eventSource.close(); eventSource = null; }
    document.getElementById('appRoot').classList.add('hidden');
    document.getElementById('pinGate').classList.remove('hidden');
    document.getElementById('pinInput').value = '';
    document.getElementById('pinInput').focus();
  }

  function showApp() {
    document.getElementById('pinGate').classList.add('hidden');
    document.getElementById('appRoot').classList.remove('hidden');
  }

  document.getElementById('pinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('pinError');
    errEl.classList.add('hidden');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('usernameInput').value,
          pin: document.getElementById('pinInput').value,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        errEl.textContent = data.message || 'اسم المستخدم أو الرمز السري غير صحيح';
        errEl.classList.remove('hidden');
        return;
      }
      showApp();
      await bootstrap();
    } catch {
      errEl.textContent = 'تعذّر الاتصال بالخادم';
      errEl.classList.remove('hidden');
    }
  });

  document.getElementById('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    showPinGate();
  });

  // -------------------------------------------------------------------------
  // Navigation
  // -------------------------------------------------------------------------
  function switchView(target) {
    if (target !== 'scan') stopCamera();
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('is-active', b.getAttribute('data-view') === target));
    document.querySelectorAll('.view-section').forEach((s) => s.classList.toggle('is-active', s.id === `view-${target}`));
  }

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.getAttribute('data-view')));
  });
  document.getElementById('goToStandPrintBtn').addEventListener('click', () => switchView('settings'));
  document.getElementById('goToStandPrintBtn2').addEventListener('click', () => switchView('settings'));

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  function renderOverview() {
    const s = state.settings;
    const u = state.user || {};
    const req = s.stampsRequired || 5;
    const reward = s.rewardTitle || 'الوجبة السادسة مجاناً';
    const rest = s.restaurantName || 'عافيتوز';
    const isAdminOrMgr = u.role === 'admin' || u.role === 'branch_manager';

    document.getElementById('headerBrandName').textContent = u.fullName || `كاشير ${rest}`;
    document.getElementById('headerBranchInfo').textContent = u.branchName ? `${u.branchName} · @${u.username || ''}` : 'جميع الفروع';
    document.getElementById('adminShortcutBtn').classList.toggle('hidden', !isAdminOrMgr);
    document.getElementById('settingsAdminLink').classList.toggle('hidden', !isAdminOrMgr);
    document.getElementById('addManualCustBtn').classList.toggle('hidden', !can('canManualStamp'));
    document.getElementById('exportCsvBtn').classList.toggle('hidden', !can('canExportCsv'));
    document.querySelector('.mode-switch').classList.toggle('hidden', u.role !== 'admin');

    document.getElementById('cashierSessionSummary').textContent =
      `المستخدم: ${u.fullName || ''} (@${u.username || ''}) · الفرع: ${u.branchName || 'جميع الفروع'} · قاعدة البيانات: ${state.dbEngine === 'mysql' ? 'MySQL متصل' : 'وضع محلي'}`;

    document.getElementById('offerSummaryText').textContent =
      `باركود واحد لجميع الفروع — ${req} أختام ← ${reward}${s.oncePerDay ? ' · مسحة واحدة يومياً لكل عميل' : ''}`;

    document.getElementById('statStampsToday').textContent = String(state.stats.stampsToday || 0);
    document.getElementById('statTotalCustomers').textContent = String(state.stats.totalCustomers || 0);
    document.getElementById('statReadyRewards').textContent = String(state.stats.readyForReward || 0);

    // Stand Poster preview
    document.getElementById('posterRestName').textContent = `بطاقة ولاء مطعم ${rest}`;
    document.getElementById('posterOfferPill').textContent = `اجمع ${req} أختام ← ${reward}`;
    if (state.standQrSvg) {
      document.getElementById('standPosterQrBox').innerHTML = state.standQrSvg;
    }
    if (state.standQrDataUrl) {
      document.getElementById('downloadStandQrBtn').href = state.standQrDataUrl;
    }

    // Wallet Status Badges
    const a = state.walletStatus.apple || { ready: false, missing: [] };
    const g = state.walletStatus.google || { ready: false, missing: [] };
    const aPill = document.getElementById('applePill');
    aPill.classList.toggle('is-ready', a.ready);
    aPill.textContent = a.ready ? 'Apple ✓' : 'Apple';

    const gPill = document.getElementById('googlePill');
    gPill.classList.toggle('is-ready', g.ready);
    gPill.textContent = g.ready ? 'Google ✓' : 'Google';

    const gBadge = document.getElementById('googleStatusBadge');
    gBadge.textContent = g.ready ? 'مفعّل وجاهز' : 'بانتظار الإعداد';
    gBadge.classList.toggle('is-ready', g.ready);
    document.getElementById('googleStatusDetail').textContent = g.ready
      ? `Issuer ID: ${g.issuerId}`
      : `المطلوب: ${(g.missing || []).join(' , ')}`;

    const aBadge = document.getElementById('appleStatusBadge');
    aBadge.textContent = a.ready ? 'مفعّل وجاهز' : 'وضع مجاني (أيقونة + واتساب)';
    aBadge.classList.toggle('is-ready', a.ready);
    document.getElementById('appleStatusDetail').textContent = a.ready
      ? `Pass Type: ${a.passTypeId}`
      : 'يعمل الآيفون مجاناً عبر تثبيت الأيقونة + واتساب + حفظ الصورة.';

    const hBadge = document.getElementById('httpsStatusBadge');
    hBadge.textContent = state.isHttps ? 'HTTPS جاهز' : 'وضع محلي';
    hBadge.classList.toggle('is-ready', state.isHttps);
    document.getElementById('publicUrlDisplay').textContent = state.standUrl || '';
  }

  function renderStandControl() {
    clearInterval(armTimer);
    const mode = state.settings.standMode || 'secure';
    document.querySelectorAll('[data-stand-mode]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.getAttribute('data-stand-mode') === mode);
    });

    const idleEl = document.getElementById('standIdleView');
    const armedEl = document.getElementById('standArmedView');
    const autoEl = document.getElementById('standAutoView');

    if (mode === 'auto') {
      idleEl.classList.add('hidden');
      armedEl.classList.add('hidden');
      autoEl.classList.remove('hidden');
      document.getElementById('autoModeDesc').textContent = state.settings.oncePerDay !== false
        ? 'قدّم الاستاند المطبوع للعميل ليصوّره فيزيد ختمه مباشرةً (مسحة واحدة فقط يومياً لكل عميل عبر جميع الفروع).'
        : 'قدّم الاستاند المطبوع للعميل ليصوّره فيزيد ختمه فوراً.';
      return;
    }

    autoEl.classList.add('hidden');
    const arm = state.standArm;
    if (!arm || arm.expiresAt <= Date.now()) {
      state.standArm = null;
      idleEl.classList.remove('hidden');
      armedEl.classList.add('hidden');
      return;
    }

    idleEl.classList.add('hidden');
    armedEl.classList.remove('hidden');
    const totalMs = Math.max(1000, (arm.ttlSeconds || 90) * 1000);
    const fill = document.getElementById('countdownFill');
    const label = document.getElementById('countdownLabel');

    const tick = () => {
      const leftMs = arm.expiresAt - Date.now();
      if (leftMs <= 0) {
        clearInterval(armTimer);
        state.standArm = null;
        renderStandControl();
        return;
      }
      label.textContent = `${Math.ceil(leftMs / 1000)} ث`;
      fill.style.transform = `scaleX(${Math.max(0, Math.min(1, leftMs / totalMs))})`;
    };
    tick();
    armTimer = setInterval(tick, 500);
  }

  function renderPendingRequests() {
    const box = document.getElementById('pendingRequestsBox');
    const now = Date.now();
    state.pendingRequests = state.pendingRequests.filter((r) => r.expiresAt > now);
    if (!state.pendingRequests.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const reqStamps = Number(state.settings.stampsRequired) || 5;
    box.classList.remove('hidden');
    box.innerHTML = state.pendingRequests.map((r) => `
      <article class="pending-card">
        <h3 class="pending-title">عميل صوّر الاستاند الآن!</h3>
        <p class="pending-meta">
          ${r.isNewCustomer
            ? `<strong>عميل جديد (أول زيارة)</strong> · جهاز ${esc(r.deviceHint || 'جوال')}`
            : `<strong>${esc(r.customerName || r.existingCardId)}</strong> (${esc(r.existingCardId)}) · رصيده الحالي ${r.currentStamps}/${reqStamps} · ${esc(r.deviceHint || 'جوال')}`
          }
        </p>
        <div style="display:flex; gap:8px;">
          <button type="button" class="btn btn-whatsapp" style="flex:1;" data-req-action="approve" data-req-id="${esc(r.id)}">موافقة (+1 ختم)</button>
          <button type="button" class="btn btn-secondary" data-req-action="reject" data-req-id="${esc(r.id)}">رفض</button>
        </div>
      </article>
    `).join('');
  }

  function renderScanAlert(customer, extra = {}) {
    state.lastScannedCustomer = customer;
    const box = document.getElementById('scanAlertBox');
    if (!customer) {
      box.classList.add('hidden');
      return;
    }
    const req = Number(state.settings.stampsRequired) || 5;
    const ready = customer.stamps >= req || (customer.bankedRewards || 0) > 0;
    box.classList.remove('hidden');
    box.classList.toggle('is-reward', ready);

    document.getElementById('scanAlertTitle').textContent = ready
      ? `مبروك! اكتملت أختام ${customer.id} — ${state.settings.rewardTitle || 'وجبة مجانية'} جاهزة!`
      : extra.isNewCustomer
        ? `عميل جديد (${customer.id}) — تم إنشاء البطاقة والختم الأول!`
        : `تمت زيادة ختم البطاقة ${customer.id}!`;

    document.getElementById('scanAlertMeta').innerHTML =
      `${renderDots(customer.stamps, req)} · ${esc(customer.deviceHint || 'جوال')} · زيارات: ${customer.totalVisits || 1}`;
    document.getElementById('quickNameInput').value = customer.name || '';
    document.getElementById('quickPhoneInput').value = customer.phone || '';
    document.getElementById('quickWhatsappBtn').href = buildWhatsAppUrl(customer);
    document.getElementById('quickRedeemBtn').classList.toggle('hidden', !ready);
  }

  function renderCustomersList() {
    const q = (document.getElementById('custSearchInput').value || '').trim().toLowerCase();
    const req = Number(state.settings.stampsRequired) || 5;
    const container = document.getElementById('customersList');

    const list = state.customers.filter((c) => {
      if (state.filter === 'ready' && !(c.stamps >= req || (c.bankedRewards || 0) > 0)) return false;
      if (state.filter === 'unnamed' && (c.name || '').trim()) return false;
      if (q) {
        return c.id.toLowerCase().includes(q) ||
          (c.name || '').toLowerCase().includes(q) ||
          (c.phone || '').toLowerCase().includes(q);
      }
      return true;
    });

    if (!list.length) {
      container.innerHTML = '<div class="panel" style="text-align:center; color:var(--ink-muted);">لا توجد بطاقات مطابقة</div>';
      return;
    }

    container.innerHTML = list.map((c) => {
      const ready = c.stamps >= req || (c.bankedRewards || 0) > 0;
      return `
        <article class="customer-item">
          <div class="customer-item-top">
            <div>
              <div style="font-weight:700; font-size:0.98rem;">
                ${esc(c.name || 'عضو بدون اسم')}
                ${ready ? '<span class="mini-badge is-ready" style="margin-inline-start:6px;">جاهز للمكافأة</span>' : ''}
              </div>
              <div style="font-size:0.82rem; color:var(--ink-muted); margin-top:2px;">
                ${renderDots(c.stamps, req)}
                ${c.phone ? ` · <span dir="ltr">${esc(c.phone)}</span>` : ''}
                · ${esc(c.deviceHint || 'جوال')}
              </div>
            </div>
            <span class="serial-tag">${esc(c.id)}</span>
          </div>
          <div class="customer-actions">
            ${can('canManualStamp') ? `<button type="button" class="btn btn-primary btn-sm" data-action="stamp" data-id="${esc(c.id)}">+1 ختم</button>` : ''}
            ${ready && can('canRedeemReward') ? `<button type="button" class="btn btn-gold btn-sm" data-action="redeem" data-id="${esc(c.id)}">صرف المجاني</button>` : ''}
            <a href="${esc(buildWhatsAppUrl(c))}" target="_blank" rel="noopener" class="btn btn-whatsapp btn-sm">واتساب</a>
            ${can('canEditCustomer') ? `<button type="button" class="btn btn-secondary btn-sm" data-action="edit" data-id="${esc(c.id)}">تعديل</button>` : ''}
            <a href="/card?id=${encodeURIComponent(c.id)}" target="_blank" rel="noopener" class="btn btn-secondary btn-sm">البطاقة</a>
            ${can('canDeleteCustomer') ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-action="delete" data-id="${esc(c.id)}">حذف</button>` : ''}
          </div>
        </article>
      `;
    }).join('');
  }

  function populateSettings() {}

  function renderAll() {
    renderOverview();
    renderStandControl();
    renderPendingRequests();
    renderCustomersList();
    if (state.scannedCameraCustomer) {
      const updated = state.customers.find((c) => c.id === state.scannedCameraCustomer.id);
      if (updated) showCameraCustomer(updated);
    }
    const scAdd = document.getElementById('scAddStampBtn');
    if (scAdd) scAdd.classList.toggle('hidden', !can('canManualStamp'));
    const qRed = document.getElementById('quickRedeemBtn');
    if (qRed && !can('canRedeemReward')) qRed.classList.add('hidden');
  }

  // -------------------------------------------------------------------------
  // Stand Mode & Arm/Disarm & Approval Handlers
  // -------------------------------------------------------------------------
  document.querySelectorAll('[data-stand-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const standMode = btn.getAttribute('data-stand-mode');
      if (standMode === state.settings.standMode) return;
      try {
        const res = await api('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({ standMode }),
        });
        state.settings = res.settings;
        renderAll();
        showToast(standMode === 'auto' ? 'تم التبديل للوضع التلقائي المباشر' : 'تم التبديل للوضع الآمن بتأكيد الكاشير');
      } catch (err) { showToast(err.message); }
    });
  });

  document.getElementById('armStandBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/stand/arm', { method: 'POST', body: '{}' });
      state.standArm = res.standArm;
      renderStandControl();
      showToast('الاستاند مفتوح الآن — قدّمه للعميل ليصوّر الكود');
    } catch (err) { showToast(err.message); }
  });

  document.getElementById('disarmStandBtn').addEventListener('click', async () => {
    state.standArm = null;
    renderStandControl();
    try { await api('/api/stand/arm', { method: 'DELETE' }); } catch {}
  });

  document.getElementById('pendingRequestsBox').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-req-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-req-action');
    const reqId = btn.getAttribute('data-req-id');
    try {
      const res = await api(`/api/stand/requests/${encodeURIComponent(reqId)}/${action}`, { method: 'POST', body: '{}' });
      state.pendingRequests = state.pendingRequests.filter((r) => r.id !== reqId);
      if (res.customer) {
        upsertCustomer(res.customer);
        state.stats = res.stats;
        renderScanAlert(res.customer);
      }
      renderAll();
      showToast(action === 'approve' ? 'تم اعتماد الختم بنجاح!' : 'تم رفض الطلب');
    } catch (err) { showToast(err.message); }
  });

  document.getElementById('printStandBtn').addEventListener('click', () => window.print());

  // -------------------------------------------------------------------------
  // Mobile Camera QR Scanner (Scan customer's wallet card)
  // -------------------------------------------------------------------------
  function showCameraCustomer(customer) {
    state.scannedCameraCustomer = customer;
    const req = Number(state.settings.stampsRequired) || 5;
    const ready = customer.stamps >= req || (customer.bankedRewards || 0) > 0;
    document.getElementById('scannedCustomerCard').classList.remove('hidden');
    document.getElementById('scName').textContent = customer.name || 'عضو عافيتوز';
    document.getElementById('scSerial').textContent = customer.id;
    document.getElementById('scMeta').innerHTML = `${renderDots(customer.stamps, req)} · زيارات: ${customer.totalVisits || 0}`;
    document.getElementById('scWhatsappBtn').href = buildWhatsAppUrl(customer);
    document.getElementById('scRedeemBtn').classList.toggle('hidden', !ready);
  }

  function handleScannedQrText(raw) {
    const text = String(raw || '').trim();
    const match = text.match(/AF-\d+/i);
    const id = (match ? match[0] : text).toUpperCase();
    const found = state.customers.find((c) => c.id.toUpperCase() === id);
    if (!found) {
      showToast(`لم يتم العثور على البطاقة: ${id}`);
      return false;
    }
    if (navigator.vibrate) navigator.vibrate(100);
    stopCamera();
    showCameraCustomer(found);
    showToast(`تم قراءة البطاقة ${found.id}!`);
    return true;
  }

  async function startCamera() {
    const video = document.getElementById('cameraVideo');
    const reticle = document.getElementById('cameraReticle');
    const placeholder = document.getElementById('cameraPlaceholder');
    const btn = document.getElementById('toggleCameraBtn');

    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      video.srcObject = cameraStream;
      await video.play();
      video.classList.remove('hidden');
      reticle.classList.remove('hidden');
      placeholder.classList.add('hidden');
      btn.textContent = 'إيقاف الكاميرا';

      const canvas = document.getElementById('scanCanvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const detector = ('BarcodeDetector' in window)
        ? new window.BarcodeDetector({ formats: ['qr_code'] })
        : null;

      const scanFrame = async () => {
        if (!cameraStream) return;
        if (video.readyState === video.HAVE_ENOUGH_DATA) {
          if (detector) {
            try {
              const codes = await detector.detect(video);
              if (codes.length && codes[0].rawValue && handleScannedQrText(codes[0].rawValue)) return;
            } catch {}
          } else if (window.jsQR) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = window.jsQR(imgData.data, imgData.width, imgData.height);
            if (code && code.data && handleScannedQrText(code.data)) return;
          }
        }
        scanRafId = requestAnimationFrame(scanFrame);
      };
      scanRafId = requestAnimationFrame(scanFrame);
    } catch {
      showToast('تعذّر فتح الكاميرا — تأكد من السماح بالوصول للكاميرا وفتح الرابط عبر HTTPS');
    }
  }

  function stopCamera() {
    if (scanRafId) { cancelAnimationFrame(scanRafId); scanRafId = null; }
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
    const video = document.getElementById('cameraVideo');
    if (video) { video.srcObject = null; video.classList.add('hidden'); }
    const reticle = document.getElementById('cameraReticle');
    if (reticle) reticle.classList.add('hidden');
    const ph = document.getElementById('cameraPlaceholder');
    if (ph) ph.classList.remove('hidden');
    const btn = document.getElementById('toggleCameraBtn');
    if (btn) btn.textContent = 'فتح الكاميرا للمسح';
  }

  document.getElementById('toggleCameraBtn').addEventListener('click', () => {
    if (cameraStream) stopCamera();
    else startCamera();
  });

  document.getElementById('manualSerialForm').addEventListener('submit', (e) => {
    e.preventDefault();
    handleScannedQrText(document.getElementById('manualSerialInput').value);
  });

  document.getElementById('scAddStampBtn').addEventListener('click', () => {
    if (state.scannedCameraCustomer) runCustomerAction('stamp', state.scannedCameraCustomer.id);
  });
  document.getElementById('scRedeemBtn').addEventListener('click', () => {
    if (state.scannedCameraCustomer) runCustomerAction('redeem', state.scannedCameraCustomer.id);
  });

  // -------------------------------------------------------------------------
  // Customer Actions & Profile Edit
  // -------------------------------------------------------------------------
  ['quickNameInput', 'quickPhoneInput'].forEach((fieldId) => {
    document.getElementById(fieldId).addEventListener('input', () => {
      if (!state.lastScannedCustomer) return;
      const previewCust = {
        ...state.lastScannedCustomer,
        name: document.getElementById('quickNameInput').value.trim(),
      };
      document.getElementById('quickWhatsappBtn').href = buildWhatsAppUrl(
        previewCust,
        document.getElementById('quickPhoneInput').value
      );
    });
  });

  document.getElementById('quickProfileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.lastScannedCustomer) return;
    try {
      const res = await api(`/api/customers/${encodeURIComponent(state.lastScannedCustomer.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: document.getElementById('quickNameInput').value,
          phone: document.getElementById('quickPhoneInput').value,
        }),
      });
      upsertCustomer(res.customer);
      renderScanAlert(res.customer);
      renderAll();
      showToast('تم حفظ الاسم وتحديث بطاقة العميل');
    } catch (err) { showToast(err.message); }
  });

  document.getElementById('quickRedeemBtn').addEventListener('click', () => {
    if (state.lastScannedCustomer) runCustomerAction('redeem', state.lastScannedCustomer.id);
  });

  async function runCustomerAction(action, id) {
    const c = state.customers.find((x) => x.id === id);
    if (!c) return;
    if (action === 'edit') return openModal(c);

    if (action === 'stamp') {
      try {
        const res = await api(`/api/customers/${encodeURIComponent(id)}/stamp`, {
          method: 'POST',
          body: JSON.stringify({ delta: 1 }),
        });
        upsertCustomer(res.customer);
        state.stats = res.stats;
        if (state.lastScannedCustomer && state.lastScannedCustomer.id === id) renderScanAlert(res.customer);
        renderAll();
        showToast(`تم إضافة ختم لـ ${id}`);
      } catch (err) { showToast(err.message); }
      return;
    }

    if (action === 'redeem') {
      if (!window.confirm(`تأكيد صرف «${state.settings.rewardTitle || 'الوجبة المجانية'}» للعميل ${c.name || c.id}؟`)) return;
      try {
        const res = await api(`/api/customers/${encodeURIComponent(id)}/redeem`, { method: 'POST', body: '{}' });
        upsertCustomer(res.customer);
        state.stats = res.stats;
        if (state.lastScannedCustomer && state.lastScannedCustomer.id === id) renderScanAlert(res.customer);
        renderAll();
        showToast(`تم صرف الوجبة المجانية للعميل ${id}!`);
      } catch (err) { showToast(err.message); }
      return;
    }

    if (action === 'delete') {
      if (!window.confirm(`حذف البطاقة ${c.id} نهائياً؟`)) return;
      try {
        const res = await api(`/api/customers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.customers = state.customers.filter((x) => x.id !== id);
        state.stats = res.stats;
        renderAll();
        showToast(`تم حذف ${id}`);
      } catch (err) { showToast(err.message); }
    }
  }

  document.getElementById('customersList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn) runCustomerAction(btn.getAttribute('data-action'), btn.getAttribute('data-id'));
  });

  document.getElementById('custSearchInput').addEventListener('input', renderCustomersList);
  document.querySelectorAll('.pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.getAttribute('data-filter');
      document.querySelectorAll('.pill-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderCustomersList();
    });
  });

  // Modal
  function openModal(c = null) {
    document.getElementById('modalTitle').textContent = c ? `تعديل ${c.id}` : 'تسجيل عميل جديد';
    document.getElementById('editId').value = c ? c.id : '';
    document.getElementById('editName').value = c ? (c.name || '') : '';
    document.getElementById('editPhone').value = c ? (c.phone || '') : '';
    document.getElementById('editStamps').value = c ? (c.stamps || 0) : 1;
    document.getElementById('customerModal').classList.remove('hidden');
  }
  function closeModal() { document.getElementById('customerModal').classList.add('hidden'); }

  document.getElementById('addManualCustBtn').addEventListener('click', () => openModal(null));
  document.getElementById('closeModalBtn').addEventListener('click', closeModal);
  document.getElementById('customerModal').addEventListener('click', (e) => {
    if (e.target.id === 'customerModal') closeModal();
  });

  document.getElementById('customerModalForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('editId').value.trim();
    const body = {
      name: document.getElementById('editName').value,
      phone: document.getElementById('editPhone').value,
      stamps: Number(document.getElementById('editStamps').value) || 0,
    };
    try {
      const res = id
        ? await api(`/api/customers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) })
        : await api('/api/customers', { method: 'POST', body: JSON.stringify(body) });
      upsertCustomer(res.customer);
      state.stats = res.stats;
      closeModal();
      renderAll();
      showToast(id ? 'تم حفظ التعديل' : `تم إصدار البطاقة ${res.customer.id}`);
    } catch (err) { showToast(err.message); }
  });

  // -------------------------------------------------------------------------
  // SSE Live Sync
  // -------------------------------------------------------------------------
  function connectSse() {
    if (eventSource) eventSource.close();
    eventSource = new EventSource('/api/events');

    eventSource.addEventListener('stand_armed', (e) => {
      state.standArm = JSON.parse(e.data);
      renderStandControl();
    });
    eventSource.addEventListener('stand_disarmed', () => {
      state.standArm = null;
      renderStandControl();
    });
    eventSource.addEventListener('scan_request_created', (e) => {
      const req = JSON.parse(e.data);
      state.pendingRequests.unshift(req);
      if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
      renderPendingRequests();
      showToast('عميل صوّر الاستاند الآن! اضغط موافقة لتسجيل الختم');
    });
    eventSource.addEventListener('scan_request_resolved', (e) => {
      const p = JSON.parse(e.data);
      state.pendingRequests = state.pendingRequests.filter((r) => r.id !== p.id);
      renderPendingRequests();
    });
    eventSource.addEventListener('token_claimed', (e) => {
      const p = JSON.parse(e.data);
      state.stats = p.stats;
      upsertCustomer(p.customer);
      if (navigator.vibrate) navigator.vibrate([80, 50, 80]);
      renderAll();
      renderScanAlert(p.customer, p);
      showToast(`تم احتساب ختم للبطاقة ${p.customer.id} (${p.customer.stamps}/${state.settings.stampsRequired || 5})`);
    });
    eventSource.addEventListener('customer_updated', (e) => {
      const p = JSON.parse(e.data);
      if (p.customer) upsertCustomer(p.customer);
      if (p.stats) state.stats = p.stats;
      renderAll();
    });
    eventSource.addEventListener('customer_redeemed', (e) => {
      const p = JSON.parse(e.data);
      if (p.customer) upsertCustomer(p.customer);
      if (p.stats) state.stats = p.stats;
      renderAll();
    });
    eventSource.addEventListener('settings_updated', (e) => {
      const p = JSON.parse(e.data);
      state.settings = p.settings;
      populateSettings();
      renderAll();
    });
  }

  async function bootstrap() {
    const data = await api('/api/bootstrap');
    Object.assign(state, data);
    populateSettings();
    renderAll();
    connectSse();
  }

  (async function init() {
    try {
      const r = await fetch('/api/auth/status');
      const d = await r.json();
      if (d.authenticated) {
        showApp();
        await bootstrap();
      } else {
        showPinGate();
      }
    } catch {
      showPinGate();
    }
  })();
})();
