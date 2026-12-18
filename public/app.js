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

    pollOnboarding();
    setInterval(pollOnboarding, 30000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') pollOnboarding();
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
    form.addEventListener('submit', () => {
      const btn = form.querySelector('button[type="submit"], button:not([type])');
      const text = form.getAttribute('data-loading-text');
      if (btn && text) {
        btn.disabled = true;
        btn.textContent = text;
      }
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
})();
