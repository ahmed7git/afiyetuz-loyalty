'use strict';

/*
 * Light or dark, decided before the page paints. It follows the phone's own setting until someone presses
 * the button; choosing the same as the phone again goes back to following it.
 */
(function () {
  const KEY = 'afiyetuz_theme';
  const root = document.documentElement;
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const ICON = 'width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  const MOON = `<svg ${ICON}><path d="M20.500 14.200A8.500 8.500 0 0 1 9.800 3.500a8.500 8.500 0 1 0 10.700 10.700z"/></svg>`;
  const SUN = `<svg ${ICON}><circle cx="12" cy="12" r="4"/><path d="M12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M5.300 18.700l1.400-1.400M17.300 6.700l1.400-1.400"/></svg>`;

  // Kept in memory too: some private windows refuse localStorage
  let choice = null;
  try { choice = localStorage.getItem(KEY); } catch {}

  function current() {
    if (choice === 'dark' || choice === 'light') return choice;
    return system.matches ? 'dark' : 'light';
  }

  function apply() {
    const dark = current() === 'dark';
    root.dataset.theme = dark ? 'dark' : 'light';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#181210' : '#FFFFFF';
    const label = dark ? 'الوضع النهاري' : 'الوضع الليلي';
    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
      btn.innerHTML = (dark ? SUN : MOON) + (btn.dataset.themeToggle === 'label' ? `<span>${label}</span>` : '');
      btn.setAttribute('aria-label', label);
      btn.title = label;
    });
  }

  function toggle() {
    const next = current() === 'dark' ? 'light' : 'dark';
    choice = next === (system.matches ? 'dark' : 'light') ? null : next;
    try {
      if (choice) localStorage.setItem(KEY, choice);
      else localStorage.removeItem(KEY);
    } catch {}
    apply();
  }

  apply();
  document.addEventListener('DOMContentLoaded', apply);
  system.addEventListener('change', apply);
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-theme-toggle]')) toggle();
  });
})();
