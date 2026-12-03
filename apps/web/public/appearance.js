/*
 * The appearance before the first frame (docs/08, themes).
 *
 * It goes in a separate file and not inline because the web's CSP doesn't allow inline scripts
 * (docs/09). It's loaded in the <head>, without `defer`: it runs before anything is painted, so
 * a light theme, someone else's theme, the large font or the square corners don't flash from
 * the usual dark when opening. `lib/appearance.ts` writes it every time one is applied; here
 * it's only read, and if something fails Klang's stays.
 *
 * `?theme=default` in the address skips it: the emergency exit from a theme that leaves the app
 * unreadable. The app, on seeing the parameter, saves Klang's in the account.
 */
(function () {
  try {
    if (/[?&]theme=default(?:&|$)/.test(window.location.search)) {
      window.localStorage.removeItem('klang:appearance');
      return;
    }
    var saved = JSON.parse(window.localStorage.getItem('klang:appearance') || 'null');
    if (!saved || saved.v !== 1) return;

    var root = document.documentElement;
    var base = saved.base;
    if (base !== 'dark' && base !== 'light') {
      base = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    root.dataset.theme = base;

    var variables = saved.variables || {};
    for (var name in variables) {
      var value = variables[name];
      // The same the app writes: our variables, with values without anything odd.
      if (/^--[a-z-]+$/.test(name) && typeof value === 'string' && !/[;{}<>]/.test(value)) {
        root.style.setProperty(name, value);
      }
    }
  } catch {
    // No storage (strict private mode) or something broken: Klang's.
  }
})();

/*
 * The channel column's width (lib/sidebar-width.ts), also before painting: dragged wider on
 * this device, it doesn't open at the usual width and then jump. Only a number in range is
 * applied; anything else leaves the usual one.
 */
(function () {
  try {
    var width = Number(window.localStorage.getItem('klang:sidebar-width'));
    if (Number.isInteger(width) && width >= 200 && width <= 400) {
      document.documentElement.style.setProperty('--spacing-sidebar', width + 'px');
    }
  } catch {
    // No storage: the usual width.
  }
})();
