(() => {
  // Dark / Light mode toggle
  const themeButtons = document.querySelectorAll('[data-theme-toggle]');
  const syncThemeButtons = () => {
    const isDark = document.documentElement.classList.contains('dark');
    for (const btn of themeButtons) {
      btn.setAttribute('aria-pressed', String(isDark));
      btn.setAttribute('aria-label', isDark ? 'Switch to light mode' : 'Switch to dark mode');
      btn.setAttribute('title', isDark ? 'Switch to light mode' : 'Switch to dark mode');
      const label = btn.querySelector('[data-theme-label]');
      if (label) label.textContent = isDark ? 'Light' : 'Dark';
    }
  };
  if (themeButtons.length) {
    syncThemeButtons();
    for (const btn of themeButtons) {
      btn.addEventListener('click', () => {
        const nextDark = !document.documentElement.classList.contains('dark');
        document.documentElement.classList.toggle('dark', nextDark);
        try {
          localStorage.setItem('flyvan-theme', nextDark ? 'dark' : 'light');
        } catch {}
        syncThemeButtons();
      });
    }
  }
  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSchemeChange = (e) => {
      try {
        if (!localStorage.getItem('flyvan-theme')) {
          document.documentElement.classList.toggle('dark', e.matches);
          syncThemeButtons();
        }
      } catch {}
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onSchemeChange);
    }
  }

  // Mobile nav drawer toggle
  const menuBtn = document.querySelector('[data-menu-toggle]');
  const mobileNav = document.getElementById('mobile-nav');
  if (menuBtn && mobileNav) {
    menuBtn.addEventListener('click', () => {
      const open = mobileNav.classList.toggle('hidden');
      menuBtn.setAttribute('aria-expanded', String(!open));
    });
  }

  // Copy to clipboard (WhatsApp lists / invite links)
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', async () => {
      const targetId = button.getAttribute('data-copy');
      const box = targetId ? document.getElementById(targetId) : null;
      if (!box || !('value' in box)) return;
      const status = button.parentElement?.querySelector('[data-copy-status]');
      try {
        await navigator.clipboard.writeText(box.value);
        if (status) status.textContent = 'Copied to clipboard for WhatsApp.';
      } catch {
        box.focus();
        box.select();
        if (status) status.textContent = 'Text selected. Press Ctrl+C / Copy.';
      }
    });
  }

  // Print buttons
  for (const btn of document.querySelectorAll('[data-print]')) {
    btn.addEventListener('click', () => window.print());
  }

  // Hash anchor auto-expand on driver accordion/details
  if (location.hash) {
    const selected = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (selected && selected.tagName === 'DETAILS') {
      selected.open = true;
      selected.scrollIntoView({ block: 'start' });
    }
  }

  // Conditional rental contract requirement on driver onboarding
  const rentalPanel = document.getElementById('rental-contracts');
  const vehicleChoices = document.querySelectorAll('input[name="vehicle_choice"]');
  const ownVanFields = document.getElementById('own-van-fields');
  const generalRequired = Boolean(document.querySelector('input[name^="contract_"][required]'));

  function syncVehicleUi() {
    const selected = document.querySelector('input[name="vehicle_choice"]:checked')?.value;
    const isRental = selected === 'rental';
    const isOwn = selected === 'own';

    if (ownVanFields) {
      ownVanFields.classList.toggle('hidden', !isOwn);
      for (const input of ownVanFields.querySelectorAll('input[data-own-required]')) {
        input.required = isOwn;
      }
    }

    if (rentalPanel) {
      rentalPanel.classList.toggle('hidden', !isRental);
      for (const box of rentalPanel.querySelectorAll('input[type="checkbox"]')) {
        box.required = isRental;
      }
    }

    const signature = document.querySelector('input[name="signature_name"]');
    const consent = document.querySelector('input[name="signature_consent"]');
    if (signature) signature.required = generalRequired || isRental;
    if (consent) consent.required = generalRequired || isRental;
  }

  if (vehicleChoices.length) {
    for (const choice of vehicleChoices) {
      choice.addEventListener('change', syncVehicleUi);
    }
    syncVehicleUi();
  }

  // Live onboarding alert polling for signed-in staff
  const alertDialog = document.getElementById('onboarding-alert');
  const alertCount = document.getElementById('onboarding-alert-count');
  let currentAlertKey = '';

  function isSeen(key) {
    try {
      return sessionStorage.getItem(key) === 'seen';
    } catch {
      return false;
    }
  }

  function markSeen(key) {
    if (!key) return;
    try {
      sessionStorage.setItem(key, 'seen');
    } catch {}
  }

  if (alertDialog) {
    document.getElementById('dismiss-onboarding-alert')?.addEventListener('click', () => {
      markSeen(currentAlertKey);
      alertDialog.close();
    });
    alertDialog.addEventListener('cancel', () => markSeen(currentAlertKey));
    alertDialog.querySelector('a')?.addEventListener('click', () => markSeen(currentAlertKey));

    const pollOnboarding = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        const res = await fetch('/api/onboarding-count', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        const banner = document.getElementById('onboarding-banner');
        const bannerText = document.getElementById('onboarding-banner-text');

        if (!data.count) {
          banner?.classList.add('hidden');
          return;
        }

        const label = `${data.count} onboarding submission${data.count === 1 ? '' : 's'} awaiting review`;
        if (banner && bannerText) {
          bannerText.textContent = label;
          banner.classList.remove('hidden');
        }
        if (alertCount) {
          alertCount.textContent = `${data.count} driver onboarding submission${data.count === 1 ? ' needs' : 's need'} review.`;
        }

        const key = `flyvan-onboarding-${data.key}`;
        if (key !== currentAlertKey && !isSeen(key)) {
          currentAlertKey = key;
          if (!alertDialog.open) alertDialog.showModal();
        }
      } catch {}
    };

    // Delay first background poll since the server already rendered the current pending count.
    let lastPollAt = Date.now();
    setInterval(() => {
      lastPollAt = Date.now();
      pollOnboarding();
    }, 30000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - lastPollAt > 15000) {
        lastPollAt = Date.now();
        pollOnboarding();
      }
    });
  }

  // Sunday fleet mileage reminder dialog
  const fleetReminder = document.getElementById('fleet-reminder');
  if (fleetReminder) {
    const key = `flyvan-fleet-reminder-${fleetReminder.getAttribute('data-day') || ''}`;
    if (!isSeen(key)) {
      fleetReminder.showModal();
    }
    document.getElementById('dismiss-fleet-reminder')?.addEventListener('click', () => {
      markSeen(key);
      fleetReminder.close();
    });
  }

  // Loading button states for slow forms (OCR / Bulk PDF import / Personalize / Onboarding)
  for (const form of document.querySelectorAll('form[data-loading-text]')) {
    form.addEventListener('submit', () => {
      const btn = form.querySelector('button[type="submit"], button:not([type])');
      const text = form.getAttribute('data-loading-text');
      if (btn && text) {
        btn.disabled = true;
        btn.textContent = text;
        if (!form.querySelector('[data-loading-note]')) {
          const note = document.createElement('p');
          note.setAttribute('data-loading-note', '1');
          note.setAttribute('role', 'status');
          note.className = 'mt-2 text-xs font-medium text-brand-700';
          note.textContent = 'Uploading securely — please keep this page open until it finishes.';
          btn.parentElement?.appendChild(note);
        }
      }
    });
  }

  // Clean stale ?success= / ?error= / ?driver= / ?contracts= params from the URL so refresh won't re-show old alerts
  try {
    const cleanUrl = new URL(location.href);
    let changed = false;
    for (const key of ['success', 'error', 'driver', 'contracts']) {
      if (cleanUrl.searchParams.has(key)) {
        cleanUrl.searchParams.delete(key);
        changed = true;
      }
    }
    if (changed) {
      history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
    }
  } catch {}

  // Generic client-side search + station tabs + tag filter chips (Onboarding, Fleet, Dispatch, Invoices)
  const filterGroups = new Set(
    Array.from(document.querySelectorAll('[data-filter-item]'))
      .map((el) => el.getAttribute('data-filter-item'))
      .filter(Boolean),
  );
  for (const group of filterGroups) {
    const items = Array.from(document.querySelectorAll(`[data-filter-item="${group}"]`));
    const searchInput = document.querySelector(`[data-filter-search="${group}"]`);
    const stationBtns = Array.from(document.querySelectorAll(`[data-filter-station="${group}"]`));
    const chipBtns = Array.from(document.querySelectorAll(`[data-filter-chip="${group}"]`));
    const countEl = document.querySelector(`[data-filter-count="${group}"]`);
    let activeStation = 'all';
    let activeChip = 'all';

    const applyGroup = () => {
      const q = (searchInput?.value ?? '').trim().toLowerCase();
      let shown = 0;
      for (const item of items) {
        const hay = item.getAttribute('data-search') ?? '';
        const st = item.getAttribute('data-station') ?? '';
        const tags = (item.getAttribute('data-tags') ?? 'all').split(/\s+/);
        const matchText = !q || hay.includes(q);
        const matchStation = activeStation === 'all' || st === activeStation;
        const matchChip = activeChip === 'all' || tags.includes(activeChip);
        const visible = matchText && matchStation && matchChip;
        item.classList.toggle('hidden', !visible);
        if (visible) shown++;
      }
      if (countEl) countEl.textContent = String(shown);
    };

    searchInput?.addEventListener('input', applyGroup);
    for (const btn of stationBtns) {
      btn.addEventListener('click', () => {
        activeStation = btn.getAttribute('data-station-val') || 'all';
        for (const b of stationBtns) {
          const selected = b === btn;
          b.setAttribute('aria-pressed', String(selected));
          b.classList.toggle('bg-brand-600', selected);
          b.classList.toggle('text-white', selected);
          b.classList.toggle('shadow-xs', selected);
          b.classList.toggle('text-slate-600', !selected);
          b.classList.toggle('border-brand-600', selected);
          b.classList.toggle('border-slate-200', !selected);
          b.classList.toggle('bg-transparent', !selected);
        }
        applyGroup();
      });
    }
    for (const btn of chipBtns) {
      btn.addEventListener('click', () => {
        activeChip = btn.getAttribute('data-chip-val') || 'all';
        for (const b of chipBtns) {
          const selected = b === btn;
          b.setAttribute('aria-pressed', String(selected));
          b.classList.toggle('border-brand-300', selected);
          b.classList.toggle('bg-brand-50', selected);
          b.classList.toggle('text-brand-700', selected);
          b.classList.toggle('border-slate-200', !selected);
          b.classList.toggle('bg-white', !selected);
          b.classList.toggle('text-slate-600', !selected);
        }
        applyGroup();
      });
    }
  }

  // Live availability search & quick filter chips on /availability
  const availRows = Array.from(document.querySelectorAll('[data-avail-row]'));
  const availSearch = document.querySelector('[data-avail-search]');
  const availChips = Array.from(document.querySelectorAll('[data-avail-chip]'));
  const availCount = document.querySelector('[data-avail-count]');
  if (availRows.length && (availSearch || availChips.length)) {
    let activeChip = 'all';
    const applyAvailFilters = () => {
      const q = (availSearch?.value ?? '').trim().toLowerCase();
      let shown = 0;
      for (const row of availRows) {
        const hay = row.getAttribute('data-search') ?? '';
        const isUnconfirmed = row.getAttribute('data-unconfirmed') === '1';
        const isTomorrow = row.getAttribute('data-tomorrow') === '1';
        const isBorrowed = row.getAttribute('data-borrowed') === '1';
        const chipMatch =
          activeChip === 'all' ||
          (activeChip === 'unconfirmed' && isUnconfirmed) ||
          (activeChip === 'tomorrow' && isTomorrow) ||
          (activeChip === 'borrowed' && isBorrowed);
        const textMatch = !q || hay.includes(q);
        const visible = chipMatch && textMatch;
        row.classList.toggle('hidden', !visible);
        if (visible) shown++;
      }
      if (availCount) availCount.textContent = String(shown);
    };

    availSearch?.addEventListener('input', applyAvailFilters);
    for (const chip of availChips) {
      chip.addEventListener('click', () => {
        activeChip = chip.getAttribute('data-avail-chip') || 'all';
        for (const c of availChips) {
          const selected = c === chip;
          c.setAttribute('aria-pressed', String(selected));
          c.classList.toggle('border-brand-300', selected);
          c.classList.toggle('bg-brand-50', selected);
          c.classList.toggle('text-brand-700', selected);
          c.classList.toggle('border-slate-200', !selected);
          c.classList.toggle('bg-white', !selected);
          c.classList.toggle('text-slate-600', !selected);
        }
        applyAvailFilters();
      });
    }
  }

  // Live driver search & quick filter chips on /drivers
  const driverRows = Array.from(document.querySelectorAll('[data-driver-row]'));
  const driverSearch = document.querySelector('[data-driver-search]');
  const driverChips = Array.from(document.querySelectorAll('[data-driver-chip]'));
  const driverCount = document.querySelector('[data-driver-count]');
  if (driverRows.length && (driverSearch || driverChips.length)) {
    let activeChip = 'all';
    const applyDriverFilters = () => {
      const q = (driverSearch?.value ?? '').trim().toLowerCase();
      let shown = 0;
      for (const row of driverRows) {
        const hay = row.getAttribute('data-search') ?? '';
        const status = row.getAttribute('data-status') ?? '';
        const isPending = row.getAttribute('data-pending') === '1';
        const isMissing = row.getAttribute('data-missing') === '1';
        const chipMatch =
          activeChip === 'all' ||
          (activeChip === 'pending' && isPending) ||
          (activeChip === 'missing' && isMissing) ||
          (activeChip === 'active' && status === 'active') ||
          (activeChip === 'onboarding' && status === 'onboarding');
        const textMatch = !q || hay.includes(q);
        const visible = chipMatch && textMatch;
        row.classList.toggle('hidden', !visible);
        if (visible) shown++;
      }
      if (driverCount) driverCount.textContent = String(shown);
    };

    driverSearch?.addEventListener('input', applyDriverFilters);
    for (const chip of driverChips) {
      chip.addEventListener('click', () => {
        activeChip = chip.getAttribute('data-driver-chip') || 'all';
        for (const c of driverChips) {
          const selected = c === chip;
          c.setAttribute('aria-pressed', String(selected));
          c.classList.toggle('border-brand-300', selected);
          c.classList.toggle('bg-brand-50', selected);
          c.classList.toggle('text-brand-700', selected);
          c.classList.toggle('border-slate-200', !selected);
          c.classList.toggle('bg-white', !selected);
          c.classList.toggle('text-slate-600', !selected);
        }
        applyDriverFilters();
      });
    }
  }

  // Drag-and-drop file upload zones with live count/size readout
  for (const zone of document.querySelectorAll('[data-dropzone]')) {
    const input = zone.querySelector('input[type="file"]');
    const summary = zone.querySelector('[data-file-summary]');
    if (!input) continue;
    const defaultText = summary?.textContent ?? '';
    const updateSummary = () => {
      if (!summary) return;
      const files = input.files ? Array.from(input.files) : [];
      if (!files.length) {
        summary.textContent = defaultText;
        return;
      }
      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      const mb = (totalBytes / (1024 * 1024)).toFixed(2);
      summary.textContent = `${files.length} file${files.length === 1 ? '' : 's'} selected (${mb} MB total).`;
    };
    input.addEventListener('change', updateSummary);
    for (const ev of ['dragenter', 'dragover']) {
      zone.addEventListener(ev, (e) => {
        e.preventDefault();
        zone.classList.add('border-brand-300', 'bg-brand-50/50');
      });
    }
    for (const ev of ['dragleave', 'drop']) {
      zone.addEventListener(ev, () => {
        zone.classList.remove('border-brand-300', 'bg-brand-50/50');
      });
    }
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      if (e.dataTransfer?.files?.length) {
        input.files = e.dataTransfer.files;
        updateSummary();
      }
    });
  }

  // Graceful fallback for existing HEIC/HEIF preview images in browsers that cannot decode HEIC inline (e.g. Chrome/Windows).
  for (const img of document.querySelectorAll('img[data-heic-preview]')) {
    const showFallback = () => {
      const target = img.closest('a') || img;
      target.classList.add('hidden');
      const fallback = target.parentElement?.querySelector('[data-heic-fallback]');
      if (fallback) fallback.classList.remove('hidden');
    };
    img.addEventListener('error', showFallback, { once: true });
    if (img.complete && img.naturalWidth === 0) showFallback();
  }

  // Client-side image optimization & HEIC/HEIF -> JPEG conversion before upload.
  // Converts HEIC/HEIF on browsers that can decode them (iOS/macOS Safari, WhatsApp iOS)
  // so photos preview everywhere, and compresses large JPEG/PNG phone photos (> 600 KB).
  const MAX_COMPRESS_EDGE = 1600;
  const COMPRESS_THRESHOLD = 600 * 1024;
  function isHeicFile(file) {
    const type = (file.type || '').toLowerCase();
    const name = (file.name || '').toLowerCase();
    return type === 'image/heic' || type === 'image/heif' || name.endsWith('.heic') || name.endsWith('.heif');
  }
  function isOptimizableImage(file) {
    const type = (file.type || '').toLowerCase();
    return isHeicFile(file) || (file.size > COMPRESS_THRESHOLD && ['image/jpeg', 'image/png'].includes(type));
  }
  async function decodeImageSource(file) {
    if (typeof createImageBitmap === 'function') {
      try {
        const bm = await createImageBitmap(file);
        return { source: bm, width: bm.width, height: bm.height, close: () => bm.close?.() };
      } catch {}
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = 'async';
      await new Promise((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = reject;
        img.src = url;
      });
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
    } catch (err) {
      URL.revokeObjectURL(url);
      throw err;
    }
  }
  async function compressImageFile(file) {
    if (!file || !isOptimizableImage(file)) return file;
    const forceJpeg = isHeicFile(file);
    let decoded;
    try {
      decoded = await decodeImageSource(file);
      const scale = Math.min(1, MAX_COMPRESS_EDGE / Math.max(decoded.width, decoded.height));
      const targetW = Math.max(1, Math.round(decoded.width * scale));
      const targetH = Math.max(1, Math.round(decoded.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return file;
      ctx.drawImage(decoded.source, 0, 0, targetW, targetH);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
      if (!blob) return file;
      if (!forceJpeg && blob.size >= file.size) return file;
      const outName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
      return new File([blob], outName, { type: 'image/jpeg', lastModified: Date.now() });
    } catch {
      return file;
    } finally {
      decoded?.close?.();
    }
  }

  for (const input of document.querySelectorAll('input[type="file"]')) {
    const accept = (input.getAttribute('accept') || '').toLowerCase();
    if (!accept.includes('image/jpeg') && !accept.includes('image/png') && !accept.includes('heic')) continue;
    if (typeof DataTransfer === 'undefined') continue;

    input.addEventListener('change', async () => {
      if (input.dataset.compressed === '1') {
        input.dataset.compressed = '';
        return;
      }
      const files = input.files ? Array.from(input.files) : [];
      if (!files.some(isOptimizableImage)) {
        return;
      }
      const hasHeic = files.some(isHeicFile);
      const statusEl = input.parentElement?.querySelector('[data-compress-status]');
      const note =
        statusEl ||
        (() => {
          const el = document.createElement('span');
          el.setAttribute('data-compress-status', '1');
          el.setAttribute('role', 'status');
          el.className = 'block text-[11px] font-medium text-brand-700';
          input.insertAdjacentElement('afterend', el);
          return el;
        })();
      note.textContent = hasHeic ? 'Converting HEIC/HEIF photo to JPEG...' : 'Optimizing photo for faster upload...';
      const origTotal = files.reduce((s, f) => s + f.size, 0);
      const nextFiles = await Promise.all(files.map(compressImageFile));
      if (nextFiles.every((f, idx) => f === files[idx])) {
        note.textContent = '';
        return;
      }
      const newTotal = nextFiles.reduce((s, f) => s + f.size, 0);
      const dt = new DataTransfer();
      for (const f of nextFiles) dt.items.add(f);
      input.dataset.compressed = '1';
      input.files = dt.files;
      note.textContent = hasHeic
        ? `Converted to JPEG (${(origTotal / (1024 * 1024)).toFixed(1)} MB → ${(newTotal / (1024 * 1024)).toFixed(1)} MB).`
        : `Photo optimized (${(origTotal / (1024 * 1024)).toFixed(1)} MB → ${(newTotal / (1024 * 1024)).toFixed(1)} MB).`;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  // Styled confirmation dialog for destructive forms (e.g. Delete Driver)
  const confirmDialog = document.getElementById('confirm-delete-dialog');
  const confirmTitle = document.getElementById('confirm-delete-title');
  const confirmBody = document.getElementById('confirm-delete-body');
  const confirmCancel = document.getElementById('confirm-delete-cancel');
  const confirmSubmit = document.getElementById('confirm-delete-submit');
  let pendingConfirmForm = null;

  if (confirmDialog && typeof confirmDialog.showModal === 'function') {
    for (const form of document.querySelectorAll('form[data-confirm-body]')) {
      form.addEventListener('submit', (e) => {
        if (form.dataset.confirmed === '1') {
          form.dataset.confirmed = '';
          return;
        }
        e.preventDefault();
        pendingConfirmForm = form;
        if (confirmTitle) confirmTitle.textContent = form.getAttribute('data-confirm-title') || 'Confirm Deletion';
        if (confirmBody) confirmBody.textContent = form.getAttribute('data-confirm-body') || '';
        if (confirmSubmit) confirmSubmit.textContent = form.getAttribute('data-confirm-label') || 'Yes, Delete Permanently';
        confirmDialog.showModal();
      });
    }
    confirmCancel?.addEventListener('click', () => {
      pendingConfirmForm = null;
      confirmDialog.close();
    });
    confirmDialog.addEventListener('cancel', () => {
      pendingConfirmForm = null;
    });
    confirmSubmit?.addEventListener('click', () => {
      const form = pendingConfirmForm;
      pendingConfirmForm = null;
      confirmDialog.close();
      if (form) {
        form.dataset.confirmed = '1';
        form.submit();
      }
    });
  }

  // Toggle Station selector based on Admin vs Supervisor role on /users
  for (const roleSelect of document.querySelectorAll('select[data-role-select]')) {
    const form = roleSelect.closest('form');
    if (!form) continue;
    const stationWrap = form.querySelector('[data-role-station]');
    const allStationsNote = form.querySelector('[data-role-all-stations]');
    const stationSelect = stationWrap?.querySelector('select[name="station"]');
    const syncRoleUi = () => {
      const isAdmin = roleSelect.value === 'admin';
      if (stationWrap) stationWrap.classList.toggle('hidden', isAdmin);
      if (allStationsNote) allStationsNote.classList.toggle('hidden', !isAdmin);
      if (stationSelect) {
        stationSelect.required = !isAdmin;
        stationSelect.disabled = isAdmin;
      }
    };
    roleSelect.addEventListener('change', syncRoleUi);
    syncRoleUi();
  }

  // In-page agreement reader modal on /onboard/:token so reading never loses typed fields or attached photos
  const readerDialog = document.getElementById('contract-reader-dialog');
  const readerTitle = document.getElementById('contract-reader-title');
  const readerBody = document.getElementById('contract-reader-body');
  const readerPdf = document.getElementById('contract-reader-pdf');
  const readerDownload = document.getElementById('contract-reader-download');
  const closeReader = () => readerDialog?.close();
  if (readerDialog && typeof readerDialog.showModal === 'function') {
    for (const link of document.querySelectorAll('[data-read-contract-modal]')) {
      link.addEventListener('click', (e) => {
        const docId = link.getAttribute('data-read-contract-modal');
        const tpl = docId ? document.getElementById(`contract-reader-data-${docId}`) : null;
        if (!tpl || !readerBody) return;
        e.preventDefault();
        if (readerTitle) readerTitle.textContent = link.getAttribute('data-contract-title') || 'Agreement';
        if (readerPdf) readerPdf.setAttribute('href', link.getAttribute('data-contract-pdf') || '#');
        if (readerDownload) readerDownload.setAttribute('href', link.getAttribute('data-contract-download') || '#');
        readerBody.innerHTML = '';
        readerBody.appendChild(tpl.content.cloneNode(true));
        readerBody.scrollTop = 0;
        readerDialog.showModal();
      });
    }
    document.getElementById('contract-reader-close')?.addEventListener('click', closeReader);
    document.getElementById('contract-reader-close-top')?.addEventListener('click', closeReader);
    readerDialog.addEventListener('click', (e) => {
      if (e.target === readerDialog) closeReader();
    });
  }

  // Dispatch split toggle (only show split fields when kind === 'Split')
  const eventKind = document.getElementById('dispatch-event-kind');
  const splitFields = document.getElementById('dispatch-split-fields');
  if (eventKind && splitFields) {
    const syncEventKind = () => {
      const isSplit = eventKind.value === 'Split';
      splitFields.classList.toggle('hidden', !isSplit);
      for (const el of splitFields.querySelectorAll('select, input')) {
        el.required = isSplit;
      }
    };
    eventKind.addEventListener('change', syncEventKind);
    syncEventKind();
  }

  // Sync "Own van" option label on Dispatch forms with selected driver's auto-named own van (e.g. AK01)
  for (const driverSelect of document.querySelectorAll('select[data-own-van-driver]')) {
    const form = driverSelect.closest('form');
    const vanSelect = form?.querySelector('select[data-own-van-select]');
    const ownOption = vanSelect?.querySelector('option[value="own"]');
    if (!ownOption) continue;
    const syncOwnVanLabel = () => {
      const selected = driverSelect.selectedOptions?.[0];
      const ownCode = selected?.getAttribute('data-own-van') || '';
      ownOption.textContent = ownCode ? `${ownCode} · Own van` : 'Own van';
    };
    driverSelect.addEventListener('change', syncOwnVanLabel);
    syncOwnVanLabel();
  }

  // Fleet 3-section dropdown pickers + search/station filtering (rebuilds options so iPad/Safari hides filtered items cleanly)
  const fleetSections = Array.from(document.querySelectorAll('[data-fleet-section]'));
  if (fleetSections.length) {
    const fleetSearch = document.querySelector('[data-filter-search="fleet"]');
    const fleetStationBtns = Array.from(document.querySelectorAll('[data-filter-station="fleet"]'));
    const fleetTotalCount = document.querySelector('[data-filter-count="fleet"]');
    let activeFleetStation = 'all';

    const sectionControllers = fleetSections.map((section) => {
      const key = section.getAttribute('data-fleet-section') || '';
      const picker = section.querySelector(`[data-fleet-picker="${key}"]`);
      const details = Array.from(section.querySelectorAll(`[data-fleet-detail="${key}"]`));
      const emptyMsg = section.querySelector(`[data-fleet-empty="${key}"]`);
      const countEl = section.querySelector(`[data-fleet-section-count="${key}"]`);
      const baseOptions = picker
        ? Array.from(picker.querySelectorAll('option[data-fleet-option]')).map((opt) => ({
            value: opt.value,
            label: opt.textContent || '',
            station: opt.getAttribute('data-station') || '',
            search: opt.getAttribute('data-search') || '',
          }))
        : [];
      const emptyOptionText = !baseOptions.length && picker?.options[0] ? picker.options[0].textContent || 'No vans' : 'No matching vans';

      const syncSelectedDetail = () => {
        const chosen = picker && !picker.disabled ? picker.value : '';
        for (const panel of details) {
          const match = Boolean(chosen) && panel.getAttribute('data-fleet-value') === chosen;
          panel.classList.toggle('hidden', !match);
        }
      };

      const applySectionFilter = (q, stationVal) => {
        if (!picker) return 0;
        if (!baseOptions.length) {
          syncSelectedDetail();
          return 0;
        }
        const prev = picker.value;
        const matching = baseOptions.filter((opt) => {
          const matchText = !q || opt.search.includes(q);
          const matchStation = stationVal === 'all' || opt.station === stationVal;
          return matchText && matchStation;
        });

        picker.innerHTML = '';
        if (matching.length === 0) {
          const placeholder = document.createElement('option');
          placeholder.value = '';
          placeholder.textContent = emptyOptionText;
          picker.appendChild(placeholder);
          picker.disabled = true;
        } else {
          picker.disabled = false;
          const keepPrev = matching.some((opt) => opt.value === prev);
          const nextValue = keepPrev ? prev : matching[0].value;
          for (const opt of matching) {
            const el = document.createElement('option');
            el.value = opt.value;
            el.textContent = opt.label;
            el.setAttribute('data-fleet-option', key);
            el.setAttribute('data-station', opt.station);
            el.setAttribute('data-search', opt.search);
            el.selected = opt.value === nextValue;
            picker.appendChild(el);
          }
          picker.value = nextValue;
        }

        if (countEl) countEl.textContent = String(matching.length);
        if (emptyMsg) emptyMsg.classList.toggle('hidden', matching.length > 0);
        syncSelectedDetail();
        return matching.length;
      };

      picker?.addEventListener('change', syncSelectedDetail);

      const selectByValue = (val) => {
        if (!picker || !baseOptions.some((o) => o.value === val)) return false;
        if (!Array.from(picker.options).some((o) => o.value === val)) {
          // Clear active filters if deep-linked to a specific van
          if (fleetSearch) fleetSearch.value = '';
          activeFleetStation = 'all';
          for (const b of fleetStationBtns) {
            const isAll = (b.getAttribute('data-station-val') || '') === 'all';
            b.setAttribute('aria-pressed', String(isAll));
            b.classList.toggle('bg-brand-600', isAll);
            b.classList.toggle('text-white', isAll);
            b.classList.toggle('shadow-xs', isAll);
            b.classList.toggle('text-slate-600', !isAll);
            b.classList.toggle('border-brand-600', isAll);
            b.classList.toggle('border-slate-200', !isAll);
            b.classList.toggle('bg-transparent', !isAll);
          }
          applyAllFleetFilters();
        }
        picker.value = val;
        syncSelectedDetail();
        const target = details.find((d) => d.getAttribute('data-fleet-value') === val);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return true;
      };

      return { applySectionFilter, syncSelectedDetail, selectByValue };
    });

    const applyAllFleetFilters = () => {
      const q = (fleetSearch?.value ?? '').trim().toLowerCase();
      let total = 0;
      for (const ctrl of sectionControllers) {
        total += ctrl.applySectionFilter(q, activeFleetStation);
      }
      if (fleetTotalCount) fleetTotalCount.textContent = String(total);
    };

    fleetSearch?.addEventListener('input', applyAllFleetFilters);
    for (const btn of fleetStationBtns) {
      btn.addEventListener('click', () => {
        activeFleetStation = btn.getAttribute('data-station-val') || 'all';
        for (const b of fleetStationBtns) {
          const selected = b === btn;
          b.setAttribute('aria-pressed', String(selected));
          b.classList.toggle('bg-brand-600', selected);
          b.classList.toggle('text-white', selected);
          b.classList.toggle('shadow-xs', selected);
          b.classList.toggle('text-slate-600', !selected);
          b.classList.toggle('border-brand-600', selected);
          b.classList.toggle('border-slate-200', !selected);
          b.classList.toggle('bg-transparent', !selected);
        }
        applyAllFleetFilters();
      });
    }

    const syncFleetFromHash = () => {
      const hashId = (window.location.hash || '').replace(/^#/, '');
      if (!hashId) return;
      for (const ctrl of sectionControllers) {
        if (ctrl.selectByValue(hashId)) break;
      }
    };
    syncFleetFromHash();
    window.addEventListener('hashchange', syncFleetFromHash);
  }
})();
