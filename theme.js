/* Apply the saved appearance before the first paint. No dashboard refresh. */
(() => {
  const key = 'spatchin-theme';
  const root = document.documentElement;
  let mode = 'dark';
  try {
    if (localStorage.getItem(key) === 'light') mode = 'light';
  } catch {
    // Storage can be blocked; the control still works for this page.
  }
  root.dataset.theme = mode;

  document.addEventListener('DOMContentLoaded', () => {
    const button = document.querySelector('.theme-toggle');
    if (!button) return;
    const update = () => {
      root.dataset.theme = mode;
      button.setAttribute('aria-pressed', String(mode === 'light'));
      button.title = mode === 'light' ? 'Switch to dark mode' : 'Switch to light mode';
    };
    update();
    button.addEventListener('click', () => {
      mode = mode === 'light' ? 'dark' : 'light';
      update();
      try {
        localStorage.setItem(key, mode);
      } catch {
        // Keep the selected appearance in memory.
      }
    });
  });
})();
