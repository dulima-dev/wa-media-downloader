// Popup colour theme. Loaded in <head> so the right theme applies before the
// first paint (no flash). Follows the system until the user picks one with the
// header toggle; that choice is kept in localStorage ('light' | 'dark').
(() => {
  const root = document.documentElement;
  const media = matchMedia('(prefers-color-scheme: dark)');
  const saved = () => localStorage.getItem('theme');

  function apply() {
    const choice = saved();
    if (choice === 'light' || choice === 'dark') root.dataset.theme = choice;
    else delete root.dataset.theme;
    const dark = choice ? choice === 'dark' : media.matches;
    root.toggleAttribute('data-dark', dark);
    const btn = document.getElementById('themeToggle');
    if (btn) {
      const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
      btn.title = label;
      btn.setAttribute('aria-label', label);
    }
  }

  apply();
  media.addEventListener('change', apply); // system changed while following it

  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('themeToggle').addEventListener('click', () => {
      const next = root.hasAttribute('data-dark') ? 'light' : 'dark';
      // Picking the theme the system already uses means "follow the system" again.
      if (next === (media.matches ? 'dark' : 'light')) localStorage.removeItem('theme');
      else localStorage.setItem('theme', next);
      apply();
    });
  });
})();
