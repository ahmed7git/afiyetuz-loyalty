(function () {
  'use strict';

  const state = {
    user: null,
    dbEngine: 'json_fallback',
    settings: {},
    standUrl: '',
    standQrSvg: '',
    standQrDataUrl: '',
    walletStatus: { apple: { ready: false }, google: { ready: false } },
    branches: [],
    staff: [],
    analytics: { stats: {}, branchPerformance: [], cashierPerformance: [] },
    auditLogs: [],
    customers: [],
  };

  let toastTimer = null;

  const VIEW_TITLES = {
    overview: 'نظرة عامة',
    branches: 'الفروع',
    staff: 'الموظفون والصلاحيات',
    audit: 'سجل العمليات',
    customers: 'العملاء',
    settings: 'الاستاند والإعدادات',
  };

  const ROLE_LABELS = {
    admin: 'مدير عام',
    branch_manager: 'مدير فرع',
    cashier: 'كاشير',
  };

  const ACTION_LABELS = {
    stand_approved: 'اعتماد مسح استاند',
    stand_stamp: 'مسح استاند تلقائي',
    manual_stamp: 'ختم يدوي',
    undo_stamp: 'تراجع عن ختم',
    redeem: 'صرف وجبة مجانية',
    stand_rejected: 'رفض محاولة مسح',
    edit_customer: 'تعديل بيانات عميل',
    delete_customer: 'حذف بطاقة عميل',
    create_branch: 'إضافة فرع',
    update_branch: 'تعديل فرع',
    delete_branch: 'حذف فرع',
    create_staff: 'إضافة كاشير',
    update_staff: 'تعديل صلاحيات كاشير',
    delete_staff: 'حذف كاشير',
    update_settings: 'تحديث الإعدادات',
    download_backup: 'تنزيل نسخة احتياطية',
    send_offer: 'إرسال عرض للعملاء',
    login: 'تسجيل دخول',
  };

  function esc(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), Math.max(3400, String(msg).length * 90));
  }

  function formatTime(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString('ar-SA', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    } catch { return String(iso); }
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json();
    if (res.status === 401) { showAuth(); throw new Error(data.message || 'الرجاء تسجيل الدخول'); }
    if (!res.ok) throw Object.assign(new Error(data.message || 'حدث خطأ'), { customer: data.customer });
    return data;
  }

  function showAuth(msg = '') {
    document.getElementById('adminShell').classList.add('hidden');
    document.getElementById('authGate').classList.remove('hidden');
    const err = document.getElementById('loginError');
    if (msg) { err.textContent = msg; err.classList.remove('hidden'); }
    else err.classList.add('hidden');
  }

  function showShell() {
    document.getElementById('authGate').classList.add('hidden');
    document.getElementById('adminShell').classList.remove('hidden');
  }

  // Navigation
  document.querySelectorAll('.sidebar [data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.getAttribute('data-view');
      document.querySelectorAll('.sidebar [data-view]').forEach((b) => b.classList.toggle('is-active', b.getAttribute('data-view') === target));
      document.querySelectorAll('.admin-view').forEach((v) => v.classList.toggle('is-active', v.id === `view-${target}`));
      document.getElementById('viewTitle').textContent = VIEW_TITLES[target] || 'لوحة الإدارة';
      window.scrollTo(0, 0);
    });
  });

  // Modals
  document.querySelectorAll('[data-close]').forEach((b) => {
    b.addEventListener('click', () => document.getElementById(b.getAttribute('data-close')).classList.add('hidden'));
  });
  document.querySelectorAll('.modal-backdrop').forEach((m) => {
    m.addEventListener('click', (e) => { if (e.target === m) m.classList.add('hidden'); });
  });

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  function renderHeaderAndKpis() {
    const u = state.user || {};
    const s = state.settings || {};
    const st = (state.analytics && state.analytics.stats) || {};
    const isAdmin = u.role === 'admin';

    document.getElementById('sideRestName').textContent = u.fullName || 'لوحة الإدارة';
    document.getElementById('sideUserBadge').textContent = ROLE_LABELS[u.role] || u.role || '';

    // Hide admin-only buttons for branch_manager
    document.getElementById('addBranchBtn').classList.toggle('hidden', !isAdmin);
    document.getElementById('syncWalletLocsBtn').classList.toggle('hidden', !isAdmin);
    document.getElementById('addStaffBtn').classList.toggle('hidden', !isAdmin);

    const dbChip = document.getElementById('dbEngineChip');
    dbChip.textContent = state.dbEngine === 'mysql' ? 'MySQL متصل' : 'تخزين محلي';
    dbChip.className = `chip ${state.dbEngine === 'mysql' ? 'is-ok' : 'is-warn'}`;

    const dailyChip = document.getElementById('dailyRuleChip');
    dailyChip.textContent = s.oncePerDay ? 'ختم واحد يومياً' : 'أختام بلا حد يومي';
    dailyChip.className = `chip ${s.oncePerDay ? 'is-ok' : 'is-warn'}`;

    const gChip = document.getElementById('googleWalletChip');
    gChip.textContent = state.walletStatus.google.ready ? 'Google Wallet' : 'Google Wallet غير مفعّل';
    gChip.className = `chip ${state.walletStatus.google.ready ? 'is-ok' : ''}`;

    const aChip = document.getElementById('appleWalletChip');
    aChip.textContent = !state.walletStatus.apple.ready
      ? 'Apple Wallet غير مفعّل'
      : state.walletStatus.apple.mode === 'walletwallet'
        ? 'Apple Wallet عبر WalletWallet'
        : 'Apple Wallet';
    aChip.className = `chip ${state.walletStatus.apple.ready ? 'is-ok' : ''}`;

    document.getElementById('kpiToday').textContent = String(st.stampsToday || 0);
    document.getElementById('kpiTodayScope').textContent = u.role === 'branch_manager' ? (u.branchName || 'فرعك') : 'في جميع الفروع';
    document.getElementById('kpiCustomers').textContent = String(st.totalCustomers || 0);
    document.getElementById('kpiReady').textContent = String(st.readyForReward || 0);
    document.getElementById('kpiRedeemed').textContent = String(st.totalRewardsRedeemed || 0);
  }

  function renderOverviewTables() {
    const bp = (state.analytics && state.analytics.branchPerformance) || [];
    document.getElementById('branchPerfBody').innerHTML = bp.length
      ? bp.map((b) => `
          <tr>
            <td class="cell-main"><strong>${esc(b.name)}</strong>${b.city ? `<span class="cell-sub">${esc(b.city)}</span>` : ''}</td>
            <td data-label="الكاشيرات" class="tabular">${b.activeCashiers}</td>
            <td data-label="أختام اليوم" class="tabular ${b.stampsToday ? 'is-key' : 'is-zero'}">${b.stampsToday}</td>
            <td data-label="كل الأختام" class="tabular">${b.totalStamps}</td>
            <td data-label="مصروفة" class="tabular">${b.totalRedeemed}</td>
            <td class="cell-status"><span class="chip ${b.isActive ? 'is-ok' : 'is-danger'}">${b.isActive ? 'نشط' : 'متوقف'}</span></td>
          </tr>
        `).join('')
      : '<tr><td colspan="6" class="is-empty">لا توجد فروع بعد</td></tr>';

    const cp = (state.analytics && state.analytics.cashierPerformance) || [];
    document.getElementById('cashierPerfBody').innerHTML = cp.length
      ? cp.map((c) => `
          <tr>
            <td class="cell-main"><strong>${esc(c.fullName)}</strong><span class="cell-sub only-narrow-inline">${ROLE_LABELS[c.role] || esc(c.role)}، ${esc(c.branchName || 'جميع الفروع')}</span></td>
            <td class="only-wide-cell">${esc(c.branchName || 'جميع الفروع')}</td>
            <td class="only-wide-cell">${ROLE_LABELS[c.role] || esc(c.role)}</td>
            <td data-label="أختام اليوم" class="tabular ${c.stampsToday ? 'is-key' : 'is-zero'}">${c.stampsToday}</td>
            <td data-label="مسح معتمد" class="tabular">${c.approvedScans}</td>
            <td data-label="ختم يدوي" class="tabular">${c.manualStamps > 0 ? `<span class="chip is-warn">${c.manualStamps}</span>` : '0'}</td>
            <td data-label="صرف وجبة" class="tabular">${c.rewardsRedeemed}</td>
            <td class="cell-status is-time nowrap">${formatTime(c.lastActionAt || c.lastLoginAt)}</td>
          </tr>
        `).join('')
      : '<tr><td colspan="8" class="is-empty">لا يوجد كاشيرات بعد</td></tr>';
  }

  function renderBranches() {
    const grid = document.getElementById('branchesGrid');
    const isAdmin = state.user && state.user.role === 'admin';
    if (!state.branches.length) {
      grid.innerHTML = '<p class="panel-sub">لم يتم إضافة فروع بعد.</p>';
      return;
    }
    grid.innerHTML = state.branches.map((b) => {
      const hasGps = b.latitude !== null && b.longitude !== null;
      return `
        <article class="branch-card">
          <div class="branch-head">
            <div>
              <h3 class="branch-name">${esc(b.name)}</h3>
              <div class="branch-meta">${esc([b.city, b.address].filter(Boolean).join(' · ') || 'بدون عنوان مسجل')}</div>
            </div>
            <span class="chip ${b.isActive ? 'is-ok' : 'is-danger'}">${b.isActive ? 'مفعّل' : 'موقوف'}</span>
          </div>
          <dl class="branch-facts">
            <div>
              <dt>الموقع</dt>
              <dd>${hasGps ? `<a href="https://maps.google.com/?q=${b.latitude},${b.longitude}" target="_blank" rel="noopener">عرض على الخريطة</a>` : '<span class="is-missing">غير محدد، لن تصل إشعارات القرب</span>'}</dd>
            </div>
            <div>
              <dt>رسالة الإشعار</dt>
              <dd>${esc(b.proximityMessage || '—')}</dd>
            </div>
          </dl>
          ${isAdmin ? `
            <div class="branch-actions">
              <button type="button" class="btn btn-quiet btn-sm" data-edit-branch="${b.id}">تعديل</button>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-del-branch="${b.id}">حذف</button>
            </div>
          ` : ''}
        </article>
      `;
    }).join('');
  }

  function renderStaff() {
    const isAdmin = state.user && state.user.role === 'admin';
    const tbody = document.getElementById('staffTableBody');
    const permNames = {
      canApproveScan: 'اعتماد مسح',
      canManualStamp: 'ختم يدوي',
      canRedeemReward: 'صرف مكافأة',
      canEditCustomer: 'تعديل عميل',
      canDeleteCustomer: 'حذف عميل',
      canExportCsv: 'تصدير CSV',
    };

    tbody.innerHTML = state.staff.map((u) => {
      const pTags = u.role === 'admin'
        ? '<span class="chip is-ok">كامل الصلاحيات</span>'
        : Object.entries(permNames)
            .filter(([k]) => u.permissions && u.permissions[k])
            .map(([, label]) => `<span class="chip">${label}</span>`)
            .join('') || '<span style="color:var(--ink-muted);">بدون صلاحيات</span>';

      return `
        <tr>
          <td class="cell-main"><strong>${esc(u.fullName)}</strong><span class="cell-sub only-narrow-inline">${ROLE_LABELS[u.role] || esc(u.role)}، ${esc(u.branchName || 'جميع الفروع')}</span></td>
          <td data-label="اسم الدخول"><span class="ratio">${esc(u.username)}</span></td>
          <td class="only-wide-cell">${ROLE_LABELS[u.role] || esc(u.role)}</td>
          <td class="only-wide-cell">${esc(u.branchName || 'جميع الفروع')}</td>
          <td data-label="الصلاحيات"><div class="chip-set">${pTags}</div></td>
          <td class="cell-status"><span class="chip ${u.isActive ? 'is-ok' : 'is-danger'}">${u.isActive ? 'نشط' : 'موقوف'}</span></td>
          <td class="cell-actions">
            ${isAdmin ? `
              <div class="row-actions">
                <button type="button" class="btn btn-quiet btn-sm" data-edit-staff="${u.id}">تعديل</button>
                ${u.id !== state.user.id ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-del-staff="${u.id}">حذف</button>` : ''}
              </div>
            ` : '—'}
          </td>
        </tr>
      `;
    }).join('');
  }

  function renderAuditLogs(logs = state.auditLogs) {
    const tbody = document.getElementById('auditTableBody');
    if (!logs.length) {
      tbody.innerHTML = '<tr><td colspan="6" class="is-empty">لا توجد عمليات مسجلة مطابقة</td></tr>';
      return;
    }
    tbody.innerHTML = logs.map((l) => {
      const chipCls = l.action === 'redeem' ? 'is-ok'
        : (l.action === 'manual_stamp' || l.action === 'delete_customer' || l.action === 'stand_rejected') ? 'is-warn'
        : '';
      return `
        <tr>
          <td class="cell-status is-time nowrap">${formatTime(l.createdAt)}</td>
          <td class="cell-main"><span class="chip ${chipCls}">${ACTION_LABELS[l.action] || esc(l.action)}</span></td>
          <td data-label="الموظف">${esc(l.actorName || '—')}</td>
          <td data-label="الفرع">${esc(l.branchName || '—')}</td>
          <td data-label="البطاقة" class="${l.customerId ? '' : 'is-blank'}">${l.customerId ? `<span class="ratio">${esc(l.customerId)}</span>` : '—'}</td>
          <td data-label="الأختام بعدها" class="tabular ${l.customerId ? '' : 'is-blank'}">${l.stampsAfter !== null && l.stampsAfter !== undefined ? l.stampsAfter : '—'}</td>
        </tr>
      `;
    }).join('');
  }

  // The page holds only the latest cards; a search also asks the server, which knows them all.
  let searchTimer = null;
  let searchSeq = 0;
  function searchServer() {
    clearTimeout(searchTimer);
    const q = document.getElementById('adminCustSearch').value.trim();
    if (!q) return;
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq;
      try {
        const res = await api(`/api/customers?${new URLSearchParams({ q })}`);
        if (seq !== searchSeq) return;
        const found = new Map(res.customers.map((c) => [c.id, c]));
        state.customers = [...state.customers.filter((c) => !found.has(c.id)), ...res.customers]
          .sort((x, y) => String(y.lastVisitAt || '').localeCompare(String(x.lastVisitAt || '')));
        renderCustomers();
      } catch (err) { showToast(err.message); }
    }, 250);
  }

  function renderCustomers() {
    const q = (document.getElementById('adminCustSearch').value || '').trim().toLowerCase();
    const req = Number(state.settings.stampsRequired) || 8;
    const rows = state.customers.filter((c) => {
      if (!q) return true;
      return c.id.toLowerCase().includes(q) || (c.name || '').toLowerCase().includes(q) || (c.phone || '').toLowerCase().includes(q);
    });
    const total = (state.analytics.stats && state.analytics.stats.totalCustomers) || 0;
    const more = document.getElementById('customersMore');
    more.textContent = !q && total > rows.length ? `هذه آخر ${rows.length} بطاقة من ${total}. ابحث للوصول إلى البقية.` : '';
    const tbody = document.getElementById('adminCustomersBody');
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="is-empty">لا يوجد عملاء مطابقون</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map((c) => {
      const ready = c.stamps >= req || (c.bankedRewards || 0) > 0;
      return `
        <tr>
          <td class="cell-main"><strong>${esc(c.name || 'بدون اسم')}</strong><span class="cell-sub"><span class="ratio">${esc(c.id)}</span></span></td>
          <td data-label="الجوال">${c.phone ? `<span class="ratio">${esc(c.phone)}</span>` : '—'}</td>
          <td class="cell-status">${ready ? '<span class="chip is-reward">مكافأة جاهزة</span>' : `<strong class="ratio">${c.stamps} / ${req}</strong>`}</td>
          <td data-label="الزيارات" class="tabular">${c.totalVisits || 0}</td>
          <td data-label="مصروفة" class="tabular">${c.rewardsRedeemed || 0}</td>
          <td class="only-wide-cell nowrap">${esc(c.deviceHint || 'جوال')}</td>
          <td class="cell-actions">
            <div class="row-actions">
              <button type="button" class="btn btn-soft btn-sm" data-cust-action="stamp" data-id="${esc(c.id)}">ختم</button>
              ${ready ? `<button type="button" class="btn btn-primary btn-sm" data-cust-action="redeem" data-id="${esc(c.id)}">صرف</button>` : ''}
              <a href="/card?id=${encodeURIComponent(c.cardRef || c.id)}" target="_blank" rel="noopener" class="btn btn-quiet btn-sm">البطاقة</a>
              ${state.user.role === 'admin' ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-cust-action="delete" data-id="${esc(c.id)}">حذف</button>` : ''}
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  function populateFiltersAndSettings() {
    const s = state.settings;
    document.getElementById('sRestName').value = s.restaurantName || 'عافيتوز';
    document.getElementById('sStampsReq').value = s.stampsRequired || 8;
    document.getElementById('sRewardTitle').value = s.rewardTitle || 'الوجبة التاسعة مجاناً';
    document.getElementById('sStandMode').value = s.standMode || 'secure';
    document.getElementById('sArmSec').value = s.standArmSeconds || 90;
    document.getElementById('sOncePerDay').checked = s.oncePerDay !== false;
    document.getElementById('sReminderDays').value = s.reminderDays ?? 30;

    document.getElementById('posterName').textContent = `بطاقة ولاء مطعم ${s.restaurantName || 'عافيتوز'}`;
    document.getElementById('posterOffer').textContent = `اجمع ${s.stampsRequired || 8} أختام\n${s.rewardTitle || 'الوجبة التاسعة مجاناً'}`;
    const standBranch = document.getElementById('standBranch');
    const chosen = standBranch.value || String(state.user.branchId || '');
    const isAdmin = state.user.role === 'admin';
    standBranch.innerHTML = state.branches
      .filter((b) => b.isActive && (isAdmin || !state.user.branchId || b.id === state.user.branchId))
      .map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('')
      + (isAdmin || !state.user.branchId ? '<option value="">كود عام لكل الفروع</option>' : '');
    standBranch.value = chosen;
    if (standBranch.selectedIndex < 0) standBranch.value = '';
    loadStandCode();

    document.getElementById('offerSection').classList.toggle('hidden', !isAdmin);
    if (isAdmin) loadOfferReach();
    document.getElementById('weeklySection').classList.toggle('hidden', !isAdmin);
    const wHour = document.getElementById('wHour');
    if (!wHour.options.length) {
      for (let h = 8; h <= 21; h++) wHour.add(new Option(`${h % 12 || 12} ${h < 12 ? 'صباحاً' : h < 15 ? 'ظهراً' : h < 18 ? 'عصراً' : 'مساءً'}`, h));
    }
    document.getElementById('wOn').checked = Boolean(s.weeklyOn);
    document.getElementById('wDay').value = s.weeklyDay ?? 4;
    wHour.value = s.weeklyHour ?? 12;
    document.getElementById('wTitle').value = s.weeklyTitle || '';
    document.getElementById('wBody').value = s.weeklyBody || '';
    showWeeklyPreview();
    document.getElementById('backupSection').classList.toggle('hidden', !isAdmin);
    document.getElementById('backupLast').textContent = state.backup
      ? `آخر نسخة تلقائية: ${formatTime(state.backup.createdAt)}. تُحفظ نسخة كل يوم، ويبقى آخر 14 يوماً.`
      : 'لم تُحفظ نسخة تلقائية بعد. تُحفظ الأولى خلال دقائق من تشغيل النظام.';

    const branchOpts = '<option value="">كل الفروع</option>' + state.branches.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
    document.getElementById('auditBranchFilter').innerHTML = branchOpts;
    document.getElementById('stBranch').innerHTML = '<option value="">جميع الفروع</option>' + state.branches.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('');

    document.getElementById('auditActorFilter').innerHTML =
      '<option value="">كل الكاشيرات</option>' + state.staff.map((u) => `<option value="${u.id}">${esc(u.fullName)} (@${esc(u.username)})</option>`).join('');
  }

  function showWeeklyPreview() {
    document.getElementById('wPreviewTitle').textContent = document.getElementById('wTitle').value;
    document.getElementById('wPreviewBody').textContent = document.getElementById('wBody').value.replaceAll('{الباقي}', '3 أختام');
  }
  document.getElementById('wTitle').addEventListener('input', showWeeklyPreview);
  document.getElementById('wBody').addEventListener('input', showWeeklyPreview);

  document.getElementById('weeklyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const day = document.getElementById('wDay');
    const hour = document.getElementById('wHour');
    const on = document.getElementById('wOn').checked;
    try {
      const res = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          weeklyOn: on,
          weeklyDay: Number(day.value),
          weeklyHour: Number(hour.value),
          weeklyTitle: document.getElementById('wTitle').value,
          weeklyBody: document.getElementById('wBody').value,
        }),
      });
      state.settings = res.settings;
      showToast(on
        ? `ستُرسل كل ${day.selectedOptions[0].text} الساعة ${hour.selectedOptions[0].text}${res.settings.weeklyLastSent && res.settings.weeklyLastSent === new Date(Date.now() + res.settings.timezoneOffsetHours * 3600000).toISOString().slice(0, 10) ? '، ابتداءً من الأسبوع القادم' : ''}`
        : 'حُفظت الرسالة وهي متوقفة');
    } catch (err) { showToast(err.message); }
  });

  let reachable = 0;
  async function loadOfferReach() {
    try {
      reachable = (await api('/api/admin/messages')).reachable;
    } catch { return; }
    document.getElementById('offerReach').textContent = reachable
      ? `تصل إلى من فعّل الإشعارات أو أضاف البطاقة إلى Google Wallet. عددهم الآن: ${reachable}.`
      : 'لا يوجد عملاء فعّلوا الإشعارات أو أضافوا البطاقة إلى Google Wallet بعد.';
    document.getElementById('offerBtn').disabled = !reachable;
  }

  document.getElementById('offerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('offerTitle').value.trim();
    const body = document.getElementById('offerBody').value.trim();
    if (!window.confirm(`إرسال هذه الرسالة إلى ${reachable} من العملاء؟ لا يمكن التراجع بعد الإرسال.\n\n${title}\n${body}`)) return;
    const btn = document.getElementById('offerBtn');
    btn.disabled = true;
    try {
      const res = await api('/api/admin/messages', { method: 'POST', body: JSON.stringify({ title, body }) });
      e.target.reset();
      showToast(`بدأ إرسال العرض إلى ${res.customers} من العملاء`);
    } catch (err) { showToast(err.message); }
    btn.disabled = false;
  });

  // Each branch has its own printed code, so a scan can only use that branch's stand.
  async function loadStandCode() {
    const branchId = document.getElementById('standBranch').value;
    document.getElementById('standBranchHint').textContent = branchId
      ? 'اطبعه وضعه في هذا الفرع فقط.'
      : 'لا يحدد الفرع، لذلك يحتاج كل ختم إلى موافقة الكاشير. الأفضل كود لكل فرع.';
    try {
      const qr = await api(`/api/admin/stand-qr?${new URLSearchParams({ branchId })}`);
      if (document.getElementById('standBranch').value !== branchId) return;
      document.getElementById('posterQrBox').innerHTML = qr.standQrSvg;
      const link = document.getElementById('downloadQrBtn');
      link.href = qr.standQrDataUrl;
      link.download = `afiyetuz-stand-${branchId ? `branch-${branchId}` : 'all'}.png`;
    } catch (err) { showToast(err.message); }
  }
  document.getElementById('standBranch').addEventListener('change', loadStandCode);

  function renderAll() {
    renderHeaderAndKpis();
    renderOverviewTables();
    renderBranches();
    renderStaff();
    renderAuditLogs();
    renderCustomers();
    populateFiltersAndSettings();
  }

  async function loadOverview() {
    const data = await api('/api/admin/overview');
    Object.assign(state, data);
    renderAll();
    searchServer();
  }

  // -------------------------------------------------------------------------
  // Auth Handlers
  // -------------------------------------------------------------------------
  document.getElementById('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = document.getElementById('loginError');
    err.classList.add('hidden');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('loginUsername').value,
          pin: document.getElementById('loginPin').value,
          newPin: document.getElementById('loginNewPin').value,
        }),
      });
      const data = await res.json();
      if (data.code === 'PIN_CHANGE_REQUIRED') {
        document.getElementById('loginNewPinField').classList.remove('hidden');
        document.getElementById('loginNewPin').required = true;
        document.getElementById('loginNewPin').focus();
      }
      if (!res.ok || !data.ok) {
        err.textContent = data.message || 'بيانات الدخول غير صحيحة';
        err.classList.remove('hidden');
        return;
      }
      if (data.user.role !== 'admin' && data.user.role !== 'branch_manager') {
        err.textContent = 'هذا الحساب كاشير — يرجى الدخول من شاشة الكاشير بالأسفل.';
        err.classList.remove('hidden');
        return;
      }
      const newPinInput = document.getElementById('loginNewPin');
      newPinInput.value = '';
      newPinInput.required = false;
      document.getElementById('loginPin').value = '';
      document.getElementById('loginNewPinField').classList.add('hidden');
      showShell();
      await loadOverview();
    } catch {
      err.textContent = 'تعذّر الاتصال بالخادم';
      err.classList.remove('hidden');
    }
  });

  document.getElementById('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    showAuth();
  });

  document.getElementById('refreshOverviewBtn').addEventListener('click', async () => {
    await loadOverview();
    showToast('تم تحديث البيانات الحية');
  });

  // -------------------------------------------------------------------------
  // Branch Management + Smart Google Maps URL Extractor
  // -------------------------------------------------------------------------
  function openBranchModal(b = null) {
    document.getElementById('branchModalTitle').textContent = b ? `تعديل ${b.name}` : 'إضافة فرع جديد';
    document.getElementById('bId').value = b ? b.id : '';
    document.getElementById('bName').value = b ? b.name : '';
    document.getElementById('bCity').value = b ? (b.city || '') : '';
    document.getElementById('bAddress').value = b ? (b.address || '') : '';
    document.getElementById('bMapsPaste').value = '';
    document.getElementById('bLat').value = b && b.latitude !== null ? b.latitude : '';
    document.getElementById('bLng').value = b && b.longitude !== null ? b.longitude : '';
    document.getElementById('bProxMsg').value = b ? (b.proximityMessage || '') : '';
    document.getElementById('bActive').checked = b ? b.isActive : true;
    document.getElementById('branchModal').classList.remove('hidden');
  }

  document.getElementById('addBranchBtn').addEventListener('click', () => openBranchModal(null));

  document.getElementById('parseMapsBtn').addEventListener('click', () => {
    const raw = document.getElementById('bMapsPaste').value.trim();
    const m = raw.match(/(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})/);
    if (!m) {
      showToast('لم يتم العثور على إحداثيات في الرابط — الصق رابط Google Maps يحتوي على خطوط الطول والعرض');
      return;
    }
    document.getElementById('bLat').value = m[1];
    document.getElementById('bLng').value = m[2];
    showToast(`تم استخراج الموقع: ${m[1]}, ${m[2]}`);
  });

  document.getElementById('branchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('bId').value;
    const payload = {
      name: document.getElementById('bName').value,
      city: document.getElementById('bCity').value,
      address: document.getElementById('bAddress').value,
      latitude: document.getElementById('bLat').value,
      longitude: document.getElementById('bLng').value,
      proximityMessage: document.getElementById('bProxMsg').value,
      isActive: document.getElementById('bActive').checked,
    };
    try {
      if (id) await api(`/api/admin/branches/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      else await api('/api/admin/branches', { method: 'POST', body: JSON.stringify(payload) });
      document.getElementById('branchModal').classList.add('hidden');
      await loadOverview();
      showToast('تم حفظ الفرع ومزامنة مواقع إشعارات المحفظة');
    } catch (err) { showToast(err.message); }
  });

  document.getElementById('branchesGrid').addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-branch]');
    if (editBtn) {
      const b = state.branches.find((x) => x.id === Number(editBtn.getAttribute('data-edit-branch')));
      if (b) openBranchModal(b);
      return;
    }
    const delBtn = e.target.closest('[data-del-branch]');
    if (delBtn) {
      const bid = Number(delBtn.getAttribute('data-del-branch'));
      if (!window.confirm('هل أنت متأكد من حذف هذا الفرع؟')) return;
      try {
        await api(`/api/admin/branches/${bid}`, { method: 'DELETE' });
        await loadOverview();
        showToast('تم حذف الفرع');
      } catch (err) { showToast(err.message); }
    }
  });

  document.getElementById('syncWalletLocsBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/admin/sync-wallet-locations', { method: 'POST', body: '{}' });
      const google = res.googleSynced
        ? `بدأ تحديث بطاقات Google Wallet. فروع التنبيه عند القرب: ${res.googleBranches}`
        : state.walletStatus.google.ready ? `رفضت Google التحديث: ${res.googleError || 'راجع سجل السيرفر'}` : 'Google Wallet غير مفعّل';
      showToast(res.appleSent ? `${google}. أُرسل التحديث إلى ${res.appleSent} جهاز آيفون` : google);
    } catch (err) { showToast(err.message); }
  });

  // -------------------------------------------------------------------------
  // Staff & Granular RBAC Management
  // -------------------------------------------------------------------------
  function openStaffModal(u = null) {
    document.getElementById('staffModalTitle').textContent = u ? `تعديل ${u.fullName}` : 'إضافة كاشير / مدير جديد';
    document.getElementById('stId').value = u ? u.id : '';
    document.getElementById('stFullName').value = u ? u.fullName : '';
    const uInp = document.getElementById('stUsername');
    uInp.value = u ? u.username : '';
    uInp.disabled = Boolean(u);
    document.getElementById('stRole').value = u ? u.role : 'cashier';
    document.getElementById('stBranch').value = u && u.branchId ? String(u.branchId) : '';
    document.getElementById('stPin').value = '';
    document.getElementById('stPin').required = !u;
    const p = (u && u.permissions) || { canApproveScan: true, canManualStamp: false, canRedeemReward: true, canEditCustomer: true, canDeleteCustomer: false, canExportCsv: false };
    document.getElementById('pApproveScan').checked = Boolean(p.canApproveScan);
    document.getElementById('pManualStamp').checked = Boolean(p.canManualStamp);
    document.getElementById('pRedeemReward').checked = Boolean(p.canRedeemReward);
    document.getElementById('pEditCustomer').checked = Boolean(p.canEditCustomer);
    document.getElementById('pDeleteCustomer').checked = Boolean(p.canDeleteCustomer);
    document.getElementById('pExportCsv').checked = Boolean(p.canExportCsv);
    document.getElementById('stActive').checked = u ? u.isActive : true;
    document.getElementById('staffModal').classList.remove('hidden');
  }

  document.getElementById('addStaffBtn').addEventListener('click', () => openStaffModal(null));

  document.getElementById('staffForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('stId').value;
    const payload = {
      fullName: document.getElementById('stFullName').value,
      username: document.getElementById('stUsername').value,
      role: document.getElementById('stRole').value,
      branchId: document.getElementById('stBranch').value || null,
      pin: document.getElementById('stPin').value,
      isActive: document.getElementById('stActive').checked,
      permissions: {
        canApproveScan: document.getElementById('pApproveScan').checked,
        canManualStamp: document.getElementById('pManualStamp').checked,
        canRedeemReward: document.getElementById('pRedeemReward').checked,
        canEditCustomer: document.getElementById('pEditCustomer').checked,
        canDeleteCustomer: document.getElementById('pDeleteCustomer').checked,
        canExportCsv: document.getElementById('pExportCsv').checked,
      },
    };
    try {
      if (id) await api(`/api/admin/staff/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      else await api('/api/admin/staff', { method: 'POST', body: JSON.stringify(payload) });
      document.getElementById('staffModal').classList.add('hidden');
      await loadOverview();
      showToast('تم حفظ بيانات وصلاحيات الموظف بنجاح');
    } catch (err) { showToast(err.message); }
  });

  document.getElementById('staffTableBody').addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-staff]');
    if (editBtn) {
      const u = state.staff.find((x) => x.id === Number(editBtn.getAttribute('data-edit-staff')));
      if (u) openStaffModal(u);
      return;
    }
    const delBtn = e.target.closest('[data-del-staff]');
    if (delBtn) {
      if (!window.confirm('هل أنت متأكد من حذف هذا الموظف نهائياً؟')) return;
      try {
        await api(`/api/admin/staff/${delBtn.getAttribute('data-del-staff')}`, { method: 'DELETE' });
        await loadOverview();
        showToast('تم حذف الموظف');
      } catch (err) { showToast(err.message); }
    }
  });

  // -------------------------------------------------------------------------
  // Audit Filter, Customers, Settings & Print
  // -------------------------------------------------------------------------
  async function applyAuditFilter() {
    const q = new URLSearchParams();
    const b = document.getElementById('auditBranchFilter').value;
    const a = document.getElementById('auditActorFilter').value;
    const act = document.getElementById('auditActionFilter').value;
    if (b) q.set('branchId', b);
    if (a) q.set('actorUserId', a);
    if (act) q.set('action', act);
    try {
      const res = await api('/api/admin/audit?' + q.toString());
      renderAuditLogs(res.auditLogs || []);
    } catch (err) { showToast(err.message); }
  }
  ['auditBranchFilter', 'auditActorFilter', 'auditActionFilter'].forEach((id) => {
    document.getElementById(id).addEventListener('change', applyAuditFilter);
  });

  document.getElementById('adminCustSearch').addEventListener('input', () => { renderCustomers(); searchServer(); });
  document.getElementById('adminCustomersBody').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-cust-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-cust-action');
    const id = btn.getAttribute('data-id');
    const card = state.customers.find((c) => c.id === id) || {};
    try {
      if (action === 'stamp') {
        await api(`/api/customers/${encodeURIComponent(id)}/stamp`, { method: 'POST', body: JSON.stringify({ delta: 1, seenVisits: card.totalVisits }) });
        showToast(`تمت إضافة ختم يدوي لـ ${id}`);
      } else if (action === 'redeem') {
        if (!window.confirm(`صرف المكافأة للبطاقة ${id}؟`)) return;
        await api(`/api/customers/${encodeURIComponent(id)}/redeem`, { method: 'POST', body: JSON.stringify({ seenRedeemed: card.rewardsRedeemed }) });
        showToast(`تم صرف المكافأة للبطاقة ${id}`);
      } else if (action === 'delete') {
        if (!window.confirm(`حذف البطاقة ${id} نهائياً؟`)) return;
        await api(`/api/customers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        showToast(`تم حذف ${id}`);
      }
      await loadOverview();
    } catch (err) {
      showToast(err.message);
      if (err.customer) await loadOverview().catch(() => {});
    }
  });

  document.getElementById('adminSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          restaurantName: document.getElementById('sRestName').value,
          stampsRequired: Number(document.getElementById('sStampsReq').value),
          rewardTitle: document.getElementById('sRewardTitle').value,
          standMode: document.getElementById('sStandMode').value,
          standArmSeconds: Number(document.getElementById('sArmSec').value),
          oncePerDay: document.getElementById('sOncePerDay').checked,
          reminderDays: Number(document.getElementById('sReminderDays').value),
        }),
      });
      await loadOverview();
      showToast('تم حفظ الإعدادات الموحدة لجميع الفروع');
    } catch (err) { showToast(err.message); }
  });

  document.getElementById('printStandBtn').addEventListener('click', () => window.print());

  // Init
  (async function init() {
    try {
      const r = await fetch('/api/auth/status');
      const d = await r.json();
      if (d.authenticated && d.user && (d.user.role === 'admin' || d.user.role === 'branch_manager')) {
        showShell();
        await loadOverview();
      } else {
        showAuth();
      }
    } catch {
      showAuth();
    }
  })();
})();
