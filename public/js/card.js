(function () {
  'use strict';

  const STORAGE_ID = 'afiyetuz_card_id';
  const STORAGE_SNAP = 'afiyetuz_card_snapshot';
  const params = new URLSearchParams(window.location.search);

  let cardData = null;
  let deferredPrompt = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
  });

  // Register Offline Service Worker when served over HTTPS or localhost
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  function buildWhatsAppSelfUrl(customer, settings) {
    const req = Math.max(1, Number(settings.stampsRequired) || 5);
    const stamps = Math.max(0, Number(customer.stamps) || 0);
    const cardUrl = `${window.location.origin}/card?id=${encodeURIComponent(customer.id)}`;
    const rest = settings.restaurantName || 'عافيتوز';
    const reward = settings.rewardTitle || 'الوجبة السادسة مجاناً';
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
    const id = fromUrl || fromLocal || fromCookie;
    if (id) {
      try { localStorage.setItem(STORAGE_ID, id); } catch {}
    }
    return id;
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

  function renderStampSlots(stamps, required, justStamped) {
    const grid = document.getElementById('stampsGrid');
    grid.innerHTML = '';
    grid.className = required > 5 ? 'stamps-grid cols-6' : 'stamps-grid';
    const isComplete = stamps >= required;

    for (let i = 1; i <= required; i++) {
      const slot = document.createElement('div');
      const filled = i <= stamps;
      slot.className = 'stamp-slot';

      if (filled) {
        slot.classList.add('is-filled');
        if (isComplete && i === required) slot.classList.add('is-gold');
        if (justStamped && i === stamps) slot.classList.add('just-earned');
        slot.setAttribute('aria-label', `ختم ${i} مكتمل`);
        slot.innerHTML = `
          <img src="/assets/stamp-dish.png" alt="ختم طبق عافيتوز" class="stamp-dish-img">
          <span class="stamp-check-badge" aria-hidden="true">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          </span>
        `;
      } else {
        if (i === required) slot.classList.add('is-final-empty');
        slot.setAttribute('aria-label', `ختم ${i} متبقي`);
        slot.innerHTML = `
          <img src="/assets/stamp-dish-empty.png" alt="" aria-hidden="true" class="stamp-dish-empty">
          <span class="stamp-num-badge">${i}</span>
        `;
      }
      grid.appendChild(slot);
    }
  }

  function renderCard(payload, isOfflineFallback = false) {
    cardData = payload;
    const { customer, settings, qrSvg, qrDataUrl } = payload;
    const required = Math.max(1, Number(settings.stampsRequired) || 5);
    const stamps = Math.max(0, Number(customer.stamps) || 0);
    const banked = Math.max(0, Number(customer.bankedRewards) || 0);
    const isComplete = stamps >= required;
    const justStamped = params.get('stamped') === '1';

    document.getElementById('emptyState').classList.add('hidden');
    document.getElementById('walletPass').classList.remove('hidden');
    document.getElementById('passActions').classList.remove('hidden');

    document.getElementById('restaurantName').textContent = settings.restaurantName || 'عافيتوز';
    document.getElementById('rewardTag').textContent = settings.rewardTitle || 'الوجبة السادسة مجاناً';

    const pill = document.getElementById('stampPill');
    pill.textContent = `${stamps} / ${required}`;
    pill.classList.toggle('is-complete', isComplete || banked > 0);

    renderStampSlots(stamps, required, justStamped);

    const vaultNote = document.getElementById('vaultNote');
    if (isComplete) {
      vaultNote.textContent = `مبروك! ${settings.rewardTitle || 'وجبتك المجانية'} جاهزة — اعرض هذه البطاقة للكاشير للصرف`;
      vaultNote.classList.add('is-reward-ready');
    } else {
      const remaining = required - stamps;
      const word = remaining === 1 ? 'ختم واحد' : remaining === 2 ? 'ختمان' : `${remaining} أختام`;
      vaultNote.textContent = `تبقّى لك ${word} فقط للحصول على ${settings.rewardTitle || 'الوجبة السادسة مجاناً'}`;
      vaultNote.classList.remove('is-reward-ready');
    }

    const bankedChip = document.getElementById('bankedChip');
    if (banked > 0) {
      bankedChip.textContent = `لديك أيضاً ${banked === 1 ? 'وجبة مجانية محفوظة' : banked + ' وجبات مجانية محفوظة'} جاهزة للصرف عند الكاشير`;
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
    }

    // Show clean visual iPhone Home Screen nudge when not yet installed as icon & Apple Wallet not configured
    if (plat === 'ios' && !isStandalone && !payload.appleWalletReady) {
      iosNudge.classList.remove('hidden');
      installLabel.textContent = 'طريقة تثبيت البطاقة على شاشة الآيفون (خطوتان)';
    } else if (isStandalone) {
      installBtn.classList.add('hidden');
    } else {
      installBtn.classList.remove('hidden');
      installLabel.textContent = 'تثبيت البطاقة كأيقونة على الشاشة الرئيسية';
    }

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
              ${sub ? `<div style="color:var(--ink-muted); font-size:0.78rem;">${String(sub).replace(/</g, '&lt;')}</div>` : ''}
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
    } else if (params.get('reward') === '1' || isComplete) {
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

    // Clean ephemeral URL flags so refreshing doesn't replay animation
    if (justStamped || params.get('welcome') || params.get('reward')) {
      try {
        window.history.replaceState({}, '', `/card?id=${encodeURIComponent(customer.id)}`);
      } catch {}
    }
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
      if (!res.ok || !data.ok) {
        throw new Error(data.message || 'Not found');
      }
      try {
        localStorage.setItem(STORAGE_ID, data.customer.id);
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
    const { customer, settings, qrDataUrl } = cardData;
    const required = Math.max(1, Number(settings.stampsRequired) || 5);
    const stamps = Math.max(0, Number(customer.stamps) || 0);
    const isComplete = stamps >= required;

    const W = 1080;
    const H = 1620;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.direction = 'rtl';

    // Outer warm parchment background
    ctx.fillStyle = '#FBF7F2';
    ctx.fillRect(0, 0, W, H);

    // Card frame
    const padX = 72;
    const padY = 72;
    const cardW = W - padX * 2;
    const cardH = H - padY * 2;

    ctx.save();
    ctx.shadowColor = 'rgba(33, 19, 15, 0.16)';
    ctx.shadowBlur = 44;
    ctx.shadowOffsetY = 18;
    roundRectPath(ctx, padX, padY, cardW, cardH, 48);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.restore();

    // Clip to card
    ctx.save();
    roundRectPath(ctx, padX, padY, cardW, cardH, 48);
    ctx.clip();

    // Header White Area
    const headerH = 240;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(padX, padY, cardW, headerH);

    // Draw real logo PNG on right side (RTL)
    try {
      const logoImg = await loadImage('/assets/logo.png');
      const logoH = 156;
      const logoW = (logoImg.width / logoImg.height) * logoH;
      ctx.drawImage(logoImg, padX + cardW - 48 - logoW, padY + 42, logoW, logoH);
    } catch {}

    // Title beside logo
    ctx.textAlign = 'right';
    ctx.fillStyle = '#1E1410';
    ctx.font = '700 54px "IBM Plex Sans Arabic", "Segoe UI", Tahoma, sans-serif';
    ctx.fillText(settings.restaurantName || 'عافيتوز', padX + cardW - 190, padY + 115);

    ctx.fillStyle = '#8B756A';
    ctx.font = '500 32px "IBM Plex Sans Arabic", "Segoe UI", Tahoma, sans-serif';
    ctx.fillText('بطاقة الولاء الرقمية', padX + cardW - 190, padY + 168);

    // Stamp counter pill on left side
    const pillW = 190;
    const pillH = 74;
    const pillX = padX + 48;
    const pillY = padY + 84;
    roundRectPath(ctx, pillX, pillY, pillW, pillH, 37);
    ctx.fillStyle = isComplete ? '#FEF6E4' : '#FDECE9';
    ctx.fill();
    ctx.strokeStyle = isComplete ? 'rgba(200,138,30,0.4)' : 'rgba(233,66,50,0.25)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = isComplete ? '#855809' : '#C93122';
    ctx.font = '700 38px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
    ctx.fillText(`${stamps} / ${required}`, pillX + pillW / 2, pillY + 50);

    // Dark Espresso Stamp Vault
    const vaultY = padY + headerH;
    const vaultH = 540;
    ctx.fillStyle = '#21130F';
    ctx.fillRect(padX, vaultY, cardW, vaultH);

    const glow = ctx.createRadialGradient(W / 2, vaultY, 20, W / 2, vaultY + 120, 480);
    glow.addColorStop(0, 'rgba(233, 66, 50, 0.28)');
    glow.addColorStop(1, 'rgba(33, 19, 15, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(padX, vaultY, cardW, vaultH);

    // Vault labels
    ctx.textAlign = 'right';
    ctx.fillStyle = '#FDF8F3';
    ctx.font = '600 34px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
    ctx.fillText('أختام زياراتك', padX + cardW - 52, vaultY + 76);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#F4B98A';
    ctx.font = '600 30px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
    ctx.fillText(settings.rewardTitle || 'الوجبة السادسة مجاناً', padX + 52, vaultY + 76);

    // Draw Stamps with real Afiyetuz Kumpir Dish image!
    let dishFilledImg = null;
    let dishEmptyImg = null;
    try { dishFilledImg = await loadImage('/assets/stamp-dish.png'); } catch {}
    try { dishEmptyImg = await loadImage('/assets/stamp-dish-empty.png'); } catch {}

    const cols = required <= 5 ? required : Math.min(5, required);
    const rows = Math.ceil(required / cols);
    const radius = required <= 5 ? 72 : 56;
    const gap = required <= 5 ? 24 : 22;
    const totalRowW = cols * (radius * 2) + (cols - 1) * gap;
    const startX = padX + (cardW - totalRowW) / 2 + radius;
    const startY = rows === 1 ? vaultY + 240 : vaultY + 190;

    for (let i = 0; i < required; i++) {
      const rIdx = Math.floor(i / cols);
      const cIdx = cols - 1 - (i % cols); // RTL right-to-left fill
      const cx = startX + cIdx * (radius * 2 + gap);
      const cy = startY + rIdx * (radius * 2 + gap);
      const filled = (i + 1) <= stamps;
      const isFinalGold = isComplete && (i + 1 === required);

      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      if (filled) {
        ctx.fillStyle = isFinalGold ? '#FFF6E2' : '#FBF5EE';
        ctx.fill();
        ctx.strokeStyle = isFinalGold ? '#D89C24' : '#E94232';
        ctx.lineWidth = 7;
        ctx.stroke();

        if (dishFilledImg) {
          const dSz = radius * 1.88;
          ctx.drawImage(dishFilledImg, cx - dSz / 2, cy - dSz / 2, dSz, dSz);
        }

        // Crisp completion badge at bottom-right
        const br = 22;
        const bx = cx + radius * 0.68;
        const by = cy + radius * 0.68;
        ctx.beginPath();
        ctx.arc(bx, by, br, 0, Math.PI * 2);
        ctx.fillStyle = isFinalGold ? '#D49822' : '#1D7A4C';
        ctx.fill();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 4;
        ctx.stroke();

        ctx.beginPath();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 5;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.moveTo(bx - 8, by + 1);
        ctx.lineTo(bx - 2, by + 7);
        ctx.lineTo(bx + 9, by - 6);
        ctx.stroke();
      } else {
        ctx.fillStyle = i + 1 === required ? 'rgba(220, 86, 45, 0.16)' : 'rgba(253, 248, 243, 0.05)';
        ctx.fill();
        ctx.save();
        ctx.setLineDash([10, 10]);
        ctx.strokeStyle = i + 1 === required ? 'rgba(244,185,138,0.6)' : 'rgba(253,248,243,0.32)';
        ctx.lineWidth = 4;
        ctx.stroke();
        ctx.restore();

        if (dishEmptyImg) {
          const eSz = radius * 1.62;
          ctx.drawImage(dishEmptyImg, cx - eSz / 2, cy - eSz / 2, eSz, eSz);
        }

        // Number pill at bottom edge
        const nr = 20;
        const ny = cy + radius * 0.72;
        ctx.beginPath();
        ctx.arc(cx, ny, nr, 0, Math.PI * 2);
        ctx.fillStyle = i + 1 === required ? '#DC562D' : '#21130F';
        ctx.fill();
        ctx.strokeStyle = i + 1 === required ? 'rgba(244,185,138,0.75)' : 'rgba(253,248,243,0.38)';
        ctx.lineWidth = 2.5;
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.fillStyle = '#FDF8F3';
        ctx.font = '700 24px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
        ctx.fillText(String(i + 1), cx, ny + 8);
      }
    }

    // Vault status bar
    const noteY = vaultY + vaultH - 116;
    roundRectPath(ctx, padX + 48, noteY, cardW - 96, 76, 20);
    ctx.fillStyle = isComplete ? 'rgba(200, 138, 30, 0.28)' : 'rgba(253, 248, 243, 0.09)';
    ctx.fill();
    ctx.strokeStyle = isComplete ? 'rgba(244, 198, 108, 0.5)' : 'rgba(253, 248, 243, 0.14)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = isComplete ? '#FFF4D6' : '#FDF8F3';
    ctx.font = '600 30px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
    const rem = Math.max(0, required - stamps);
    const noteMsg = isComplete
      ? `مبروك! ${settings.rewardTitle || 'وجبتك المجانية'} جاهزة للصرف`
      : `تبقّى لك ${rem} أختام للحصول على ${settings.rewardTitle || 'الوجبة السادسة مجاناً'}`;
    ctx.fillText(noteMsg, W / 2, noteY + 49);

    // Ticket dashed divider
    const divY = vaultY + vaultH + 34;
    ctx.save();
    ctx.setLineDash([14, 12]);
    ctx.strokeStyle = '#D8C7B7';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(padX + 42, divY);
    ctx.lineTo(padX + cardW - 42, divY);
    ctx.stroke();
    ctx.restore();

    // Member Info
    const infoY = divY + 72;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#8B756A';
    ctx.font = '500 28px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
    ctx.fillText('صاحب البطاقة', padX + cardW - 52, infoY);
    ctx.fillStyle = '#1E1410';
    ctx.font = '700 40px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
    ctx.fillText(customer.name || 'عضو عافيتوز', padX + cardW - 52, infoY + 54);

    ctx.textAlign = 'left';
    ctx.fillStyle = '#8B756A';
    ctx.font = '500 28px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
    ctx.fillText('رقم البطاقة', padX + 52, infoY);
    ctx.fillStyle = '#C93122';
    ctx.font = '700 40px ui-monospace, Consolas, monospace';
    ctx.fillText(customer.id, padX + 52, infoY + 54);

    // QR Code section
    const qrPanelY = infoY + 100;
    const qrSize = 320;
    roundRectPath(ctx, (W - qrSize - 44) / 2, qrPanelY, qrSize + 44, qrSize + 44, 28);
    ctx.fillStyle = '#FBF7F2';
    ctx.fill();
    ctx.strokeStyle = '#EADFD4';
    ctx.lineWidth = 2;
    ctx.stroke();

    if (qrDataUrl) {
      try {
        const qrImg = await loadImage(qrDataUrl);
        ctx.drawImage(qrImg, (W - qrSize) / 2, qrPanelY + 22, qrSize, qrSize);
      } catch {}
    }

    ctx.textAlign = 'center';
    ctx.fillStyle = '#5E4B42';
    ctx.font = '500 28px "IBM Plex Sans Arabic", "Segoe UI", sans-serif';
    ctx.fillText('اعرض هذا الكود للكاشير في أي زيارة — يعمل بدون إنترنت', W / 2, qrPanelY + qrSize + 96);

    ctx.restore();

    // Notch cutouts on card edges
    ctx.fillStyle = '#FBF7F2';
    ctx.beginPath();
    ctx.arc(padX, divY, 26, 0, Math.PI * 2);
    ctx.arc(padX + cardW, divY, 26, 0, Math.PI * 2);
    ctx.fill();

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

    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    const list = document.getElementById('installStepsList');
    const steps = isIOS
      ? [
          'اضغط على زر <strong>المشاركة</strong> (مربع يخرج منه سهم للأعلى) في شريط متصفح Safari بالأسفل.',
          'مرّر القائمة للأسفل واضغط على <strong>«إضافة إلى الصفحة الرئيسية»</strong> (Add to Home Screen).',
          'اضغط <strong>«إضافة»</strong> — ستظهر بطاقة مطعم عافيتوز كأيقونة مباشرة على شاشة جوالك!',
        ]
      : [
          'اضغط على زر <strong>القائمة (⋮)</strong> في أعلى متصفح Chrome.',
          'اختر <strong>«الإضافة إلى الشاشة الرئيسية»</strong> أو <strong>«تثبيت التطبيق»</strong>.',
          'اضغط <strong>«إضافة»</strong> — ستظهر بطاقة مطعم عافيتوز كأيقونة مباشرة على شاشة جوالك!',
        ];

    list.innerHTML = steps
      .map((html, idx) => `<li class="install-step"><span class="step-num">${idx + 1}</span><span>${html}</span></li>`)
      .join('');
    openModal('installModal');
  });

  init();
})();
