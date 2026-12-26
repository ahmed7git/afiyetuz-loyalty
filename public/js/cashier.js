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
    scannedVerified: false,
    filter: 'all',
  };

  function can(perm) {
    if (!state.user) return false;
    if (state.user.role === 'admin') return true;
    return Boolean(state.user.permissions && state.user.permissions[perm]);
  }

  const icon = (d) => `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICONS = {
    chat: icon('<path d="M21 11.500a8.400 8.400 0 0 1-12.300 7.400L3 21l2-5.600A8.400 8.400 0 1 1 21 11.500z"/>'),
    card: icon('<rect x="2.500" y="5" width="19" height="14" rx="2"/><path d="M2.500 10h19M6.500 15h4"/>'),
    edit: icon('<path d="M4 20h4L19.500 8.500a2.800 2.800 0 0 0-4-4L4 16z"/>'),
    trash: icon('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
  };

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
    const req = Math.max(1, Number(s.stampsRequired) || 8);
    const stamps = Math.max(0, Number(customer.stamps) || 0);
    const remaining = Math.max(0, req - stamps);
    const rest = s.restaurantName || 'عافيتوز';
    const reward = s.rewardTitle || 'الوجبة التاسعة مجاناً';
    const base = (state.publicBaseUrl || window.location.origin).replace(/\/$/, '');
    const cardUrl = `${base}/card?id=${encodeURIComponent(customer.cardRef || customer.id)}`;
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
    let html = `<span class="mini-dots" style="--cols:${req <= 6 ? req : Math.ceil(req / 2)}" aria-hidden="true">`;
    for (let i = 1; i <= req; i++) html += `<span class="mini-dot${i <= stamps ? ' is-filled' : ''}"></span>`;
    return `${html}</span>`;
  }

  // The customer's stamps as they appear on their card. next: the stamp about to be added.
  function renderStampRow(stamps, req, next = 0) {
    const cols = req <= 6 ? req : Math.ceil(req / 2);
    let html = `<div class="stamp-row" style="--cols:${cols}" role="img" aria-label="${stamps} من ${req} أختام">`;
    for (let i = 1; i <= req; i++) {
      html += i <= stamps
        ? '<span class="stamp-dot is-filled"><img src="/assets/stamp-dish.webp" alt=""></span>'
        : `<span class="stamp-dot${i === next ? ' is-next' : ''}">${i === next ? '+1' : i}</span>`;
    }
    return `${html}</div>`;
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
    if (!res.ok) throw Object.assign(new Error(data.message || 'حدث خطأ'), { customer: data.customer });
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

  function setNewPinVisible(visible) {
    const inp = document.getElementById('newPinInput');
    document.getElementById('newPinField').classList.toggle('hidden', !visible);
    inp.required = visible;
    if (visible) inp.focus();
    else inp.value = '';
  }

  function showApp() {
    setNewPinVisible(false);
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
          newPin: document.getElementById('newPinInput').value,
        }),
      });
      const data = await res.json();
      if (data.code === 'PIN_CHANGE_REQUIRED') setNewPinVisible(true);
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
    window.scrollTo(0, 0);
  }

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.getAttribute('data-view')));
  });
  

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  function renderOverview() {
    const s = state.settings;
    const u = state.user || {};
    const req = s.stampsRequired || 8;
    const reward = s.rewardTitle || 'الوجبة التاسعة مجاناً';
    const rest = s.restaurantName || 'عافيتوز';
    const isAdminOrMgr = u.role === 'admin' || u.role === 'branch_manager';

    document.getElementById('headerBrandName').textContent = u.fullName || `كاشير ${rest}`;
    document.getElementById('headerBranchInfo').textContent = u.branchName || 'جميع الفروع';
    document.getElementById('adminShortcutBtn').classList.toggle('hidden', !isAdminOrMgr);
    document.getElementById('settingsAdminLink').classList.toggle('hidden', !isAdminOrMgr);
    document.getElementById('addManualCustBtn').classList.toggle('hidden', !can('canManualStamp'));
    document.getElementById('exportCsvBtn').classList.toggle('hidden', !can('canExportCsv'));
    document.querySelector('.mode-switch').classList.toggle('hidden', u.role !== 'admin');

    document.getElementById('cashierSessionSummary').textContent =
      `${u.fullName || ''}، ${u.branchName || 'جميع الفروع'}. التخزين: ${state.dbEngine === 'mysql' ? 'MySQL' : 'محلي'}.`;

    document.getElementById('offerSummaryText').textContent =
      `كل ${req} أختام: ${reward}`;

    document.getElementById('statStampsToday').textContent = String(state.stats.stampsToday || 0);
    document.getElementById('statTotalCustomers').textContent = String(state.stats.totalCustomers || 0);
    document.getElementById('statReadyRewards').textContent = String(state.stats.readyForReward || 0);

    // Stand Poster preview
    document.getElementById('posterRestName').textContent = `بطاقة ولاء مطعم ${rest}`;
    document.getElementById('posterOfferPill').textContent = `اجمع ${req} أختام\n${reward}`;
    if (state.standQrSvg) {
      document.getElementById('standPosterQrBox').innerHTML = state.standQrSvg;
    }
    if (state.standQrDataUrl) {
      document.getElementById('downloadStandQrBtn').href = state.standQrDataUrl;
    }

    // Wallet Status Badges
    const a = state.walletStatus.apple || { ready: false, missing: [] };
    const g = state.walletStatus.google || { ready: false, missing: [] };
    const gBadge = document.getElementById('googleStatusBadge');
    gBadge.textContent = g.ready ? 'مفعّل' : 'غير مفعّل';
    gBadge.classList.toggle('is-ready', g.ready);
    document.getElementById('googleStatusDetail').textContent = g.ready
      ? `Issuer ID: ${g.issuerId}`
      : `المطلوب: ${(g.missing || []).join(' , ')}`;

    const aBadge = document.getElementById('appleStatusBadge');
    aBadge.textContent = a.ready ? 'مفعّل' : 'غير مفعّل';
    aBadge.classList.toggle('is-ready', a.ready);
    document.getElementById('appleStatusDetail').textContent = a.ready
      ? `Pass Type: ${a.passTypeId}`
      : 'يستخدم عملاء الآيفون البطاقة عبر المتصفح حالياً.';

    const hBadge = document.getElementById('httpsStatusBadge');
    hBadge.textContent = state.isHttps ? 'متصل بالإنترنت' : 'شبكة محلية';
    hBadge.classList.toggle('is-ready', state.isHttps);
    document.getElementById('publicUrlDisplay').textContent = state.standUrl || '';
    if (state.standUrl) document.getElementById('tryScanLink').search = new URL(state.standUrl).search;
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
        ? 'يُسجَّل الختم فور مسح العميل للكود، مرة واحدة يومياً في جميع الفروع.'
        : 'يُسجَّل الختم فور مسح العميل للكود.';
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
      label.textContent = String(Math.ceil(leftMs / 1000));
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
    const reqStamps = Number(state.settings.stampsRequired) || 8;
    box.classList.remove('hidden');
    box.innerHTML = state.pendingRequests.map((r) => {
      const full = r.currentStamps >= reqStamps;
      return `
      <article class="ticket is-waiting">
        <p class="ticket-eyebrow">عميل بانتظار الختم</p>
        <div class="ticket-head">
          <h3 class="customer-name">${r.isNewCustomer ? 'عميل جديد' : esc(r.customerName || 'عضو بدون اسم')}</h3>
          ${r.isNewCustomer ? '<span class="chip">أول زيارة</span>' : `<span class="serial-tag">${esc(r.existingCardId)}</span>`}
        </div>
        ${renderStampRow(Math.min(r.currentStamps, reqStamps), reqStamps, r.currentStamps + 1)}
        ${full ? '<p class="ticket-note">بطاقته مكتملة. الختم الجديد يحفظ مكافأته ويبدأ بطاقة جديدة.</p>' : ''}
        ${r.unverified ? `<p class="unverified-note">بطاقة قديمة غير موثّقة. اسأل العميل عن اسمه أو جواله وطابقه${r.customerPhone ? ` (<span class="ratio">${esc(r.customerPhone)}</span>)` : ''} قبل الموافقة.</p>` : ''}
        <div class="pending-actions">
          <button type="button" class="btn btn-primary btn-xl" data-req-action="approve" data-req-id="${esc(r.id)}">موافقة</button>
          <button type="button" class="btn btn-secondary btn-xl" data-req-action="reject" data-req-id="${esc(r.id)}">رفض</button>
        </div>
      </article>`;
    }).join('');
  }

  function renderScanAlert(customer, extra = {}) {
    state.lastScannedCustomer = customer;
    const box = document.getElementById('scanAlertBox');
    if (!customer) {
      box.classList.add('hidden');
      return;
    }
    const req = Number(state.settings.stampsRequired) || 8;
    const ready = customer.stamps >= req || (customer.bankedRewards || 0) > 0;
    box.classList.remove('hidden');
    box.classList.toggle('is-reward', ready);

    document.getElementById('scanAlertTitle').textContent = ready
      ? 'اكتملت الأختام، المكافأة جاهزة'
      : extra.isNewCustomer
        ? 'بطاقة جديدة مع الختم الأول'
        : `أُضيف الختم${customer.name ? ` لـ ${customer.name}` : ''}`;

    document.getElementById('scanAlertMeta').innerHTML = renderStampRow(Math.min(customer.stamps, req), req);
    document.getElementById('quickNameInput').value = customer.name || '';
    document.getElementById('quickPhoneInput').value = customer.phone || '';
    document.getElementById('quickWhatsappBtn').href = buildWhatsAppUrl(customer);
    document.getElementById('quickRedeemBtn').classList.toggle('hidden', !ready);
  }

  // The phone holds only the latest cards. Searching and filtering also ask the server, which knows them all.
  let searchTimer = null;
  let searchSeq = 0;
  function searchServer() {
    clearTimeout(searchTimer);
    const q = document.getElementById('custSearchInput').value.trim();
    const filter = state.filter === 'all' ? '' : state.filter;
    if (!q && !filter) return;
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      try {
        const res = await api(`/api/customers?${new URLSearchParams({ q, filter })}`);
        if (seq !== searchSeq) return;
        res.customers.forEach(upsertCustomer);
        renderCustomersList();
      } catch (err) { showToast(err.message); }
    }, 250);
  }

  // Someone else changed this card first: show its real balance along with the message.
  function showActionError(err) {
    if (err.customer) {
      upsertCustomer(err.customer);
      if (state.lastScannedCustomer && state.lastScannedCustomer.id === err.customer.id) renderScanAlert(err.customer);
      renderAll();
    }
    showToast(err.message);
  }

  function renderCustomersList() {
    const q = (document.getElementById('custSearchInput').value || '').trim().toLowerCase();
    const req = Number(state.settings.stampsRequired) || 8;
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
    const hidden = !q && state.filter === 'all' ? (state.stats.totalCustomers || 0) - list.length : 0;

    if (!list.length) {
      container.innerHTML = '<div class="list-empty">لا توجد بطاقات مطابقة</div>';
      return;
    }

    container.innerHTML = list.map((c) => {
      const ready = c.stamps >= req || (c.bankedRewards || 0) > 0;
      return `
        <article class="customer-item">
          <div class="customer-item-top">
            <div>
              <div class="customer-name${c.name ? '' : ' is-unnamed'}">${esc(c.name || 'بدون اسم')}</div>
              <div class="customer-meta"><span class="ratio">${esc(c.id)}</span>${c.phone ? `<span class="ratio">${esc(c.phone)}</span>` : ''}</div>
            </div>
            <div class="customer-stamps">
              ${ready ? '<span class="mini-badge is-reward">مكافأة جاهزة</span>' : `<strong class="ratio">${c.stamps} / ${req}</strong>`}
              ${renderDots(Math.min(c.stamps, req), req)}
            </div>
          </div>
          <div class="customer-actions">
            ${ready && can('canRedeemReward') ? `<button type="button" class="btn btn-primary btn-sm" data-action="redeem" data-id="${esc(c.id)}">صرف</button>` : ''}
            ${can('canManualStamp') ? `<button type="button" class="btn btn-soft btn-sm" data-action="stamp" data-id="${esc(c.id)}">إضافة ختم</button>` : ''}
            <span class="customer-icons">
              <a href="${esc(buildWhatsAppUrl(c))}" target="_blank" rel="noopener" class="icon-btn is-whatsapp" aria-label="إرسال البطاقة عبر واتساب" title="واتساب">${ICONS.chat}</a>
              <a href="/card?id=${encodeURIComponent(c.cardRef || c.id)}" target="_blank" rel="noopener" class="icon-btn" aria-label="عرض البطاقة" title="عرض البطاقة">${ICONS.card}</a>
              ${can('canEditCustomer') ? `<button type="button" class="icon-btn" data-action="edit" data-id="${esc(c.id)}" aria-label="تعديل" title="تعديل">${ICONS.edit}</button>` : ''}
              ${can('canDeleteCustomer') ? `<button type="button" class="icon-btn is-danger" data-action="delete" data-id="${esc(c.id)}" aria-label="حذف" title="حذف">${ICONS.trash}</button>` : ''}
            </span>
          </div>
        </article>
      `;
    }).join('') + (hidden > 0 ? `<p class="list-more">هذه آخر ${list.length} بطاقة. ابحث بالاسم أو الجوال أو الرقم للوصول إلى ${hidden} أخرى.</p>` : '');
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
      showToast('الاستاند مفتوح لمسحة واحدة');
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
    const pending = state.pendingRequests.find((r) => r.id === reqId);
    if (action === 'approve' && pending && pending.unverified &&
        !window.confirm(`هل تأكدت أن العميل هو صاحب البطاقة ${pending.existingCardId}؟ الموافقة تربط البطاقة بجواله.`)) return;
    try {
      const res = await api(`/api/stand/requests/${encodeURIComponent(reqId)}/${action}`, { method: 'POST', body: '{}' });
      state.pendingRequests = state.pendingRequests.filter((r) => r.id !== reqId);
      if (res.customer) {
        upsertCustomer(res.customer);
        state.stats = res.stats;
        renderScanAlert(res.customer);
      }
      renderAll();
      showToast(action === 'approve' ? 'تم تسجيل الختم' : 'تم رفض الطلب');
    } catch (err) { showToast(err.message); }
  });

  document.getElementById('printStandBtn').addEventListener('click', () => window.print());

  // -------------------------------------------------------------------------
  // Mobile Camera QR Scanner (Scan customer's wallet card)
  // -------------------------------------------------------------------------
  function showCameraCustomer(customer, verified = state.scannedVerified) {
    state.scannedCameraCustomer = customer;
    state.scannedVerified = verified;
    document.getElementById('scWarning').classList.toggle('hidden', verified);
    const req = Number(state.settings.stampsRequired) || 8;
    const ready = customer.stamps >= req || (customer.bankedRewards || 0) > 0;
    document.getElementById('scannedCustomerCard').classList.remove('hidden');
    document.getElementById('scName').textContent = customer.name || 'عضو عافيتوز';
    document.getElementById('scSerial').textContent = customer.id;
    document.getElementById('scMeta').innerHTML = renderStampRow(Math.min(customer.stamps, req), req);
    document.getElementById('scWhatsappBtn').href = buildWhatsAppUrl(customer);
    document.getElementById('scRedeemBtn').classList.toggle('hidden', !ready);
  }

  let lastRejectedCode = { text: '', at: 0 };

  // The server checks the card's secret key; typed serials (manual) are shown as unverified.
  async function handleScannedQrText(raw, { manual = false } = {}) {
    const text = String(raw || '').trim();
    if (!manual && text === lastRejectedCode.text && Date.now() - lastRejectedCode.at < 3000) return false;
    const match = text.match(/AF-\d+(?:-[0-9A-F]{20}(?![0-9A-Z]))?/i);
    const code = (match ? match[0] : text).toUpperCase();
    try {
      const res = await api('/api/cards/resolve', { method: 'POST', body: JSON.stringify({ code }) });
      if (!manual && !res.verified && !res.legacy) throw new Error('كود البطاقة غير صالح — اطلب من العميل فتح بطاقته الأصلية');
      if (navigator.vibrate) navigator.vibrate(100);
      stopCamera();
      upsertCustomer(res.customer);
      showCameraCustomer(res.customer, res.verified);
      document.activeElement?.blur();
      document.getElementById('scannedCustomerCard').scrollIntoView({ block: 'center', behavior: 'smooth' });
      showToast(`تم قراءة البطاقة ${res.customer.id}!`);
      return true;
    } catch (err) {
      lastRejectedCode = { text, at: Date.now() };
      showToast(err.message);
      return false;
    }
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
              if (codes.length && codes[0].rawValue && await handleScannedQrText(codes[0].rawValue)) return;
            } catch {}
          } else if (window.jsQR) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = window.jsQR(imgData.data, imgData.width, imgData.height);
            if (code && code.data && await handleScannedQrText(code.data)) return;
          }
        }
        if (!cameraStream) return;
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
    handleScannedQrText(document.getElementById('manualSerialInput').value, { manual: true });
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

  document.getElementById('scanAlertClose').addEventListener('click', () => renderScanAlert(null));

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
          body: JSON.stringify({ delta: 1, seenVisits: c.totalVisits }),
        });
        upsertCustomer(res.customer);
        state.stats = res.stats;
        if (state.lastScannedCustomer && state.lastScannedCustomer.id === id) renderScanAlert(res.customer);
        renderAll();
        showToast(`تم إضافة ختم لـ ${id}`);
      } catch (err) { showActionError(err); }
      return;
    }

    if (action === 'redeem') {
      const scanned = state.scannedCameraCustomer && state.scannedCameraCustomer.id === id;
      const caution = scanned && !state.scannedVerified ? 'تنبيه: لم يتم التحقق من هوية صاحب البطاقة.\n' : '';
      if (!window.confirm(`${caution}تأكيد صرف «${state.settings.rewardTitle || 'الوجبة المجانية'}» للعميل ${c.name || c.id}؟`)) return;
      try {
        const res = await api(`/api/customers/${encodeURIComponent(id)}/redeem`, { method: 'POST', body: JSON.stringify({ seenRedeemed: c.rewardsRedeemed }) });
        upsertCustomer(res.customer);
        state.stats = res.stats;
        if (state.lastScannedCustomer && state.lastScannedCustomer.id === id) renderScanAlert(res.customer);
        renderAll();
        showToast(`تم صرف الوجبة المجانية للعميل ${id}!`);
      } catch (err) { showActionError(err); }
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

  document.getElementById('custSearchInput').addEventListener('input', () => { renderCustomersList(); searchServer(); });
  document.querySelectorAll('.pill-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.getAttribute('data-filter');
      document.querySelectorAll('.pill-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderCustomersList();
      searchServer();
    });
  });

  // Modal
  function openModal(c = null) {
    document.getElementById('modalTitle').textContent = c ? `تعديل ${c.id}` : 'تسجيل عميل جديد';
    document.getElementById('editId').value = c ? c.id : '';
    document.getElementById('editName').value = c ? (c.name || '') : '';
    document.getElementById('editPhone').value = c ? (c.phone || '') : '';
    document.getElementById('editStamps').value = c ? (c.stamps || 0) : 1;
    document.getElementById('editStamps').dataset.shown = document.getElementById('editStamps').value;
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
    };
    const stamps = Number(document.getElementById('editStamps').value) || 0;
    if (!id || stamps !== Number(document.getElementById('editStamps').dataset.shown)) body.stamps = stamps;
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
      showToast('عميل جديد بانتظار موافقتك');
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
      showToast(`تم احتساب ختم للبطاقة ${p.customer.id} (${p.customer.stamps}/${state.settings.stampsRequired || 8})`);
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
    eventSource.addEventListener('customer_deleted', (e) => {
      const p = JSON.parse(e.data);
      state.customers = state.customers.filter((c) => c.id !== p.id);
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
    searchServer();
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
