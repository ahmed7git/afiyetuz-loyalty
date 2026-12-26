(function () {
  'use strict';

  const STORAGE_ID = 'afiyetuz_card_id';
  const STORAGE_SNAP = 'afiyetuz_card_snapshot';
  const INSTALL_SEEN = 'afiyetuz_install_seen';
  const NOTIFY_OFF = 'afiyetuz_notify_off';
  const params = new URLSearchParams(window.location.search);

  let cardData = null;
  let deferredPrompt = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
  });

  window.addEventListener('appinstalled', () => {
    try { localStorage.setItem(INSTALL_SEEN, '1'); } catch {}
    document.body.classList.remove('has-docked-action');
    document.getElementById('installHomeBtn').classList.add('hidden');
    const askNotify = document.getElementById('notifyBtn').dataset.state === 'off';
    showBanner(askNotify ? 'أضفنا بطاقتك إلى الشاشة. بقي أن تفعّل الإشعارات.' : 'تمت إضافة بطاقتك إلى الشاشة الرئيسية.', 'success');
    if (askNotify) document.getElementById('notifyCard').scrollIntoView({ block: 'center', behavior: 'smooth' });
  });

  // Register Offline Service Worker when served over HTTPS or localhost
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  function buildWhatsAppSelfUrl(customer, settings) {
    const req = Math.max(1, Number(settings.stampsRequired) || 8);
    const stamps = Math.max(0, Number(customer.stamps) || 0);
    const cardUrl = `${window.location.origin}/card?id=${encodeURIComponent(customer.cardRef || customer.id)}`;
    const rest = settings.restaurantName || 'عافيتوز';
    const reward = settings.rewardTitle || 'الوجبة التاسعة مجاناً';
    const msg = stamps >= req
      ? `بطاقة ولاء مطعم ${rest}\nرقم البطاقة: ${customer.id}\nالأختام: ${stamps} / ${req} — ${reward} جاهزة للصرف!\nرابط البطاقة:\n${cardUrl}`
      : `بطاقة ولاء مطعم ${rest}\nرقم البطاقة: ${customer.id}\nالأختام الحالية: ${stamps} من ${req}\nرابط بطاقتي المحدثة:\n${cardUrl}`;
    return `https://wa.me/?text=${encodeURIComponent(msg)}`;
  }

  function getCookie(name) {
    const parts = document.cookie.split(';');
    for (const p of parts) {
      const idx = p.indexOf('=');
      if (idx === -1) continue;
      if (p.slice(0, idx).trim() === name) {
        return decodeURIComponent(p.slice(idx + 1).trim());
      }
    }
    return '';
  }

  function resolveCardId() {
    const fromUrl = (params.get('id') || '').trim();
    const fromLocal = (localStorage.getItem(STORAGE_ID) || '').trim();
    const fromCookie = getCookie(STORAGE_ID);
    // An older link carries the serial only; prefer the full reference already saved on this phone.
    const upgraded = [fromLocal, fromCookie].find((v) => fromUrl && v.toUpperCase().startsWith(`${fromUrl.toUpperCase()}-`));
    return upgraded || fromUrl || fromLocal || fromCookie;
  }

  function showBanner(text, variant = 'success') {
    const el = document.getElementById('statusBanner');
    const txt = document.getElementById('statusText');
    el.className = 'status-banner';
    if (variant === 'reward') el.classList.add('is-reward');
    if (variant === 'offline') el.classList.add('is-offline');
    txt.textContent = text;
    el.classList.remove('hidden');
  }

  function stampColumns(required) {
    if (required <= 5) return required;
    if (required === 6) return 3;
    return required <= 8 ? 4 : 5;
  }

  function renderStampSlots(stamps, required, justStamped) {
    const grid = document.getElementById('stampsGrid');
    grid.innerHTML = '';
    grid.style.setProperty('--cols', stampColumns(required));
    const isComplete = stamps >= required;

    for (let i = 1; i <= required; i++) {
      const slot = document.createElement('div');
      const filled = i <= stamps;
      slot.className = 'stamp-slot';
      slot.setAttribute('role', 'img');

      if (filled) {
        slot.classList.add('is-filled');
        if (isComplete && i === required) slot.classList.add('is-reward');
        if (justStamped && i === stamps) slot.classList.add('just-earned');
        slot.setAttribute('aria-label', `ختم ${i} مكتمل`);
        slot.innerHTML = '<img src="/assets/stamp-dish.webp" alt="" class="stamp-dish-img">';
      } else {
        slot.setAttribute('aria-label', `ختم ${i} متبقي`);
        slot.textContent = String(i);
      }
      grid.appendChild(slot);
    }
  }

  function renderCard(payload, isOfflineFallback = false) {
    cardData = payload;
    const { customer, settings, qrSvg, qrDataUrl } = payload;
    const required = Math.max(1, Number(settings.stampsRequired) || 8);
    const stamps = Math.max(0, Number(customer.stamps) || 0);
    const banked = Math.max(0, Number(customer.bankedRewards) || 0);
    const isComplete = stamps >= required;
    const justStamped = params.get('stamped') === '1';

    document.getElementById('emptyState').classList.add('hidden');
    document.getElementById('walletPass').classList.remove('hidden');
    document.getElementById('passActions').classList.remove('hidden');

    document.getElementById('restaurantName').textContent = settings.restaurantName || 'عافيتوز';

    const pill = document.getElementById('stampPill');
    pill.textContent = `${stamps} / ${required}`;
    pill.classList.toggle('is-complete', isComplete || banked > 0);

    renderStampSlots(stamps, required, justStamped);

    const vaultNote = document.getElementById('vaultNote');
    if (isComplete) {
      vaultNote.textContent = `مبروك! ${settings.rewardTitle || 'وجبتك المجانية'} جاهزة. اعرض الكود للكاشير لاستلامها.`;
      vaultNote.classList.add('is-reward-ready');
    } else {
      const remaining = required - stamps;
      const word = remaining === 1 ? 'ختم واحد' : remaining === 2 ? 'ختمان' : `${remaining} أختام`;
      vaultNote.textContent = `باقي ${word} وتحصل على ${settings.rewardTitle || 'الوجبة التاسعة مجاناً'}`;
      vaultNote.classList.remove('is-reward-ready');
    }

    const bankedChip = document.getElementById('bankedChip');
    if (banked > 0) {
      bankedChip.textContent = `لديك ${banked === 1 ? 'وجبة مجانية محفوظة' : banked === 2 ? 'وجبتان مجانيتان محفوظتان' : banked + ' وجبات مجانية محفوظة'}`;
      bankedChip.classList.remove('hidden');
    } else {
      bankedChip.classList.add('hidden');
    }

    document.getElementById('memberName').textContent = customer.name || 'عضو عافيتوز';
    document.getElementById('memberSerial').textContent = customer.id;

    const qrBox = document.getElementById('personalQrBox');
    if (qrSvg) {
      qrBox.innerHTML = qrSvg;
    } else if (qrDataUrl) {
      qrBox.innerHTML = `<img src="${qrDataUrl}" alt="كود البطاقة ${customer.id}">`;
    }

    // Native Apple Wallet / Google Wallet + Smart Free iPhone Combo
    const appleBtn = document.getElementById('appleWalletBtn');
    const googleBtn = document.getElementById('googleWalletBtn');
    const iosNudge = document.getElementById('iosHomeNudge');
    const installBtn = document.getElementById('installHomeBtn');
    const installLabel = document.getElementById('installHomeLabel');
    const waBtn = document.getElementById('whatsappSaveBtn');

    const plat = payload.platform || (/iPhone|iPad|iPod/i.test(navigator.userAgent) ? 'ios' : /Android/i.test(navigator.userAgent) ? 'android' : 'other');
    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

    appleBtn.classList.add('hidden');
    googleBtn.classList.add('hidden');
    iosNudge.classList.add('hidden');

    if (payload.appleWalletReady && payload.applePassUrl && (plat === 'ios' || plat === 'other')) {
      appleBtn.href = payload.applePassUrl;
      appleBtn.classList.remove('hidden');
    }
    if (payload.googleWalletReady && payload.googleWalletUrl && (plat === 'android' || plat === 'other')) {
      googleBtn.href = payload.googleWalletUrl;
      googleBtn.classList.remove('hidden');
      // The home-screen card needs no app; the wallet is an extra for phones that have it
      document.getElementById('googleWalletLabel').textContent = plat === 'android' ? 'أو أضفها إلى Google Wallet' : 'إضافة إلى Google Wallet';
    }

    // Right after a stamp, keep the main way to save this card in reach while the card is on screen.
    // Google's template cannot show the design, so on Android the home-screen card comes first.
    if (justStamped && !isOfflineFallback) {
      const wantsApple = !appleBtn.classList.contains('hidden') && params.get('synced') !== '1';
      const wantsInstall = !isStandalone && !localStorage.getItem(INSTALL_SEEN);
      const main = wantsApple ? appleBtn : wantsInstall ? installBtn : null;
      if (main) {
        main.classList.add('is-docked');
        document.body.classList.add('has-docked-action');
      }
    }

    // Show clean visual iPhone Home Screen nudge when not yet installed as icon & Apple Wallet not configured
    if (plat === 'ios' && !isStandalone && !payload.appleWalletReady) {
      iosNudge.classList.remove('hidden');
      installLabel.textContent = 'أضف بطاقتك إلى شاشة الآيفون';
    } else if (isStandalone) {
      installBtn.classList.add('hidden');
    } else {
      installBtn.classList.remove('hidden');
      installLabel.textContent = 'أضف بطاقتك إلى الشاشة الرئيسية';
    }

    // The icon must open this card: its storage is separate from Safari's
    if (plat === 'ios') {
      const link = document.querySelector('link[rel="manifest"]') || document.createElement('link');
      link.rel = 'manifest';
      link.href = `/card.webmanifest?id=${encodeURIComponent(customer.cardRef)}`;
      document.head.appendChild(link);
    }
    if (!isOfflineFallback && payload.pushKey) setUpNotifications(plat, isStandalone);

    waBtn.href = buildWhatsAppSelfUrl(customer, settings);

    document.getElementById('dailyScannedBadge').classList.toggle('hidden', !payload.scannedToday);

    // Render active Afiyetuz branches directory
    const bPanel = document.getElementById('branchesPanel');
    const bList = document.getElementById('branchesMiniList');
    const activeBranches = Array.isArray(payload.branches) ? payload.branches : [];
    if (activeBranches.length > 0) {
      bPanel.classList.remove('hidden');
      bList.innerHTML = activeBranches.map((b) => {
        const hasGps = b.latitude !== null && b.longitude !== null;
        const sub = [b.city, b.address].filter(Boolean).join(' · ');
        return `
          <li class="branch-mini-item">
            <div>
              <strong>${String(b.name || '').replace(/</g, '&lt;')}</strong>
              ${sub ? `<div class="branch-mini-sub">${String(sub).replace(/</g, '&lt;')}</div>` : ''}
            </div>
            ${hasGps ? `<a class="branch-map-link" href="https://maps.google.com/?q=${b.latitude},${b.longitude}" target="_blank" rel="noopener">الخريطة</a>` : ''}
          </li>
        `;
      }).join('');
    } else {
      bPanel.classList.add('hidden');
    }

    // Status Banner
    if (isOfflineFallback) {
      showBanner('عرض النسخة المحفوظة على جوالك — اتصل بالإنترنت للتحديث.', 'offline');
    } else if (params.get('dailyLimit') === '1') {
      showBanner(`تم تسجيل ختمك لهذا اليوم بالفعل! يُسمح بمسحة واحدة يومياً — رصيدك الآن ${stamps} من ${required}. نراك غداً!`, 'offline');
    } else if (params.get('cooldown') === '1') {
      showBanner(`تم تسجيل ختم زيارتك مسبقاً — رصيدك الحالي ${stamps} من ${required}.`, 'offline');
    } else if (params.get('reward') === '1') {
      showBanner(`مبروك! اكتملت أختامك (${required}/${required}) وأصبحت ${settings.rewardTitle || 'وجبتك المجانية'} جاهزة!`, 'reward');
    } else if (params.get('banked') === '1') {
      showBanner('تم حفظ وجبتك المجانية السابقة وإضافة الختم الأول في بطاقتك الجديدة!', 'reward');
    } else if (params.get('synced') === '1') {
      showBanner(`تم تسجيل ختمك (${stamps}/${required}) وتحديث بطاقتك تلقائياً في المحفظة!`, 'success');
    } else if (params.get('welcome') === '1') {
      showBanner('أهلاً بك في عافيتوز! تم إصدار بطاقتك وتسجيل الختم الأول بنجاح.', 'success');
    } else if (justStamped) {
      showBanner(`تم تسجيل ختمك بنجاح! رصيدك الآن ${stamps} من ${required}. بالعافية!`, 'success');
    }

    // Keep the address clean and complete: refreshing must not replay messages, and an iPhone
    // home-screen icon opens exactly this address
    if (!isOfflineFallback) {
      try {
        window.history.replaceState({}, '', `/card?id=${encodeURIComponent(customer.cardRef || customer.id)}`);
      } catch {}
    }
  }

  // -------------------------------------------------------------------------
  // Notifications
  // -------------------------------------------------------------------------
  function showNotifyState(state) {
    const states = {
      off: ['فعّل إشعارات بطاقتك', 'نخبرك بكل ختم، وعندما تجهز وجبتك المجانية.', 'تفعيل'],
      on: ['الإشعارات مفعّلة', 'سنخبرك بكل ختم، وعندما تجهز وجبتك المجانية.', 'إيقاف'],
      blocked: ['الإشعارات موقوفة على هذا الجوال', 'افتح إعدادات الجوال، ثم الإشعارات، ثم عافيتوز، واسمح بها.', ''],
      reinstall: ['أعد إضافة البطاقة لتصلك الإشعارات', 'افتح رابط بطاقتك في Safari وأضفها إلى الشاشة من جديد، ثم احذف الأيقونة القديمة. يلزم iOS 16.4 أو أحدث.', ''],
    };
    const [title, text, action] = states[state];
    const btn = document.getElementById('notifyBtn');
    document.getElementById('notifyTitle').textContent = title;
    document.getElementById('notifyText').textContent = text;
    btn.textContent = action;
    btn.dataset.state = state;
    btn.disabled = false;
    btn.className = `btn ${state === 'on' ? 'btn-quiet' : 'btn-primary'}${action ? '' : ' hidden'}`;
    document.getElementById('notifyCard').classList.remove('hidden');
  }

  const sendPushState = (action, body) => fetch(`/api/push/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ card: cardData.customer.cardRef, ...body }),
  }).then((r) => { if (!r.ok) throw new Error('push'); });

  async function subscribePhone() {
    const reg = await navigator.serviceWorker.ready;
    const key = cardData.pushKey;
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options && sub.options.applicationServerKey) {
      const used = btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      if (used !== key) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) {
      const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)) });
    }
    await sendPushState('subscribe', { subscription: sub.toJSON() });
  }

  async function setUpNotifications(plat, isStandalone) {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      if (plat === 'ios' && isStandalone) showNotifyState('reinstall');
      return;
    }
    if (Notification.permission === 'denied') { showNotifyState('blocked'); return; }
    if (Notification.permission !== 'granted' || localStorage.getItem(NOTIFY_OFF)) { showNotifyState('off'); return; }
    showNotifyState('on');
    // Tells the server again on every visit, so a restored server or a renewed address heals itself
    subscribePhone().catch(() => {});
  }

  document.getElementById('notifyBtn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const turnOff = btn.dataset.state === 'on';
    btn.disabled = true;
    btn.textContent = 'لحظة…';
    try {
      if (turnOff) {
        const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
        if (sub) await sendPushState('unsubscribe', { endpoint: sub.endpoint });
        localStorage.setItem(NOTIFY_OFF, '1');
        showNotifyState('off');
        return;
      }
      const answer = await Notification.requestPermission(); // must come first: iPhone asks only right after a tap
      if (answer !== 'granted') { showNotifyState(answer === 'denied' ? 'blocked' : 'off'); return; }
      await subscribePhone();
      localStorage.removeItem(NOTIFY_OFF);
      showNotifyState('on');
    } catch {
      showNotifyState(turnOff ? 'on' : 'off');
      document.getElementById('notifyText').textContent = 'لم يكتمل الطلب. تأكد من الإنترنت ثم حاول مرة أخرى.';
    }
  });

  // Card issued before secret keys: show this phone's saved copy, if any, and how to reactivate it.
  function showKeyRequired(cardId, message) {
    let snap = null;
    try { snap = JSON.parse(localStorage.getItem(STORAGE_SNAP) || 'null'); } catch {}
    if (snap && snap.customer && snap.settings && snap.customer.id === cardId.toUpperCase()) renderCard(snap, true);
    else document.getElementById('emptyState').classList.remove('hidden');
    // Keep the serial so the next stand scan can ask the cashier to reactivate this card.
    try { if (!localStorage.getItem(STORAGE_ID)) localStorage.setItem(STORAGE_ID, cardId); } catch {}
    showBanner(message, 'offline');
  }

  async function init() {
    const cardId = resolveCardId();
    if (!cardId) {
      document.getElementById('emptyState').classList.remove('hidden');
      return;
    }

    try {
      const res = await fetch(`/api/card/${encodeURIComponent(cardId)}`, { cache: 'no-store' });
      const data = await res.json();
      if (data.code === 'CARD_KEY_REQUIRED') {
        showKeyRequired(cardId, data.message);
        return;
      }
      if (!res.ok || !data.ok) {
        throw new Error(data.message || 'Not found');
      }
      try {
        localStorage.setItem(STORAGE_ID, data.customer.cardRef);
        localStorage.setItem(STORAGE_SNAP, JSON.stringify({ ...data, cachedAt: Date.now() }));
      } catch {}
      renderCard(data, false);
    } catch {
      // Fallback to cached snapshot on phone when viewing offline
      try {
        const snap = JSON.parse(localStorage.getItem(STORAGE_SNAP) || 'null');
        if (snap && snap.customer) {
          renderCard(snap, true);
          return;
        }
      } catch {}
      document.getElementById('emptyState').classList.remove('hidden');
    }
  }

  // -------------------------------------------------------------------------
  // High-Resolution Wallet Pass PNG Generator (100% Offline via HTML5 Canvas)
  // -------------------------------------------------------------------------
  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  async function generatePassPng() {
    if (!cardData) return null;
    const { customer, settings, qrSvg, qrDataUrl } = cardData;
    const required = Math.max(1, Number(settings.stampsRequired) || 8);
    const stamps = Math.max(0, Number(customer.stamps) || 0);
    const isComplete = stamps >= required;

    // Coordinates below are those of the approved artwork (1333 x 2000).
    const banked = Math.max(0, Number(customer.bankedRewards) || 0);
    const reward = settings.rewardTitle || 'الوجبة التاسعة مجاناً';
    const cols = stampColumns(required);
    const rows = Math.ceil(required / cols);
    const grow = (rows - 1) * 170.5 + (banked > 0 ? 50 : 0);
    const W = 1333;
    const H = 2000 + grow;
    const INK = '#DC562D';
    const DARK = '#211714';
    const FONT = '"IBM Plex Sans Arabic", "Segoe UI", Tahoma, sans-serif';
    const LEFT = 250;
    const RIGHT = 1080;
    const MID = 666;

    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, W, H);

    const [ornamentTop, ornamentBottom, wordmark, dish] = await Promise.all(
      ['/assets/card-ornament-top.svg', '/assets/card-ornament-bottom.svg', '/assets/wordmark.svg', '/assets/stamp-dish.webp'].map((src) => loadImage(src).catch(() => null))
    );
    try {
      await Promise.all([400, 500, 600, 700].map((w) => document.fonts.load(`${w} 32px "IBM Plex Sans Arabic"`, 'ختم 5')));
    } catch {}

    const text = (str, x, y, { size, weight = 400, color = DARK, align = 'center', dir = 'rtl', maxWidth } = {}) => {
      ctx.font = `${weight} ${size}px ${FONT}`;
      ctx.fillStyle = color;
      ctx.textAlign = align;
      ctx.textBaseline = 'alphabetic';
      ctx.direction = dir;
      ctx.fillText(str, x, y, maxWidth);
    };

    // Ornaments and frame
    const EDGE = 6.23;
    const frameTop = 348;
    const frameH = 1304 + grow;
    ctx.strokeStyle = INK;
    ctx.lineWidth = EDGE;
    roundRectPath(ctx, 211 + EDGE / 2, frameTop + EDGE / 2, 910 - EDGE, frameH - EDGE, 27);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.stroke();

    if (ornamentTop) ctx.drawImage(ornamentTop, MID - 422.5, frameTop + 32.06 - 350, 846, 350);
    if (ornamentBottom) ctx.drawImage(ornamentBottom, MID - 422.5, frameTop + frameH - 32.06, 846, 350);

    // Brand
    if (wordmark) ctx.drawImage(wordmark, 546, 396, 232, 142.6);
    text('بطاقة الولاء، في جميع الفروع', MID, 575, { size: 30, color: INK });
    ctx.fillStyle = '#F0EAE7';
    ctx.fillRect(LEFT, 621, RIGHT - LEFT, 3);

    // Stamps
    text('الأختام', RIGHT, 696, { size: 30, color: INK, align: 'right' });
    text(`${stamps} / ${required}`, LEFT, 702, { size: 43, weight: 600, align: 'left', dir: 'ltr' });
    const step = 170.5;
    for (let i = 0; i < required; i++) {
      const row = Math.floor(i / cols);
      const cx = MID - 0.5 + ((cols - 1) / 2 - (i % cols)) * step;
      const cy = 822.5 + row * step;
      const filled = i < stamps;
      if (filled && dish) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, 73, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(dish, cx - 74, cy - 74, 148, 148);
        ctx.restore();
      }
      ctx.beginPath();
      ctx.arc(cx, cy, 73, 0, Math.PI * 2);
      ctx.setLineDash(filled ? [] : [9, 7]);
      ctx.lineWidth = isComplete && i + 1 === required ? 10 : 5;
      ctx.strokeStyle = INK;
      ctx.stroke();
      ctx.setLineDash([]);
      if (!filled) text(String(i + 1), cx, cy + 13, { size: 36, weight: 600, color: INK, dir: 'ltr' });
    }

    const noteY = 975 + (rows - 1) * step;
    const left = required - stamps;
    const word = left === 1 ? 'ختم واحد' : left === 2 ? 'ختمان' : `${left} أختام`;
    text(isComplete ? `مبروك! ${reward} جاهزة` : `باقي ${word} وتحصل على ${reward}`, MID, noteY, {
      size: 35, weight: isComplete ? 700 : 500, color: isComplete ? INK : DARK, maxWidth: 820,
    });
    if (banked > 0) text(`مكافآت محفوظة: ${banked}`, MID, noteY + 50, { size: 31, weight: 600, color: INK });

    // Tear line and notches
    const tearY = 1043 + grow;
    for (const [x, from, to] of [[211, -Math.PI / 2, Math.PI / 2], [1121, Math.PI / 2, Math.PI * 1.5]]) {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(x - 13, tearY - 20, 26, 40);
      ctx.beginPath();
      ctx.arc(x, tearY, 20, from, to);
      ctx.lineWidth = EDGE;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.setLineDash([8, 6]);
    ctx.lineWidth = 4;
    ctx.moveTo(240, tearY);
    ctx.lineTo(1094, tearY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Member
    text('صاحب البطاقة', RIGHT, 1120 + grow, { size: 28, color: '#7D7470', align: 'right' });
    text(customer.name || 'عضو عافيتوز', RIGHT, 1175 + grow, { size: 38, weight: 700, align: 'right', maxWidth: 600 });
    text('رقم البطاقة', LEFT, 1120 + grow, { size: 28, color: '#7D7470', align: 'left' });
    text(customer.id, LEFT, 1175 + grow, { size: 38, weight: 700, align: 'left', dir: 'ltr' });

    // Personal code
    const qx = 511;
    const qy = 1217 + grow;
    const qrSrc = qrSvg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}` : qrDataUrl;
    if (qrSrc) {
      try { ctx.drawImage(await loadImage(qrSrc), qx, qy, 310, 310); } catch {}
    }
    ctx.save();
    ctx.translate(qx, qy);
    ctx.lineWidth = 3;
    ctx.stroke(new Path2D('M2 56V30A28 28 0 0 1 30 2h27M253 2h27a28 28 0 0 1 28 28v26M308 254v26a28 28 0 0 1-28 28h-27M57 308H30A28 28 0 0 1 2 280v-26'));
    ctx.restore();
    text('اعرض هذا الكود للكاشير عند استلام مكافأتك', MID, 1589 + grow, { size: 32 });

    return canvas.toDataURL('image/png');
  }

  // -------------------------------------------------------------------------
  // Modals & Button Handlers
  // -------------------------------------------------------------------------
  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close')));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) bg.classList.add('hidden');
    });
  });

  document.getElementById('saveImageBtn').addEventListener('click', async () => {
    const dataUrl = await generatePassPng();
    if (!dataUrl) return;
    const filename = `afiyetuz-card-${cardData.customer.id}.png`;

    // Show clean preview + direct download (100% reliable on iPhone Safari & Android)
    const imgEl = document.getElementById('pngPreviewImg');
    const linkEl = document.getElementById('directDownloadLink');
    imgEl.src = dataUrl;
    linkEl.href = dataUrl;
    linkEl.download = filename;

    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    document.getElementById('pngHintText').textContent = isIOS
      ? 'على الآيفون: اضغط مطولاً على صورة البطاقة بالأعلى ثم اختر «حفظ في الصور»، أو اضغط زر التنزيل.'
      : 'اضغط «تنزيل الصورة الآن» لحفظ بطاقتك مباشرة في ألبوم الصور.';

    openModal('imageModal');
  });

  document.getElementById('installHomeBtn').addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch {}
      deferredPrompt = null;
      return;
    }

    try { localStorage.setItem(INSTALL_SEEN, '1'); } catch {}
    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    const list = document.getElementById('installStepsList');
    const steps = isIOS
      ? [
          'اضغط على زر <strong>المشاركة</strong> (مربع يخرج منه سهم للأعلى) في شريط متصفح Safari بالأسفل.',
          'مرّر القائمة للأسفل واضغط على <strong>«إضافة إلى الصفحة الرئيسية»</strong> (Add to Home Screen).',
          'اضغط <strong>«إضافة»</strong> — ستظهر بطاقة مطعم عافيتوز كأيقونة مباشرة على شاشة جوالك!',
          'افتح البطاقة من الأيقونة الجديدة واضغط <strong>«تفعيل»</strong> لتصلك الإشعارات.',
        ]
      : [
          ...(/SamsungBrowser/i.test(navigator.userAgent)
            ? ['اضغط على زر <strong>القائمة (☰)</strong> في أسفل متصفح سامسونج.', 'اختر <strong>«إضافة الصفحة إلى»</strong> ثم <strong>«الشاشة الرئيسية»</strong>.']
            : ['اضغط على زر <strong>القائمة (⋮)</strong> في أعلى متصفح Chrome.', 'اختر <strong>«الإضافة إلى الشاشة الرئيسية»</strong> أو <strong>«تثبيت التطبيق»</strong>.']),
          'اضغط <strong>«إضافة»</strong> — ستظهر بطاقة مطعم عافيتوز كأيقونة مباشرة على شاشة جوالك!',
          'اضغط <strong>«تفعيل»</strong> تحت بطاقتك لتصلك الإشعارات.',
        ];

    list.innerHTML = steps
      .map((html, idx) => `<li class="install-step"><span class="step-num">${idx + 1}</span><span>${html}</span></li>`)
      .join('');
    openModal('installModal');
  });

  // Coming back to an open card (home-screen icon, app switcher) shows the current stamps
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (cardData && hiddenAt && Date.now() - hiddenAt > 20000 && navigator.onLine) window.location.reload();
  });

  init();
})();
