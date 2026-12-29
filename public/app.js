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

  // Conditional own-van fields and universal contract requirement on driver onboarding
  const vehicleChoices = document.querySelectorAll('input[name="vehicle_choice"]');
  const ownVanFields = document.getElementById('own-van-fields');
  const anyContractsRequired = Boolean(document.querySelector('input[name^="contract_"]'));

  function syncVehicleUi() {
    const selected = document.querySelector('input[name="vehicle_choice"]:checked')?.value;
    const isOwn = selected === 'own';

    if (ownVanFields) {
      ownVanFields.classList.toggle('hidden', !isOwn);
      for (const input of ownVanFields.querySelectorAll('input[data-own-required], select[data-own-required]')) {
        input.required = isOwn;
      }
    }

    const signature = document.querySelector('input[name="signature_name"]');
    const consent = document.querySelector('input[name="signature_consent"]');
    if (signature) signature.required = anyContractsRequired;
    if (consent) consent.required = anyContractsRequired;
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

  // Loading button states for slow forms (OCR / Bulk PDF import / Personalize)
  for (const form of document.querySelectorAll('form[data-loading-text]')) {
    if (form.hasAttribute('data-onboarding-form')) continue;
    form.addEventListener('submit', (e) => {
      if (e.defaultPrevented) return;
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

  // Onboarding form: live signature check + async submit so errors never wipe fields or attached files
  const onboardForm = document.querySelector('form[data-onboarding-form]');
  if (onboardForm) {
    const errorBanner = document.getElementById('onboard-error-banner');
    const errorMsgEl = errorBanner?.querySelector('[data-onboard-error-msg]');
    const nameInput = onboardForm.querySelector('input[name="name"]');
    const sigInput = onboardForm.querySelector('input[name="signature_name"]');
    const sigMatchMsg = onboardForm.querySelector('[data-signature-match-msg]');
    const frontInput = onboardForm.querySelector('input[name="front"]');
    const backInput = onboardForm.querySelector('input[name="back"]');
    const submitBtn = onboardForm.querySelector('button[type="submit"], button:not([type])');
    const origBtnText = submitBtn?.textContent || 'Submit Onboarding Details';
    const loadingText = onboardForm.getAttribute('data-loading-text') || 'Encrypting & submitting...';

    const normalizeName = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();

    const syncSignatureLive = () => {
      if (!sigInput || !nameInput || !sigMatchMsg) return true;
      const legal = nameInput.value || '';
      const typed = sigInput.value || '';
      if (!typed.trim()) {
        sigMatchMsg.classList.add('hidden');
        sigInput.classList.remove('border-rose-400', 'border-emerald-500');
        return false;
      }
      const matches = normalizeName(typed) === normalizeName(legal);
      sigMatchMsg.classList.remove('hidden');
      sigMatchMsg.classList.toggle('text-emerald-700', matches);
      sigMatchMsg.classList.toggle('text-rose-600', !matches);
      sigMatchMsg.textContent = matches
        ? 'Signature matches your legal name.'
        : `Signature must match "${legal.trim()}" above.`;
      sigInput.classList.toggle('border-rose-400', !matches);
      sigInput.classList.toggle('border-emerald-500', matches);
      return matches;
    };

    sigInput?.addEventListener('input', syncSignatureLive);
    nameInput?.addEventListener('input', syncSignatureLive);

    const showOnboardError = (msg, focusEl) => {
      if (errorBanner && errorMsgEl) {
        errorMsgEl.textContent = msg;
        errorBanner.classList.remove('hidden');
      }
      if (focusEl && typeof focusEl.focus === 'function') {
        focusEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        focusEl.focus();
      } else {
        errorBanner?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    };

    const setBusy = (busy) => {
      if (submitBtn) {
        submitBtn.disabled = busy;
        submitBtn.textContent = busy ? loadingText : origBtnText;
      }
      const existingNote = onboardForm.querySelector('[data-loading-note]');
      if (busy && !existingNote && submitBtn) {
        const note = document.createElement('p');
        note.setAttribute('data-loading-note', '1');
        note.setAttribute('role', 'status');
        note.className = 'mt-2 text-xs font-medium text-brand-700';
        note.textContent = 'Uploading securely — please keep this page open until it finishes.';
        submitBtn.parentElement?.appendChild(note);
      } else if (!busy && existingNote) {
        existingNote.remove();
      }
    };

    window.addEventListener('pageshow', () => setBusy(false));

    onboardForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (errorBanner) errorBanner.classList.add('hidden');

      if (!onboardForm.reportValidity()) return;

      const hasFront = Boolean(frontInput?.files?.length);
      const hasBack = Boolean(backInput?.files?.length);
      if (hasFront !== hasBack) {
        showOnboardError('Please upload both front and back driver’s licence photos together.', hasFront ? backInput : frontInput);
        return;
      }

      if (sigInput && (sigInput.required || sigInput.value.trim())) {
        if (!syncSignatureLive()) {
          showOnboardError(
            `Electronic signature name must match your legal name ("${(nameInput?.value || '').trim()}").`,
            sigInput,
          );
          return;
        }
      }

      setBusy(true);
      try {
        const res = await fetch(onboardForm.action, {
          method: 'POST',
          body: new FormData(onboardForm),
          headers: { 'X-Flyvan-Async': '1' },
        });
        const data = await res.json().catch(() => null);
        if (data?.ok && data.redirect) {
          window.location.assign(data.redirect);
          return;
        }
        setBusy(false);
        showOnboardError(
          data?.error || 'Could not submit onboarding details. Please check your entries and try again.',
          sigInput && data?.error?.toLowerCase().includes('signature') ? sigInput : null,
        );
      } catch {
        setBusy(false);
        showOnboardError('Network error while submitting. Your details and photos are still attached — please try again.');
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

  // Live auto-save, custom dropdown menu (with properly greyed-out Yes), & cross-station sync on /availability
  const availChoices = [
    ['Unconfirmed', '—'],
    ['Available', 'Yes'],
    ['Unavailable', 'No'],
  ];
  const availLabelFor = (val) => availChoices.find(([v]) => v === val)?.[1] || '—';
  const syncTriggerLabel = (sel) => {
    const labelEl = sel.closest('[data-avail-cell-wrap]')?.querySelector('[data-avail-trigger-label]');
    if (labelEl) labelEl.textContent = availLabelFor(sel.value);
  };

  let activeMenuTrigger = null;
  const availMenu = document.createElement('div');
  availMenu.id = 'avail-cell-menu';
  availMenu.className = 'avail-cell-menu hidden';
  availMenu.setAttribute('role', 'listbox');
  document.body.appendChild(availMenu);

  const closeAvailMenu = () => {
    availMenu.classList.add('hidden');
    availMenu.innerHTML = '';
    if (activeMenuTrigger) {
      activeMenuTrigger.setAttribute('aria-expanded', 'false');
      activeMenuTrigger = null;
    }
  };

  const availCells = Array.from(document.querySelectorAll('select[data-avail-cell]'));
  const saveAvailCell = async (sel, nextVal) => {
    const driverId = sel.getAttribute('data-driver-id') || '';
    const station = sel.getAttribute('data-station') || '';
    const day = sel.getAttribute('data-day') || '';
    const prevVal = sel.dataset.prevValue || 'Unconfirmed';
    const trigger = sel.closest('[data-avail-cell-wrap]')?.querySelector('[data-avail-trigger]');
    const statusEl = document.querySelector(`[data-avail-save-status="${station}"]`);
    const errEl = document.querySelector(`[data-avail-station-error="${station}"]`);
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
    if (statusEl) statusEl.textContent = 'Saving...';
    sel.value = nextVal;
    syncTriggerLabel(sel);
    sel.disabled = true;
    if (trigger) trigger.disabled = true;

    const fd = new FormData();
    fd.set('mode', 'cell');
    fd.set('station', station);
    fd.set('driver_id', driverId);
    fd.set('date', day);
    fd.set('availability', nextVal);

    try {
      const res = await fetch('/availability', {
        method: 'POST',
        headers: { 'X-Flyvan-Async': '1' },
        body: fd,
      });
      const data = await res.json();
      if (!res.ok || !data?.ok) {
        sel.value = prevVal;
        syncTriggerLabel(sel);
        if (statusEl) statusEl.textContent = '';
        if (errEl) {
          errEl.textContent = data?.error || 'Could not save availability.';
          errEl.classList.remove('hidden');
        }
        return;
      }
      sel.dataset.prevValue = data.status;
      sel.value = data.status;
      syncTriggerLabel(sel);
      if (statusEl) statusEl.textContent = 'Saved';

      const totalEl = document.querySelector(`[data-avail-day-total="${station}|${day}"]`);
      if (totalEl) totalEl.textContent = `${data.dayTotal} yes`;

      const row = sel.closest('tr[data-avail-row]');
      if (row) {
        const rowSelects = Array.from(row.querySelectorAll('select[data-avail-cell]'));
        row.setAttribute('data-unconfirmed', rowSelects.some((s) => s.value === 'Unconfirmed') ? '1' : '0');
        if (sel.getAttribute('data-is-tomorrow') === '1') {
          row.setAttribute('data-tomorrow', data.status === 'Available' ? '1' : '0');
        }
      }

      // Sync other station's cell(s) and parent station Unavailable state on the same page
      if (data.parentStationUpdate) {
        const parentSt = data.parentStationUpdate.station;
        const parentTotalEl = document.querySelector(`[data-avail-day-total="${parentSt}|${day}"]`);
        if (parentTotalEl) parentTotalEl.textContent = `${data.parentStationUpdate.dayTotal} yes`;
      }
      const availWraps = Array.from(document.querySelectorAll('[data-avail-cell-wrap]'));
      for (const wrap of availWraps) {
        const wrapStation = wrap.getAttribute('data-station') || '';
        if (wrapStation === station) continue;
        if (wrap.getAttribute('data-driver-id') !== driverId || wrap.getAttribute('data-day') !== day) continue;
        const other = wrap.querySelector('select[data-avail-cell]');
        const yesOpt = other?.querySelector('option[value="Available"]');
        const badge = wrap.querySelector('[data-avail-conflict-badge]');
        if (data.parentStationUpdate && wrapStation === data.parentStationUpdate.station && other) {
          other.value = data.parentStationUpdate.status;
          other.dataset.prevValue = data.parentStationUpdate.status;
          syncTriggerLabel(other);
          const parentRow = other.closest('tr[data-avail-row]');
          if (parentRow) {
            const pSelects = Array.from(parentRow.querySelectorAll('select[data-avail-cell]'));
            parentRow.setAttribute('data-unconfirmed', pSelects.some((s) => s.value === 'Unconfirmed') ? '1' : '0');
            if (other.getAttribute('data-is-tomorrow') === '1') {
              parentRow.setAttribute('data-tomorrow', '0');
            }
          }
        }
        if (data.status === 'Available') {
          if (yesOpt && other && other.value !== 'Available') {
            yesOpt.disabled = true;
            yesOpt.textContent = 'Yes';
          }
          if (badge) {
            badge.textContent = `@${station}`;
            badge.classList.remove('hidden');
          }
        } else if (wrap.getAttribute('data-has-route-other') !== station) {
          if (yesOpt) {
            yesOpt.disabled = false;
            yesOpt.textContent = 'Yes';
          }
          if (badge) {
            badge.textContent = '';
            badge.classList.add('hidden');
          }
        }
      }

      if (data.tomorrowUpdate) {
        const drvBox = document.getElementById('whatsapp-avail-summary');
        if (drvBox && 'value' in drvBox) drvBox.value = data.tomorrowUpdate.summary;
        const fltBox = document.getElementById('whatsapp-fleet-avail-summary');
        if (fltBox && 'value' in fltBox) fltBox.value = data.tomorrowUpdate.fleetSummary;
        for (const [stName, count] of Object.entries(data.tomorrowUpdate.driverCounts || {})) {
          const valEl = document.querySelector(`[data-avail-tomorrow-driver-stat="${stName}"] .text-2xl`);
          if (valEl) valEl.textContent = String(count);
        }
        for (const [stName, count] of Object.entries(data.tomorrowUpdate.fleetCounts || {})) {
          const valEl = document.querySelector(`[data-avail-tomorrow-fleet-stat="${stName}"] .text-2xl`);
          if (valEl) valEl.textContent = String(count);
        }
      }
    } catch {
      sel.value = prevVal;
      syncTriggerLabel(sel);
      if (statusEl) statusEl.textContent = '';
      if (errEl) {
        errEl.textContent = 'Network error. Please try again.';
        errEl.classList.remove('hidden');
      }
    } finally {
      sel.disabled = false;
      if (trigger) trigger.disabled = false;
    }
  };

  for (const sel of availCells) {
    sel.dataset.prevValue = sel.value;
    syncTriggerLabel(sel);
    sel.addEventListener('change', () => saveAvailCell(sel, sel.value));
    const wrap = sel.closest('[data-avail-cell-wrap]');
    const trigger = wrap?.querySelector('button[data-avail-trigger]');
    trigger?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (trigger.disabled) return;
      if (activeMenuTrigger === trigger) {
        closeAvailMenu();
        return;
      }
      closeAvailMenu();
      activeMenuTrigger = trigger;
      trigger.setAttribute('aria-expanded', 'true');

      const yesDisabled = Boolean(sel.querySelector('option[value="Available"]')?.disabled);
      availMenu.innerHTML = '';
      for (const [val, label] of availChoices) {
        const optBtn = document.createElement('button');
        optBtn.type = 'button';
        optBtn.className = 'avail-menu-opt';
        optBtn.setAttribute('role', 'option');
        optBtn.textContent = label;
        const isSelected = sel.value === val;
        optBtn.setAttribute('aria-selected', String(isSelected));
        if (isSelected) optBtn.setAttribute('data-selected', 'true');
        if (val === 'Available' && yesDisabled) {
          optBtn.disabled = true;
        } else {
          optBtn.addEventListener('click', () => {
            closeAvailMenu();
            if (val !== sel.value) {
              saveAvailCell(sel, val);
            }
          });
        }
        availMenu.appendChild(optBtn);
      }

      const rect = trigger.getBoundingClientRect();
      availMenu.style.minWidth = `${Math.max(rect.width, 108)}px`;
      availMenu.classList.remove('hidden');
      const menuRect = availMenu.getBoundingClientRect();
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuRect.width - 8));
      const openAbove = rect.bottom + menuRect.height + 10 > window.innerHeight && rect.top > menuRect.height + 10;
      const top = openAbove ? rect.top - menuRect.height - 4 : rect.bottom + 4;
      availMenu.style.left = `${left}px`;
      availMenu.style.top = `${top}px`;
    });
  }

  if (availCells.length > 0) {
    document.addEventListener('click', (e) => {
      if (!activeMenuTrigger) return;
      if (availMenu.contains(e.target) || activeMenuTrigger.contains(e.target)) return;
      closeAvailMenu();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAvailMenu();
    });
    window.addEventListener('scroll', closeAvailMenu, { passive: true, capture: true });
    window.addEventListener('resize', closeAvailMenu, { passive: true });
  }

  // Filter Pull Driver from Other Station list dynamically when Pull To Station changes
  const pullStationSel = document.querySelector('select[data-pull-station]');
  const pullDriverSel = document.querySelector('select[data-pull-driver]');
  if (pullStationSel && pullDriverSel) {
    let catalog = [];
    try {
      catalog = JSON.parse(pullDriverSel.getAttribute('data-pull-drivers') || '[]');
    } catch {
      catalog = [];
    }
    const syncPullDrivers = () => {
      const targetStation = pullStationSel.value;
      const filtered = catalog.filter((d) => d.station !== targetStation);
      pullDriverSel.innerHTML = '';
      if (filtered.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No active drivers at other station';
        opt.disabled = true;
        opt.selected = true;
        pullDriverSel.appendChild(opt);
        return;
      }
      for (const d of filtered) {
        const opt = document.createElement('option');
        opt.value = d.id;
        opt.textContent = `${d.name} · ${d.station}`;
        pullDriverSel.appendChild(opt);
      }
    };
    pullStationSel.addEventListener('change', syncPullDrivers);
    syncPullDrivers();
  }

  // Live driver search, quick filter chips, header sorting, expand toggle & inline Status/Insurance auto-save on /drivers
  const driverList = document.querySelector('[data-driver-list]');
  const driverRows = Array.from(document.querySelectorAll('[data-driver-row]'));
  const driverSearch = document.querySelector('[data-driver-search]');
  const driverChips = Array.from(document.querySelectorAll('[data-driver-chip]'));
  const driverCount = document.querySelector('[data-driver-count]');
  const driverSortBtns = Array.from(document.querySelectorAll('[data-driver-sort]'));

  if (driverRows.length) {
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

    // Header click sorting (ascending on first click, descending on second click)
    let activeSortCol = '';
    let activeSortDir = 'asc';
    for (const btn of driverSortBtns) {
      btn.addEventListener('click', () => {
        if (!driverList) return;
        const col = btn.getAttribute('data-driver-sort') || '';
        if (!col) return;
        if (activeSortCol === col) {
          activeSortDir = activeSortDir === 'asc' ? 'desc' : 'asc';
        } else {
          activeSortCol = col;
          activeSortDir = 'asc';
        }
        for (const b of driverSortBtns) {
          const ind = b.querySelector('[data-sort-indicator]');
          const isMe = b === btn;
          if (ind) {
            ind.textContent = isMe ? (activeSortDir === 'asc' ? '↑' : '↓') : '⇅';
            ind.classList.toggle('opacity-100', isMe);
            ind.classList.toggle('opacity-75', !isMe);
          }
        }
        const attr = `data-sort-${col}`;
        const sorted = [...driverRows].sort((a, b) => {
          const av = (a.getAttribute(attr) || '').trim();
          const bv = (b.getAttribute(attr) || '').trim();
          if (!av && bv) return 1;
          if (av && !bv) return -1;
          const cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' });
          return activeSortDir === 'asc' ? cmp : -cmp;
        });
        for (const row of sorted) driverList.appendChild(row);
      });
    }

    // Row click / expand button toggles details#<driver-id>
    for (const trigger of document.querySelectorAll('[data-driver-toggle]')) {
      const toggleRow = () => {
        const id = trigger.getAttribute('data-driver-toggle');
        if (!id) return;
        const details = document.getElementById(`driver-${id}`);
        if (!details) return;
        details.open = !details.open;
        const expandBtn = details.closest('[data-driver-row]')?.querySelector(`button[data-driver-toggle="${id}"]`);
        if (expandBtn) {
          expandBtn.textContent = details.open ? '▴' : '▾';
          expandBtn.setAttribute('aria-expanded', String(details.open));
        }
      };
      trigger.addEventListener('click', toggleRow);
      if (trigger.tagName !== 'BUTTON') {
        trigger.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleRow();
          }
        });
      }
    }

    // Inline Status & Insurance selects: color sync + instant background save on change
    const syncSelectTone = (sel) => {
      if (!sel) return;
      sel.classList.remove('pill-select-green', 'pill-select-amber', 'pill-select-red', 'pill-select-slate');
      if (sel.name === 'insurance') {
        sel.classList.add(sel.value === 'Added' ? 'pill-select-green' : 'pill-select-red');
      } else if (sel.name === 'status') {
        sel.classList.add(
          sel.value === 'Active'
            ? 'pill-select-green'
            : sel.value === 'Onboarding'
              ? 'pill-select-amber'
              : sel.value === 'Quit'
                ? 'pill-select-red'
                : 'pill-select-slate',
        );
      }
    };

    for (const form of document.querySelectorAll('form[data-driver-quick-form]')) {
      const row = form.closest('[data-driver-row]');
      const statusSel = form.querySelector('select[name="status"]');
      const insSel = form.querySelector('select[name="insurance"]');
      const saveBtn = form.querySelector('[data-quick-save-btn]');

      const saveInline = async () => {
        if (statusSel && row) {
          row.setAttribute('data-status', statusSel.value.toLowerCase());
          row.setAttribute('data-sort-status', statusSel.value.toLowerCase());
        }
        if (insSel && row) {
          row.setAttribute('data-sort-insurance', insSel.value.toLowerCase());
        }
        syncSelectTone(statusSel);
        syncSelectTone(insSel);
        if (saveBtn) {
          saveBtn.disabled = true;
          saveBtn.textContent = '...';
        }
        try {
          const res = await fetch(form.action, {
            method: 'POST',
            body: new FormData(form),
            credentials: 'same-origin',
            headers: { 'x-requested-with': 'fetch' },
          });
          if (!res.ok) throw new Error('Save failed');
          if (saveBtn) {
            saveBtn.textContent = 'Saved ✓';
            saveBtn.classList.remove('bg-slate-800', 'hover:bg-slate-900');
            saveBtn.classList.add('bg-emerald-700');
            setTimeout(() => {
              if (saveBtn.textContent === 'Saved ✓') {
                saveBtn.textContent = 'Save';
                saveBtn.classList.remove('bg-emerald-700');
                saveBtn.classList.add('bg-slate-800', 'hover:bg-slate-900');
              }
            }, 1800);
          }
          applyDriverFilters();
        } catch {
          if (saveBtn) saveBtn.textContent = 'Retry';
        } finally {
          if (saveBtn) saveBtn.disabled = false;
        }
      };

      statusSel?.addEventListener('change', saveInline);
      insSel?.addEventListener('change', saveInline);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        void saveInline();
      });
    }
  }

  // Generic sortable & filterable DataTables across Fleet, Finance, Audit Log, and Drivers
  const parseSortToken = (text) => {
    const clean = (text || '').trim();
    if (!clean || clean === '—') return { empty: true, num: null, text: '' };
    const numeric = clean.replace(/[$,%\s]/g, '').replace(/,/g, '');
    if (/^-?\d+(?:\.\d+)?$/.test(numeric)) {
      return { empty: false, num: Number(numeric), text: clean.toLowerCase() };
    }
    return { empty: false, num: null, text: clean.toLowerCase() };
  };

  for (const wrap of document.querySelectorAll('[data-table-wrap]')) {
    const table = wrap.querySelector('table[data-sort-table]');
    const tbody = wrap.querySelector('tbody');
    const filterInput = wrap.querySelector('[data-table-filter]');
    const countEl = wrap.querySelector('[data-table-count]');
    const rows = tbody ? Array.from(tbody.querySelectorAll('tr')) : [];

    if (filterInput && rows.length) {
      filterInput.addEventListener('input', () => {
        const q = filterInput.value.trim().toLowerCase();
        let shown = 0;
        for (const tr of rows) {
          const match = !q || (tr.textContent || '').toLowerCase().includes(q);
          tr.classList.toggle('hidden', !match);
          if (match) shown++;
        }
        if (countEl) countEl.textContent = String(shown);
      });
    }

    if (table && tbody && rows.length > 1) {
      const sortBtns = Array.from(table.querySelectorAll('[data-sort-th]'));
      let activeCol = -1;
      let activeDir = 'asc';
      for (const btn of sortBtns) {
        btn.addEventListener('click', () => {
          const colIdx = Number(btn.getAttribute('data-sort-th'));
          if (activeCol === colIdx) {
            activeDir = activeDir === 'asc' ? 'desc' : 'asc';
          } else {
            activeCol = colIdx;
            activeDir = 'asc';
          }
          for (const b of sortBtns) {
            const ind = b.querySelector('[data-sort-indicator]');
            const isMe = b === btn;
            if (ind) {
              ind.textContent = isMe ? (activeDir === 'asc' ? '↑' : '↓') : '⇅';
              ind.classList.toggle('opacity-100', isMe);
              ind.classList.toggle('opacity-60', !isMe);
            }
          }
          const sorted = [...rows].sort((a, b) => {
            const av = parseSortToken(a.children[colIdx]?.textContent || '');
            const bv = parseSortToken(b.children[colIdx]?.textContent || '');
            if (av.empty && !bv.empty) return 1;
            if (!av.empty && bv.empty) return -1;
            let cmp = 0;
            if (av.num !== null && bv.num !== null) {
              cmp = av.num - bv.num;
            } else {
              cmp = av.text.localeCompare(bv.text, undefined, { numeric: true, sensitivity: 'base' });
            }
            return activeDir === 'asc' ? cmp : -cmp;
          });
          for (const tr of sorted) tbody.appendChild(tr);
        });
      }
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

  // Lazy-load self-hosted CSP-safe HEIC decoder (/vendor/heic-to.min.js) only when HEIC decoding is needed.
  let heicToModulePromise = null;
  function loadHeicTo() {
    if (!heicToModulePromise) {
      heicToModulePromise = import('/vendor/heic-to.min.js');
    }
    return heicToModulePromise;
  }

  // Convert stored HEIC/HEIF preview URLs into JPEG blob URLs on the client (caches per URL).
  const convertedHeicUrlCache = new Map();
  function fetchAndConvertHeicUrl(previewUrl) {
    if (!previewUrl) return Promise.reject(new Error('Missing preview URL'));
    const key = new URL(previewUrl, window.location.origin).pathname + new URL(previewUrl, window.location.origin).search;
    if (convertedHeicUrlCache.has(key)) return convertedHeicUrlCache.get(key);
    const task = (async () => {
      const res = await fetch(previewUrl, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`Preview fetch failed: ${res.status}`);
      const blob = await res.blob();
      const { heicTo } = await loadHeicTo();
      const jpegBlob = await heicTo({ blob, type: 'image/jpeg', quality: 0.88 });
      return URL.createObjectURL(jpegBlob);
    })();
    convertedHeicUrlCache.set(key, task);
    return task;
  }

  function updateHeicLinksForPreview(rawHref, jpegBlobUrl) {
    const abs = new URL(rawHref, window.location.origin).href;
    for (const link of document.querySelectorAll('a[data-heic-open]')) {
      const orig = link.getAttribute('data-heic-orig-href') || link.getAttribute('href') || '';
      if (orig && new URL(orig, window.location.origin).href === abs) {
        link.setAttribute('data-heic-orig-href', orig);
        link.setAttribute('href', jpegBlobUrl);
      }
    }
  }

  async function convertHeicPreviewImg(img) {
    if (!img || img.dataset.heicConverting === '1' || img.dataset.heicConverted === '1') return;
    const rawSrc = img.getAttribute('data-heic-orig-src') || img.getAttribute('src') || '';
    if (!rawSrc || rawSrc.startsWith('blob:')) return;
    img.dataset.heicOrigSrc = rawSrc;
    img.dataset.heicConverting = '1';
    const target = img.closest('a') || img;
    const fallback = target.parentElement?.querySelector('[data-heic-fallback]');
    if (fallback) {
      fallback.textContent = 'Converting HEIC preview to JPEG...';
      fallback.classList.remove('hidden');
    }
    try {
      const jpegBlobUrl = await fetchAndConvertHeicUrl(rawSrc);
      img.dataset.heicConverted = '1';
      img.src = jpegBlobUrl;
      target.classList.remove('hidden');
      if (fallback) fallback.classList.add('hidden');
      updateHeicLinksForPreview(rawSrc, jpegBlobUrl);
    } catch {
      target.classList.add('hidden');
      if (fallback) {
        fallback.textContent = 'HEIC photo could not be decoded inline. Use Download to view.';
        fallback.classList.remove('hidden');
      }
    } finally {
      img.dataset.heicConverting = '';
    }
  }

  // Convert stored HEIC preview images inline when the browser cannot decode HEIC natively (Chrome/Edge/Firefox)
  // or when a lazy image inside <details> is opened.
  for (const img of document.querySelectorAll('img[data-heic-preview]')) {
    img.addEventListener('error', () => {
      void convertHeicPreviewImg(img);
    });
    if (img.complete && img.naturalWidth === 0) {
      void convertHeicPreviewImg(img);
    }
  }

  // Intercept "Open Image" clicks on HEIC files so clicking opens a converted JPEG instead of downloading .heic
  for (const link of document.querySelectorAll('a[data-heic-open]')) {
    link.addEventListener('click', async (e) => {
      const href = link.getAttribute('href') || '';
      if (!href || href.startsWith('blob:')) return;
      e.preventDefault();
      const prevText = link.textContent;
      if (link.children.length === 0) link.textContent = 'Opening JPEG...';
      try {
        const jpegBlobUrl = await fetchAndConvertHeicUrl(href);
        updateHeicLinksForPreview(href, jpegBlobUrl);
        window.open(jpegBlobUrl, '_blank', 'noopener');
      } catch {
        window.location.href = href.replace(/[?&]preview=1/, '');
      } finally {
        if (link.children.length === 0) link.textContent = prevText;
      }
    });
  }

  // Client-side image optimization & universal HEIC/HEIF/PNG -> JPEG conversion before upload.
  // Tries fast native browser decoding first, then falls back to self-hosted heic-to (Chrome/Edge/Firefox/Android).
  const MAX_COMPRESS_EDGE = 1600;
  const COMPRESS_THRESHOLD = 600 * 1024;
  const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);

  function isHeicMeta(file) {
    const type = (file.type || '').toLowerCase();
    const name = (file.name || '').toLowerCase();
    return type === 'image/heic' || type === 'image/heif' || name.endsWith('.heic') || name.endsWith('.heif');
  }
  async function detectHeicFile(file) {
    if (isHeicMeta(file)) return true;
    try {
      const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
      if (head.length >= 12) {
        const ftyp = String.fromCharCode(head[4], head[5], head[6], head[7]);
        const brand = String.fromCharCode(head[8], head[9], head[10], head[11]);
        if (ftyp === 'ftyp' && HEIC_BRANDS.has(brand)) return true;
      }
    } catch {}
    return false;
  }
  async function isOptimizableImage(file) {
    if (!file) return false;
    if (await detectHeicFile(file)) return true;
    const type = (file.type || '').toLowerCase();
    const name = (file.name || '').toLowerCase();
    if (type === 'image/png' || name.endsWith('.png')) return true;
    return file.size > COMPRESS_THRESHOLD && (type === 'image/jpeg' || name.endsWith('.jpg') || name.endsWith('.jpeg'));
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
    if (!file) return file;
    const isHeic = await detectHeicFile(file);
    const type = (file.type || '').toLowerCase();
    const isPng = type === 'image/png' || (file.name || '').toLowerCase().endsWith('.png');
    const forceJpeg = isHeic || isPng;
    if (!forceJpeg && file.size <= COMPRESS_THRESHOLD) return file;

    let decoded;
    try {
      try {
        decoded = await decodeImageSource(file);
      } catch (nativeErr) {
        if (!isHeic) throw nativeErr;
        const { heicTo } = await loadHeicTo();
        const jpegBlob = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.9 });
        decoded = await decodeImageSource(jpegBlob);
      }
      const scale = Math.min(1, MAX_COMPRESS_EDGE / Math.max(decoded.width, decoded.height));
      const targetW = Math.max(1, Math.round(decoded.width * scale));
      const targetH = Math.max(1, Math.round(decoded.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return file;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(decoded.source, 0, 0, targetW, targetH);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
      if (!blob) return file;
      if (!forceJpeg && blob.size >= file.size) return file;
      const outName = (file.name || 'photo').replace(/\.[^.]+$/, '') + '.jpg';
      return new File([blob], outName, { type: 'image/jpeg', lastModified: Date.now() });
    } catch {
      return file;
    } finally {
      decoded?.close?.();
    }
  }

  function setFormConverting(form, delta) {
    if (!form) return;
    const next = Math.max(0, Number(form.dataset.convertingCount || '0') + delta);
    form.dataset.convertingCount = String(next);
    for (const btn of form.querySelectorAll('button[type="submit"], input[type="submit"]')) {
      if (next > 0) {
        if (!btn.dataset.origDisabled) btn.dataset.origDisabled = btn.disabled ? '1' : '0';
        btn.disabled = true;
      } else {
        btn.disabled = btn.dataset.origDisabled === '1';
        delete btn.dataset.origDisabled;
      }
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
      const flags = await Promise.all(files.map(isOptimizableImage));
      if (!flags.some(Boolean)) {
        return;
      }
      const heicFlags = await Promise.all(files.map(detectHeicFile));
      const hasHeic = heicFlags.some(Boolean);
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
      note.textContent = hasHeic ? 'Converting HEIC/HEIF photo to JPEG...' : 'Converting/optimizing photo to JPEG...';
      const parentForm = input.closest('form');
      setFormConverting(parentForm, 1);
      try {
        const origTotal = files.reduce((s, f) => s + f.size, 0);
        const nextFiles = await Promise.all(files.map(compressImageFile));
        if (nextFiles.every((f, idx) => f === files[idx])) {
          note.textContent = hasHeic
            ? 'Could not convert HEIC in this browser — photo will upload as HEIC.'
            : '';
          return;
        }
        const newTotal = nextFiles.reduce((s, f) => s + f.size, 0);
        const dt = new DataTransfer();
        for (const f of nextFiles) dt.items.add(f);
        input.dataset.compressed = '1';
        input.files = dt.files;
        note.textContent = hasHeic
          ? `Converted to JPEG (${(origTotal / (1024 * 1024)).toFixed(1)} MB → ${(newTotal / (1024 * 1024)).toFixed(1)} MB).`
          : `Saved as JPEG (${(origTotal / (1024 * 1024)).toFixed(1)} MB → ${(newTotal / (1024 * 1024)).toFixed(1)} MB).`;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } finally {
        setFormConverting(parentForm, -1);
      }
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

  // Fleet 3-box dropdown pickers + unified detail stage below + search/station filtering
  const fleetSections = Array.from(document.querySelectorAll('[data-fleet-section]'));
  const fleetStage = document.querySelector('[data-fleet-detail-stage]');
  if (fleetSections.length && fleetStage) {
    const fleetSearch = document.querySelector('[data-filter-search="fleet"]');
    const fleetStationBtns = Array.from(document.querySelectorAll('[data-filter-station="fleet"]'));
    const fleetTotalCount = document.querySelector('[data-filter-count="fleet"]');
    const fleetPlaceholder = fleetStage.querySelector('[data-fleet-placeholder]');
    const allDetails = Array.from(fleetStage.querySelectorAll('[data-fleet-detail]'));
    let activeFleetStation = 'all';

    const syncStage = (activeValue) => {
      let anyShown = false;
      for (const panel of allDetails) {
        const match = Boolean(activeValue) && panel.getAttribute('data-fleet-value') === activeValue;
        panel.classList.toggle('hidden', !match);
        if (match) anyShown = true;
      }
      if (fleetPlaceholder) fleetPlaceholder.classList.toggle('hidden', anyShown);
    };

    const sectionControllers = fleetSections.map((section) => {
      const key = section.getAttribute('data-fleet-section') || '';
      const picker = section.querySelector(`[data-fleet-picker="${key}"]`);
      const countEl = section.querySelector(`[data-fleet-section-count="${key}"]`);
      const prefix = picker?.getAttribute('data-placeholder-prefix') || 'Select van';
      const emptyLabel = !picker?.querySelector('option[data-fleet-option]') && picker?.options[0]
        ? picker.options[0].textContent || 'No vans'
        : 'No matching vans';
      const baseOptions = picker
        ? Array.from(picker.querySelectorAll('option[data-fleet-option]')).map((opt) => ({
            value: opt.value,
            label: opt.textContent || '',
            station: opt.getAttribute('data-station') || '',
            search: opt.getAttribute('data-search') || '',
          }))
        : [];

      const applySectionFilter = (q, stationVal) => {
        if (!picker) return 0;
        if (!baseOptions.length) {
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
          placeholder.textContent = emptyLabel;
          picker.appendChild(placeholder);
          picker.disabled = true;
          picker.value = '';
        } else {
          picker.disabled = false;
          const keepPrev = Boolean(prev) && matching.some((opt) => opt.value === prev);
          const placeholder = document.createElement('option');
          placeholder.value = '';
          placeholder.textContent = `${prefix} (${matching.length})...`;
          picker.appendChild(placeholder);
          for (const opt of matching) {
            const el = document.createElement('option');
            el.value = opt.value;
            el.textContent = opt.label;
            el.setAttribute('data-fleet-option', key);
            el.setAttribute('data-station', opt.station);
            el.setAttribute('data-search', opt.search);
            picker.appendChild(el);
          }
          picker.value = keepPrev ? prev : '';
        }

        if (countEl) countEl.textContent = String(matching.length);
        return matching.length;
      };

      const clearSelection = () => {
        if (picker) picker.value = '';
      };

      const hasOption = (val) => baseOptions.some((o) => o.value === val);

      return { key, picker, applySectionFilter, clearSelection, hasOption };
    });

    const getActiveValue = () => {
      for (const ctrl of sectionControllers) {
        if (ctrl.picker && !ctrl.picker.disabled && ctrl.picker.value) {
          return ctrl.picker.value;
        }
      }
      return '';
    };

    for (const ctrl of sectionControllers) {
      ctrl.picker?.addEventListener('change', () => {
        const chosen = ctrl.picker?.value || '';
        if (chosen) {
          for (const other of sectionControllers) {
            if (other !== ctrl) other.clearSelection();
          }
        }
        syncStage(chosen);
      });
    }

    const overviewRows = Array.from(document.querySelectorAll('[data-fleet-overview-row]'));
    const overviewCountEl = document.querySelector('[data-fleet-overview-count]');

    const applyAllFleetFilters = () => {
      const q = (fleetSearch?.value ?? '').trim().toLowerCase();
      let total = 0;
      for (const ctrl of sectionControllers) {
        total += ctrl.applySectionFilter(q, activeFleetStation);
      }
      let overviewVisible = 0;
      for (const row of overviewRows) {
        const st = row.getAttribute('data-station') || '';
        const text = row.getAttribute('data-search') || '';
        const ok = (activeFleetStation === 'all' || st === activeFleetStation) && (!q || text.includes(q));
        row.classList.toggle('hidden', !ok);
        if (ok) overviewVisible += 1;
      }
      if (overviewCountEl) overviewCountEl.textContent = String(overviewVisible);
      if (fleetTotalCount) fleetTotalCount.textContent = String(total);
      syncStage(getActiveValue());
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

    const selectFleetValue = (val) => {
      const owner = sectionControllers.find((c) => c.hasOption(val));
      if (!owner || !owner.picker) return false;
      if (!Array.from(owner.picker.options).some((o) => o.value === val)) {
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
      for (const other of sectionControllers) {
        if (other !== owner) other.clearSelection();
      }
      owner.picker.value = val;
      syncStage(val);
      return true;
    };

    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const backBtn = target.closest('[data-fleet-back]');
      if (backBtn) {
        for (const ctrl of sectionControllers) ctrl.clearSelection();
        syncStage('');
        if (window.location.hash) {
          history.replaceState(null, '', window.location.pathname + window.location.search);
        }
        return;
      }
      const selectEl = target.closest('[data-fleet-select]');
      if (selectEl) {
        const val = selectEl.getAttribute('data-fleet-select') || '';
        if (val && selectFleetValue(val)) {
          fleetStage.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }
    });

    const syncFleetFromHash = () => {
      const rawHash = (window.location.hash || '').replace(/^#/, '');
      if (!rawHash) {
        syncStage(getActiveValue());
        return;
      }
      const openEdit = rawHash.startsWith('edit-');
      const val = openEdit ? rawHash.slice(5) : rawHash;
      if (selectFleetValue(val)) {
        if (openEdit) {
          const editDetails = document.querySelector(`details[data-van-edit="${val}"]`);
          if (editDetails) {
            editDetails.open = true;
            editDetails.scrollIntoView({ behavior: 'smooth', block: 'center' });
            return;
          }
        }
        fleetStage.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    };
    syncFleetFromHash();
    window.addEventListener('hashchange', syncFleetFromHash);
  }

  // Fleet Add/Edit form: toggle Company, Rental, and Driver Van (Own) fields + auto-calculate Total Rented Days
  for (const form of document.querySelectorAll('form[data-fleet-ownership-form]')) {
    const ownershipSelect = form.querySelector('select[name="ownership"]');
    const companyOnly = form.querySelectorAll('[data-company-only]');
    const rentalOnly = form.querySelectorAll('[data-rental-only]');
    const fleetVanOnly = form.querySelectorAll('[data-fleet-van-only]');
    const driverVanOnly = form.querySelectorAll('[data-driver-van-only]');
    const rentalRequired = form.querySelectorAll('[data-rental-required]');
    const fleetVanRequired = form.querySelectorAll('[data-fleet-van-required]');
    const driverVanRequired = form.querySelectorAll('[data-driver-van-required]');
    const startInput = form.querySelector('input[data-rental-start]');
    const endInput = form.querySelector('input[data-rental-end]');
    const daysInput = form.querySelector('input[data-rental-days]');

    const syncOwnership = () => {
      const mode = ownershipSelect?.value || 'Company';
      const isCompany = mode === 'Company';
      const isRental = mode === 'Rental';
      const isOwn = mode === 'Own';
      for (const el of companyOnly) el.classList.toggle('hidden', !isCompany);
      for (const el of rentalOnly) el.classList.toggle('hidden', !isRental);
      for (const el of fleetVanOnly) el.classList.toggle('hidden', isOwn);
      for (const el of driverVanOnly) el.classList.toggle('hidden', !isOwn);
      for (const el of rentalRequired) el.required = isRental;
      for (const el of fleetVanRequired) el.required = !isOwn;
      for (const el of driverVanRequired) el.required = isOwn;
    };

    const syncDays = () => {
      if (!startInput || !endInput || !daysInput) return;
      if (!startInput.value || !endInput.value) return;
      const startMs = Date.parse(`${startInput.value}T12:00:00Z`);
      const endMs = Date.parse(`${endInput.value}T12:00:00Z`);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return;
      daysInput.value = String(Math.round((endMs - startMs) / 86_400_000) + 1);
    };

    ownershipSelect?.addEventListener('change', syncOwnership);
    startInput?.addEventListener('change', syncDays);
    endInput?.addEventListener('change', syncDays);
    syncOwnership();
  }

  const syncAddDriverVanHash = () => {
    const rawHash = (window.location.hash || '').replace(/^#/, '');
    const m = /^add-driver-van-(\d+)$/.exec(rawHash);
    if (!m) return;
    const addDetails = document.querySelector('details[data-add-van-details]');
    const form = addDetails?.querySelector('form[data-fleet-ownership-form]');
    const ownershipSelect = form?.querySelector('select[name="ownership"]');
    const driverSelect = form?.querySelector('select[name="driver_id"]');
    if (!addDetails || !ownershipSelect || !driverSelect) return;
    addDetails.open = true;
    ownershipSelect.value = 'Own';
    ownershipSelect.dispatchEvent(new Event('change'));
    driverSelect.value = m[1];
    addDetails.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  syncAddDriverVanHash();
  window.addEventListener('hashchange', syncAddDriverVanHash);

  // Toggle Fleet & Driver-Owned Van availability without refreshing the page
  const setTileRedGreen = (el, isRed, isRow) => {
    if (!el) return;
    el.classList.toggle('border-l-rose-400', isRed);
    el.classList.toggle('bg-rose-50/25', isRed);
    el.classList.toggle('border-l-emerald-500', !isRed);
    el.classList.toggle('bg-emerald-50/25', !isRed);
    if (isRow) {
      el.classList.toggle('hover:bg-rose-50/45', isRed);
      el.classList.toggle('hover:bg-emerald-50/45', !isRed);
    }
  };

  const setBadgeTone = (wrap, text, tone) => {
    if (!wrap) return;
    const badge = wrap.querySelector('span');
    if (!badge) return;
    badge.textContent = text;
    badge.classList.remove(
      'bg-emerald-50',
      'text-emerald-700',
      'ring-emerald-200',
      'bg-rose-50',
      'text-rose-700',
      'ring-rose-200',
      'bg-amber-50',
      'text-amber-800',
      'ring-amber-200',
    );
    if (tone === 'green') badge.classList.add('bg-emerald-50', 'text-emerald-700', 'ring-emerald-200');
    else if (tone === 'amber') badge.classList.add('bg-amber-50', 'text-amber-800', 'ring-amber-200');
    else badge.classList.add('bg-rose-50', 'text-rose-700', 'ring-rose-200');
  };

  const setAvailCardColor = (card, isAvail) => {
    if (!card) return;
    card.classList.toggle('border-emerald-300', isAvail);
    card.classList.toggle('bg-emerald-50/70', isAvail);
    card.classList.toggle('border-rose-300', !isAvail);
    card.classList.toggle('bg-rose-50/70', !isAvail);
  };

  const setTextGreenRed = (el, isGreen) => {
    if (!el) return;
    el.classList.toggle('text-emerald-700', isGreen);
    el.classList.toggle('text-rose-700', !isGreen);
  };

  for (const form of document.querySelectorAll('form[data-fleet-avail-form]')) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const key = form.getAttribute('data-fleet-avail-form') || '';
      const submitter = event.submitter;
      const fd = new FormData(form);
      if (submitter && submitter.name && submitter.value !== undefined) {
        fd.set(submitter.name, submitter.value);
      }
      const buttons = Array.from(form.querySelectorAll('button[type="submit"]'));
      for (const b of buttons) b.disabled = true;
      const statusEl = form.parentElement?.querySelector('[data-fleet-avail-status]');
      try {
        const res = await fetch(form.action, {
          method: 'POST',
          headers: { 'X-Flyvan-Async': '1' },
          body: fd,
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) {
          if (statusEl) {
            setTextGreenRed(statusEl, false);
            statusEl.textContent = data?.error || 'Could not update availability.';
          }
          return;
        }
        const avail = Boolean(data.available);
        setAvailCardColor(document.querySelector(`[data-fleet-avail-card="${key}"]`), avail);
        for (const textEl of document.querySelectorAll(`[data-fleet-avail-text="${key}"]`)) {
          textEl.textContent = avail ? 'Available' : 'Unavailable';
          setTextGreenRed(textEl, avail);
        }
        for (const wrap of document.querySelectorAll(`[data-fleet-avail-badge="${key}"]`)) {
          setBadgeTone(wrap, avail ? 'Available' : 'Unavailable', avail ? 'green' : 'red');
        }
        setTileRedGreen(document.getElementById(key), Boolean(data.isRed), false);
        setTileRedGreen(document.querySelector(`tr[data-fleet-select="${key}"]`), Boolean(data.isRed), true);

        const opt = document.querySelector(`select[data-fleet-picker] option[value="${key}"]`);
        if (opt) {
          const clean = (opt.textContent || '').replace(/ \((?:Unavailable|Check fields)\)$/, '');
          if (!data.active) opt.textContent = clean;
          else if (!avail) opt.textContent = `${clean} (Unavailable)`;
          else if (data.hasMissing) opt.textContent = `${clean} (Check fields)`;
          else opt.textContent = clean;
        }
        if (statusEl) {
          setTextGreenRed(statusEl, avail);
          statusEl.textContent = avail ? 'Marked Available' : 'Marked Unavailable';
        }
      } catch {
        if (statusEl) {
          setTextGreenRed(statusEl, false);
          statusEl.textContent = 'Network error. Please try again.';
        }
      } finally {
        for (const b of buttons) b.disabled = false;
      }
    });
  }

  for (const form of document.querySelectorAll('form[data-fleet-owned-avail-form]')) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const key = form.getAttribute('data-fleet-owned-avail-form') || '';
      const submitter = event.submitter;
      const fd = new FormData(form);
      if (submitter && submitter.name && submitter.value) {
        fd.set(submitter.name, submitter.value);
      }
      const buttons = Array.from(form.querySelectorAll('button[type="submit"]'));
      for (const b of buttons) b.disabled = true;
      const statusEl = form.parentElement?.querySelector('[data-owned-avail-status]');
      try {
        const res = await fetch(form.action, {
          method: 'POST',
          headers: { 'X-Flyvan-Async': '1' },
          body: fd,
        });
        const data = await res.json();
        if (!res.ok || !data?.ok) {
          if (statusEl) {
            setTextGreenRed(statusEl, false);
            statusEl.textContent = data?.error || 'Could not update availability.';
          }
          return;
        }
        const availToday = Boolean(data.availToday);
        const availTomorrow = Boolean(data.availTomorrow);
        const selectedAvail =
          data.status === 'Available' ||
          (data.status === 'Auto' && (data.day === data.today ? availToday : availTomorrow));
        setAvailCardColor(document.querySelector(`[data-owned-avail-card="${key}"]`), selectedAvail);
        for (const wrap of document.querySelectorAll(`[data-owned-today-badge="${key}"]`)) {
          const isShort = wrap.getAttribute('data-badge-mode') === 'short';
          const text = availToday
            ? isShort
              ? data.overrideToday === 'Available'
                ? 'Available (Manual)'
                : 'Available Today'
              : `Today: Available${data.overrideToday === 'Available' ? ' (Manual)' : ''}`
            : isShort
              ? data.overrideToday === 'Unavailable'
                ? 'Unavailable (Manual)'
                : 'Unavailable Today'
              : `Today: Unavailable${data.overrideToday === 'Unavailable' ? ' (Manual)' : ' (Driver off)'}`;
          setBadgeTone(wrap, text, availToday ? 'green' : 'red');
        }
        for (const wrap of document.querySelectorAll(`[data-owned-tomorrow-badge="${key}"]`)) {
          const text = availTomorrow
            ? `Tomorrow: Available${data.overrideTomorrow === 'Available' ? ' (Manual)' : ''}`
            : `Tomorrow: Unavailable${data.overrideTomorrow === 'Unavailable' ? ' (Manual)' : ' (Driver off)'}`;
          setBadgeTone(wrap, text, availTomorrow ? 'green' : 'amber');
        }
        setTileRedGreen(document.getElementById(key), Boolean(data.isRed), false);
        setTileRedGreen(document.querySelector(`tr[data-fleet-select="${key}"]`), Boolean(data.isRed), true);

        const opt = document.querySelector(`select[data-fleet-picker] option[value="${key}"]`);
        if (opt) {
          const clean = (opt.textContent || '').replace(/ \(Unavailable\)$/, '');
          opt.textContent = data.driverStatus === 'Inactive' ? clean : !availToday ? `${clean} (Unavailable)` : clean;
        }
        if (statusEl) {
          setTextGreenRed(statusEl, selectedAvail);
          statusEl.textContent =
            data.status === 'Auto' ? `Reset to Auto for ${data.day}` : `Marked ${data.status} for ${data.day}`;
        }
      } catch {
        form.submit();
      } finally {
        for (const b of buttons) b.disabled = false;
      }
    });
  }

  // Non-blocking background Google Drive backup + bottom-left status popup across screens
  const ACTIVE_BACKUP_KEY = 'flyvan_active_backup_run';
  const backupRunForm = document.querySelector('form[data-backup-run-form]');
  const initialActiveBackupId = backupRunForm?.getAttribute('data-active-backup-run-id') || '';
  if (initialActiveBackupId) {
    try {
      sessionStorage.setItem(ACTIVE_BACKUP_KEY, initialActiveBackupId);
    } catch {}
  }

  let backupPollTimer = null;
  const getOrCreateBackupToast = () => {
    let el = document.getElementById('flyvan-backup-toast');
    if (!el) {
      el = document.createElement('aside');
      el.id = 'flyvan-backup-toast';
      el.className = 'backup-float-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    return el;
  };

  const renderBackupToast = (run, fallbackMsg) => {
    const toast = getOrCreateBackupToast();
    const status = run?.status || 'running';
    const isRunning = status === 'running';
    const isSuccess = status === 'success';
    const isPartial = status === 'partial';
    const toneClass = isRunning
      ? 'border-brand-300'
      : isSuccess
        ? 'border-emerald-300'
        : isPartial
          ? 'border-amber-300'
          : 'border-rose-300';

    toast.className = `backup-float-toast ${toneClass}`;
    toast.innerHTML = '';

    const topRow = document.createElement('div');
    topRow.className = 'flex items-start justify-between gap-2';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'flex items-center gap-2 text-sm font-bold text-slate-900';

    if (isRunning) {
      const dot = document.createElement('span');
      dot.className = 'inline-block h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-brand-600';
      titleWrap.appendChild(dot);
    }
    const titleSpan = document.createElement('span');
    titleSpan.textContent = isRunning
      ? 'Backing up to Google Drive…'
      : isSuccess
        ? 'Google Drive Backup Complete'
        : isPartial
          ? 'Backup Partial (More Left)'
          : 'Google Drive Backup Failed';
    titleWrap.appendChild(titleSpan);
    topRow.appendChild(titleWrap);

    if (!isRunning) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'text-xs font-bold text-slate-400 hover:text-slate-700 cursor-pointer px-1';
      closeBtn.setAttribute('aria-label', 'Dismiss backup status');
      closeBtn.textContent = '✕';
      closeBtn.addEventListener('click', () => toast.remove());
      topRow.appendChild(closeBtn);
    }
    toast.appendChild(topRow);

    const detail = document.createElement('p');
    detail.className = 'mt-1.5 text-xs text-slate-600 leading-relaxed';
    if (run) {
      if (status === 'failed') {
        detail.textContent = run.errorMessage || 'Backup failed. Check Backup Logs for details.';
      } else {
        const counts = `${run.filesUploaded} uploaded · ${run.filesSkipped} skipped (${run.bytesLabel})`;
        detail.textContent = isRunning
          ? `${counts}. You can switch screens freely.`
          : `${counts}${run.prunedCount ? ` · ${run.prunedCount} pruned` : ''}.`;
      }
    } else {
      detail.textContent = fallbackMsg || 'Starting backup in background…';
    }
    toast.appendChild(detail);

    if (window.location.pathname !== '/backups') {
      const link = document.createElement('a');
      link.href = '/backups';
      link.className = 'mt-2 inline-block text-xs font-semibold text-brand-700 hover:underline';
      link.textContent = isRunning ? 'View Backups' : 'View Backup Logs';
      toast.appendChild(link);
    }
  };

  const setBackupBtnBusy = (busy) => {
    const btn = backupRunForm?.querySelector('button[type="submit"], button');
    if (!btn) return;
    btn.disabled = busy;
    btn.textContent = busy ? 'Backup Running…' : 'Run Backup Now';
  };

  const startBackupPolling = (runId) => {
    if (!runId) return;
    if (backupPollTimer) {
      clearInterval(backupPollTimer);
      backupPollTimer = null;
    }
    setBackupBtnBusy(true);
    renderBackupToast(null, 'Starting backup in background…');

    const pollOnce = async () => {
      try {
        const res = await fetch(`/backups/status?runId=${encodeURIComponent(runId)}`, {
          headers: { 'X-Flyvan-Async': '1' },
        });
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            try {
              sessionStorage.removeItem(ACTIVE_BACKUP_KEY);
            } catch {}
            clearInterval(backupPollTimer);
            backupPollTimer = null;
          }
          return;
        }
        const data = await res.json();
        const run = data?.run;
        if (!run) return;
        renderBackupToast(run);

        if (run.status !== 'running') {
          clearInterval(backupPollTimer);
          backupPollTimer = null;
          try {
            sessionStorage.removeItem(ACTIVE_BACKUP_KEY);
          } catch {}
          setBackupBtnBusy(false);

          if (window.location.pathname === '/backups') {
            const msg =
              run.status === 'failed'
                ? `error=${encodeURIComponent(run.errorMessage || 'Backup failed.')}`
                : `success=${encodeURIComponent(
                    `Backup ${run.status}: uploaded ${run.filesUploaded} file(s) (${run.bytesLabel}), skipped ${run.filesSkipped} unchanged, pruned ${run.prunedCount}.` +
                      (run.status === 'partial' ? ' Click "Run Backup Now" again for remaining files.' : ''),
                  )}`;
            window.location.replace(`/backups?${msg}`);
          }
        }
      } catch {
        // Ignore transient network hiccup while polling
      }
    };

    pollOnce();
    backupPollTimer = setInterval(pollOnce, 1500);
  };

  if (backupRunForm) {
    backupRunForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      setBackupBtnBusy(true);
      renderBackupToast(null, 'Starting backup in background…');
      try {
        const res = await fetch(backupRunForm.action, {
          method: 'POST',
          headers: { 'X-Flyvan-Async': '1' },
        });
        const data = await res.json();
        if (!res.ok || !data?.ok || !data.runId) {
          setBackupBtnBusy(false);
          renderBackupToast({ status: 'failed', errorMessage: data?.error || 'Could not start backup.' });
          return;
        }
        try {
          sessionStorage.setItem(ACTIVE_BACKUP_KEY, String(data.runId));
        } catch {}
        startBackupPolling(String(data.runId));
      } catch {
        setBackupBtnBusy(false);
        renderBackupToast({ status: 'failed', errorMessage: 'Network error starting backup.' });
      }
    });
  }

  let storedBackupRunId = '';
  try {
    storedBackupRunId = sessionStorage.getItem(ACTIVE_BACKUP_KEY) || '';
  } catch {}
  if (storedBackupRunId) {
    startBackupPolling(storedBackupRunId);
  }
})();
