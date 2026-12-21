// ==UserScript==
// @name         BeatSaver Plus
// @namespace    https://github.com/namaki-mono
// @version      1.0.5
// @description  A modern redesign of the entire BeatSaver website.
// @author       namaki mono
// @match        https://beatsaver.com/*
// @match        https://www.beatsaver.com/*
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      api.beatleader.com
// @run-at       document-end
// @homepageURL  https://github.com/namaki-mono/BeatSaver-Plus
// @updateURL    https://raw.githubusercontent.com/namaki-mono/BeatSaver-Plus/main/BeatSaverPlus.user.js
// @downloadURL  https://raw.githubusercontent.com/namaki-mono/BeatSaver-Plus/main/BeatSaverPlus.user.js
// ==/UserScript==

(() => {
  'use strict';

  /* ------------------------------------------------------------------ *
   * Site contract. Everything that depends on BeatSaver's markup lives
   * here, so a site update only needs changes in one place.
   * ------------------------------------------------------------------ */
  const SITE = Object.freeze({
    mappers: '#root > .table.mappers',
    nav: 'nav.navbar.fixed-top',
    reactRoot: '#root',
    // Map cards are in lists and on a playlist's own page; playlist cards only in lists
    playlistCard: '.search-results .playlist-card',
    anyCard: ':is(:is(.search-results, .playlist) .beatmap, .search-results .playlist-card)',
    truncatable: '.info > a, .info > p, .info > .title > a:first-child',
    // The "Find Maps" dropdown is the only nav dropdown linking to "/?…".
    findMaps: '#navbar > .navbar-nav > li:has(> .dropdown-menu > a[href^="/?"])',
    // The site's own search form (holds NPS, tags, environments, …).
    siteSearchForm: '#root form:has(.filter-container)',
    // Its tag, characteristic and environment badges: click-only, unselected ones have inline opacity .4
    filterChip: '.filter-container .dropdown-menu .badge',
    // Its "Search" button, relative to the form. Enter in the search box clicks it too.
    siteSearchSubmit: ':scope > .row:first-child button[type="submit"]',
    // Its date picker's open calendar
    calendar: '.DateRangePicker_picker',
    // File names of /static/icons/<characteristic>.svg used by img.mode.
    characteristics: ['standard', 'onesaber', 'noarrows', '90degree', '360degree', 'lightshow', 'lawless', 'legacy'],
    // Profile page: #root > [.row > [.col-md-4 (identity), .col-md-8 (bio + stats)], ul.nav-minimal (tabs), tab bodies…]
    // (the row's React wrapper, a modal context provider, renders no element)
    profileRoot: '#root:has(> .row > .col-md-4 > .user-info)',
    profileRow: '.row:has(> .col-md-4 > .user-info)',
    profileIdentity: '#root > .row > .col-md-4 > .card.user-info',
    profileAbout: '#root > .row > .col-md-8 > .card.user-info',
    // Map page: #root > [.card.colored (header, cover, description), .row.mt-3 > [.col-lg-4 (info list,
    // difficulty rows), .col-lg-8 (tabs, reviews, scores)]]
    mapCard: '#root > .card.colored',
    mapStats: '#root > .row > .col-lg-4 > .list-group.mapstats',
    mapInfoList: '#root > .row > .col-lg-4 > .list-group:not(.mapstats)',
    // The grid layout, only once the script's map nodes exist and not while editing the map
    mapLayout: '#root[data-bsp-map]:not(:has(> .card.colored .mapinfo :is(input, textarea)))',
    mapEditing: '#root[data-bsp-map]:has(> .card.colored .mapinfo :is(input, textarea))',
    // A playlist's own page: #root > .row > [.playlist-info (sidebar), .col-lg-8 (maps)]
    playlistRow: '#root > .row:has(> .playlist-info)',
  });

  /* ------------------------------------------------------------------ *
   * Dates. `from` is an Instant on the server; ranges start at local
   * midnight N days ago. Temporal where available, Date otherwise.
   * ------------------------------------------------------------------ */
  const T = globalThis.Temporal;
  const pad = (n) => String(n).padStart(2, '0');
  const formatLocalDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  /** Local calendar date `days` ago, as YYYY-MM-DD. */
  function localDateDaysAgo(days) {
    if (T) return T.Now.plainDateISO().subtract({ days }).toString();
    const d = new Date();
    d.setDate(d.getDate() - days);
    return formatLocalDate(d);
  }

  /** Local midnight of a YYYY-MM-DD date, as an ISO instant string. */
  function startOfLocalDay(date) {
    if (T) return T.PlainDate.from(date).toZonedDateTime(T.Now.timeZoneId()).toInstant().toString();
    const [y, m, d] = date.split('-').map(Number);
    return new Date(y, m - 1, d).toISOString();
  }

  /** Local calendar date of a `from` value (instant or plain date), or null. */
  function localDateOf(value) {
    if (!value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    if (T) {
      try {
        return T.Instant.from(value).toZonedDateTimeISO(T.Now.timeZoneId()).toPlainDate().toString();
      } catch { /* fall through to Date parsing */ }
    }
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : formatLocalDate(d);
  }

  /* ------------------------------------------------------------------ *
   * Filter model. One table drives rendering, state and URL changes.
   * ------------------------------------------------------------------ */
  const ieq = (a, b) => a?.toLowerCase() === b.toLowerCase();

  const order = (label, value) => ({
    label,
    active: (p) => (value ? ieq(p.get('order'), value) : !p.has('order') || ieq(p.get('order'), 'Relevance')),
    apply: (p) => (value ? p.set('order', value) : p.delete('order')),
  });

  const flag = (label, param, value = 'true') => ({
    label,
    active: (p) => ieq(p.get(param), value),
    apply: (p, wasActive) => (wasActive ? p.delete(param) : p.set(param, value)),
  });

  const range = (label, days) => ({
    label,
    active: (p) =>
      days == null
        ? !p.has('from') && !p.has('to')
        : !p.has('to') && localDateOf(p.get('from')) === localDateDaysAgo(days),
    apply: (p) => {
      p.delete('to');
      if (days == null) p.delete('from');
      else p.set('from', startOfLocalDay(localDateDaysAgo(days)));
    },
  });

  const GROUPS = [
    { label: 'Order', exclusive: true, options: [order('Relevance'), order('Latest', 'Latest'), order('Rating', 'Rating')] },
    { label: 'Filter', exclusive: false, options: [flag('Following', 'followed'), flag('Verified', 'verified'), flag('Curated', 'curated'), flag('Ranked', 'leaderboard', 'Ranked')] },
    { label: 'Range', exclusive: true, options: [range('Day', 1), range('Week', 7), range('Month', 30), range('Year', 365), range('All', null)] },
  ];

  /* ------------------------------------------------------------------ *
   * Navigation. BeatSaver is a react-router SPA: push the new entry and
   * let the router pick it up through popstate, so the page doesn't
   * reload. Anything unexpected falls back to a normal navigation.
   * ------------------------------------------------------------------ */
  const isHome = () => location.pathname === '/';
  const currentParams = () => new URLSearchParams(isHome() ? location.search : '');

  function navigate(url) {
    if (url.href === location.href) return;
    if (document.querySelector(SITE.reactRoot)) {
      try {
        // Keep react-router's history index consistent so back/forward still work.
        const idx = (history.state?.idx ?? 0) + 1;
        history.pushState({ usr: null, key: crypto.randomUUID().slice(0, 8), idx }, '', url);
        dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
        sync();
        return;
      } catch { /* fall back below */ }
    }
    location.assign(url);
  }

  function navigateWith(mutate) {
    const params = currentParams();
    mutate(params);
    const url = new URL('/', location.origin);
    url.search = params.toString();
    navigate(url);
  }

  /* ------------------------------------------------------------------ *
   * DOM helpers
   * ------------------------------------------------------------------ */
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (key in el && !key.includes('-')) el[key] = value;
      else el.setAttribute(key, value === true ? '' : value);
    }
    // Skip null/false/'' children, so `cond && node` works inline
    el.append(...children.filter((child) => child != null && child !== false && child !== ''));
    return el;
  }

  /* ------------------------------------------------------------------ *
   * Filter bar
   * ------------------------------------------------------------------ */
  const buttons = []; // { el, option }
  let searchInput;
  let searchEl;
  let moreButton;
  let toolbar;
  let roving;

  function buildFilterBar() {
    searchInput = h('input', {
      id: 'bsp-q',
      className: 'bsp-search-input',
      type: 'search',
      name: 'q',
      placeholder: 'Search BeatSaver',
      autocomplete: 'off',
      enterKeyHint: 'search',
      'aria-keyshortcuts': '/',
    });

    const form = h(
      'form',
      {
        className: 'bsp-search-form',
        action: '/',
        method: 'get',
        onsubmit: (event) => {
          event.preventDefault();
          const q = searchInput.value.trim();
          navigateWith((p) => (q ? p.set('q', q) : p.delete('q')));
        },
      },
      h('label', { htmlFor: 'bsp-q', className: 'bsp-visually-hidden' }, 'Search maps'),
      searchInput,
      h('kbd', { className: 'bsp-kbd', 'aria-hidden': 'true' }, '/'),
      h(
        'button',
        { type: 'submit', className: 'bsp-search-button', title: 'Search', 'aria-label': 'Search' },
        h('i', { className: 'fas fa-search', 'aria-hidden': 'true' }),
      ),
    );

    toolbar = h('div', {
      className: 'bsp-toolbar',
      role: 'toolbar',
      'aria-label': 'Map filters',
      focusgroup: 'toolbar wrap',
    });

    GROUPS.forEach((group, i) => {
      const labelId = `bsp-group-${group.label.toLowerCase()}`;
      const segment = h('div', { className: 'bsp-segment' });
      const el = h(
        'div',
        { className: 'bsp-group', role: 'group', 'aria-labelledby': labelId },
        h('span', { id: labelId, className: 'bsp-group-label' }, group.label),
        segment,
      );
      for (const option of group.options) {
        const button = h(
          'button',
          {
            type: 'button',
            className: 'bsp-button',
            'aria-pressed': 'false',
            onclick: () => {
              const wasActive = button.getAttribute('aria-pressed') === 'true';
              if (group.exclusive && wasActive) return;
              navigateWith((p) => option.apply(p, wasActive));
            },
          },
          option.label,
        );
        buttons.push({ el: button, option });
        segment.append(button);
      }
      if (i > 0) toolbar.append(h('span', { className: 'bsp-separator', role: 'separator', 'aria-orientation': 'vertical' }));
      toolbar.append(el);
    });

    moreButton = h(
      'button',
      {
        type: 'button',
        className: 'bsp-button bsp-more',
        'aria-haspopup': 'dialog',
        'aria-expanded': 'false',
        onclick: openFilters,
      },
      'Filters',
    );
    toolbar.append(h('span', { className: 'bsp-separator', role: 'separator', 'aria-orientation': 'vertical' }), moreButton);

    roving = installRovingFallback(toolbar);

    searchEl = h('search', { className: 'bsp-search' }, form);
    return h('div', { className: 'bsp-bar' }, h('div', { className: 'container' }, searchEl, toolbar));
  }

  /* ------------------------------------------------------------------ *
   * Search placement: in the navbar row on wide screens, in the filter
   * row below 992px (where the site collapses the navbar into a menu).
   * ------------------------------------------------------------------ */
  function placeSearch(wide) {
    const navLists = document.querySelector('#navbar');
    const before = navLists?.querySelector(':scope > .navbar-nav:not(.me-auto)') ?? null;
    const [parent, ref] =
      wide && navLists
        ? [navLists, before]
        : [document.querySelector('.bsp-bar > .container'), document.querySelector('.bsp-toolbar')];
    if (!parent || searchEl.parentElement === parent) return;
    // moveBefore keeps focus and other state; insertBefore is the fallback
    if (typeof parent.moveBefore === 'function') parent.moveBefore(searchEl, ref);
    else parent.insertBefore(searchEl, ref);
  }

  /** "/" focuses the search, like on most sites; typing "/" in a field still types it. */
  function installSearchShortcut() {
    document.addEventListener('keydown', (event) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      const target = event.target;
      if (target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      event.preventDefault(); // also keeps Firefox's quick find closed
      // The header is inert while the filter window is open: use the window's own box
      const input = filterWindow?.form.querySelector('input[type="search"]') ?? searchInput;
      input.focus();
      input.select();
    });
  }

  /** Roving tabindex, only where the native `focusgroup` attribute is missing. */
  function installRovingFallback(bar) {
    if ('focusGroup' in HTMLElement.prototype) return null;

    const items = () => [...bar.querySelectorAll('button:not([hidden])')];
    const activate = (target) => items().forEach((b) => (b.tabIndex = b === target ? 0 : -1));
    const refresh = () => {
      const list = items();
      if (!list.some((b) => b.tabIndex === 0)) activate(list[0]);
    };

    bar.addEventListener('focusin', ({ target }) => {
      if (items().includes(target)) activate(target);
    });
    bar.addEventListener('keydown', (event) => {
      const list = items();
      const index = list.indexOf(event.target);
      if (index < 0) return;
      const rtl = getComputedStyle(bar).direction === 'rtl';
      const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 }[event.key];
      let next;
      if (step) next = list[(index + step + list.length) % list.length];
      else if (event.key === 'Home') next = list[0];
      else if (event.key === 'End') next = list.at(-1);
      else return;
      event.preventDefault();
      next.focus();
    });

    activate(items()[0]);
    return { refresh };
  }

  /** Bring the bar in line with the current URL. Safe to call any time. */
  let lastHref = '';
  function sync() {
    lastHref = location.href;
    document.documentElement.toggleAttribute('data-bsp-home', isHome());
    closeStaleFilters();
    const params = currentParams();
    for (const { el, option } of buttons) el.setAttribute('aria-pressed', String(option.active(params)));
    if (searchInput && document.activeElement !== searchInput) searchInput.value = params.get('q') ?? '';
    // The filters only act on the home page's map list
    if (toolbar) toolbar.hidden = !isHome();
    roving?.refresh();
    syncFilterChips();
    syncSiteTimes();
    syncProfile();
    syncMap();
    syncMappers();
  }

  /* ------------------------------------------------------------------ *
   * The site's filter panel. Its badges are click-only divs and its
   * switches are plain checkboxes: give them keyboard access and state
   * for assistive tech. React never sets these attributes, so it leaves
   * them alone; each is written only when it changes.
   * ------------------------------------------------------------------ */
  const isSelectedChip = (chip) => chip.style.opacity !== '0.4';

  function syncFilterChips() {
    const form = isHome() && document.querySelector(SITE.siteSearchForm);
    if (!form) return;
    for (const chip of form.querySelectorAll(SITE.filterChip)) {
      if (!chip.hasAttribute('tabindex')) chip.tabIndex = 0;
      if (chip.getAttribute('role') !== 'button') chip.setAttribute('role', 'button');
      const pressed = String(isSelectedChip(chip));
      if (chip.getAttribute('aria-pressed') !== pressed) chip.setAttribute('aria-pressed', pressed);
    }
    for (const input of form.querySelectorAll('.form-switch > input[type="checkbox"]')) {
      if (input.getAttribute('role') !== 'switch') input.setAttribute('role', 'switch');
    }
  }

  function installFilterChipKeys() {
    const chipOf = (target) => target.closest?.(`${SITE.siteSearchForm} ${SITE.filterChip}`);
    document.addEventListener('keydown', (event) => {
      if ((event.key !== 'Enter' && event.key !== ' ') || event.repeat) return;
      const chip = chipOf(event.target);
      if (!chip) return;
      event.preventDefault(); // Space would scroll, Enter would submit the form
      chip.click(); // Shift and Alt still apply: the site tracks them on its own keydown listener
    });
    // Selection lives in the inline style, which the page observer doesn't watch
    document.addEventListener('click', (event) => {
      if (chipOf(event.target)) requestAnimationFrame(syncFilterChips);
    });
  }

  /* ------------------------------------------------------------------ *
   * Filter window: the site's search form shown as a modal. React owns the
   * form, so it can't move into a <dialog>; as a popover it is drawn above
   * the page without moving. It is a manual popover, so Esc can close the
   * calendar alone, and the script adds what <dialog> would have done:
   * an inert page, closing and focus. Closing undoes every change.
   * ------------------------------------------------------------------ */
  let filterWindow = null; // { form, page, inerted } while open
  const pageKey = () => location.pathname + location.search;

  function openFilters() {
    const form = isHome() && document.querySelector(SITE.siteSearchForm);
    if (!form || filterWindow) return;

    // Last in the form: React's own children keep their order, and the grid puts it on top
    if (!form.querySelector(':scope > .bsp-filters-head')) {
      form.append(
        h(
          'div',
          { className: 'bsp-filters-head' },
          h('h2', { id: 'bsp-filters-title' }, 'Filters'),
          h(
            'button',
            { type: 'button', className: 'bsp-filters-close', title: 'Close', 'aria-label': 'Close filters', onclick: closeFilters },
            h('i', { className: 'fas fa-times', 'aria-hidden': 'true' }),
          ),
        ),
      );
    }

    for (const [name, value] of Object.entries(FILTER_WINDOW_ATTRIBUTES)) form.setAttribute(name, value);
    form.showPopover();

    const inerted = [];
    for (let el = form; el !== document.body; el = el.parentElement) {
      for (const sibling of el.parentElement.children) {
        if (sibling === el || sibling.inert) continue;
        sibling.inert = true;
        inerted.push(sibling);
      }
    }
    filterWindow = { form, page: pageKey(), inerted };
    const root = document.documentElement;
    const hasScrollbar = innerWidth > root.clientWidth; // measured before the lock removes it
    root.setAttribute('data-bsp-filters-open', hasScrollbar ? 'scrollbar' : '');
    moreButton.setAttribute('aria-expanded', 'true');
    form.focus({ preventScroll: true });
  }

  const FILTER_WINDOW_ATTRIBUTES = {
    popover: 'manual',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'bsp-filters-title',
    tabindex: '-1',
  };

  function closeFilters() {
    if (!filterWindow) return;
    const { form, inerted } = filterWindow;
    filterWindow = null;
    for (const el of inerted) el.inert = false;
    for (const name of Object.keys(FILTER_WINDOW_ATTRIBUTES)) form.removeAttribute(name); // without `popover` it closes
    document.documentElement.removeAttribute('data-bsp-filters-open');
    moreButton.setAttribute('aria-expanded', 'false');
    moreButton.focus({ preventScroll: true });
  }

  /** Back/forward, or React replacing the page, while the window is open. */
  function closeStaleFilters() {
    if (filterWindow && (!filterWindow.form.isConnected || filterWindow.page !== pageKey())) closeFilters();
  }

  function installFilterWindowDismissal() {
    // Only a press that starts outside counts, not a slider drag or text selection that ends there
    let pressedOutside = false;
    document.addEventListener(
      'pointerdown',
      (event) => {
        pressedOutside = filterWindow != null && !filterWindow.form.contains(event.target);
      },
      true,
    );
    document.addEventListener('click', (event) => {
      if (!filterWindow) return;
      const { form } = filterWindow;
      const outside = pressedOutside && !form.contains(event.target);
      // React listens on #root, so the site's own search has already run by now
      const searched = form.querySelector(SITE.siteSearchSubmit)?.contains(event.target);
      if (outside || searched) closeFilters();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !filterWindow || event.defaultPrevented || event.isComposing) return;
      if (event.target.closest?.(SITE.calendar)) return; // closes just the calendar
      event.preventDefault();
      closeFilters();
    });
  }

  /* ------------------------------------------------------------------ *
   * Map and playlist cards. React owns the card markup, so the script never rewrites
   * it: layout changes are CSS. The script only sets a `title` on text
   * that is actually truncated, the --bsp-cover custom property and the
   * data-bsp-* state that the badge styles need.
   * ------------------------------------------------------------------ */
  const watched = new WeakSet();
  const resizeObserver = new ResizeObserver((entries) => {
    for (const { target } of entries) syncTitle(target);
  });

  function syncTitle(el) {
    const full = el.textContent.trim();
    if (full && el.scrollWidth > el.clientWidth) {
      if (el.title !== full) el.title = full;
      if (!('bspTitle' in el.dataset)) el.dataset.bspTitle = '';
    } else if ('bspTitle' in el.dataset) {
      el.removeAttribute('title');
      delete el.dataset.bspTitle;
    }
  }

  /**
   * Expose the cover URL as --bsp-cover for the card's background panel.
   * NSFW covers stay unset until the site un-blurs them (drops .nsfw).
   */
  function syncCover(card) {
    const host = card.querySelector(':scope > .card.colored');
    if (!host) return;
    const img = host.querySelector('img.cover');
    setUrlVar(host, '--bsp-cover', img && !img.classList.contains('nsfw') ? img.getAttribute('src') : null);
  }

  /** Set (or clear) a url() custom property, writing only when the value changes. */
  function setUrlVar(host, prop, src) {
    // A URL's href has quotes and backslashes percent-encoded, so it is a safe CSS string.
    const value = src ? `url(${JSON.stringify(new URL(src, location.href).href)})` : '';
    if (host.style.getPropertyValue(prop) === value) return;
    if (value) host.style.setProperty(prop, value);
    else host.style.removeProperty(prop);
  }

  /** Set (or, for null, remove) an attribute, writing only when it changes. */
  function setAttr(el, name, value) {
    if (el.getAttribute(name) === value) return;
    if (value == null) el.removeAttribute(name);
    else el.setAttribute(name, value);
  }

  /** What the badge styles can't select on their own: ranked or qualified, and each difficulty's place in its characteristic's group. */
  function syncBadges(card) {
    const list = card.querySelector('.ranked-statuses');
    if (list) {
      const states = [...list.querySelectorAll(':scope > .ranked-status')].map((el) => {
        const state = el.textContent.trim().toLowerCase();
        setAttr(el, 'data-bsp-status', state);
        return state;
      });
      setAttr(list, 'data-bsp-merged', states.length === 2 && states[0] === states[1] ? '' : null);
    }

    const badges = [...card.querySelectorAll('.diffs > .badge')];
    const modes = badges.map((el) => el.querySelector('img.mode')?.getAttribute('src'));
    badges.forEach((el, i) => {
      const first = i === 0 || modes[i - 1] !== modes[i];
      const last = i === badges.length - 1 || modes[i + 1] !== modes[i];
      setAttr(el, 'data-bsp-group', first ? (last ? 'only' : 'start') : last ? 'end' : 'middle');
    });
  }

  function processCard(card) {
    syncCover(card);
    syncBadges(card);
    card.querySelectorAll(SITE.truncatable).forEach(watchTitle);
  }

  /** Keep the full text as a tooltip for as long as the element cuts it off. */
  function watchTitle(el) {
    if (watched.has(el)) {
      syncTitle(el); // text may have changed without a resize
    } else {
      watched.add(el);
      resizeObserver.observe(el); // fires once on observe
    }
  }

  /* ------------------------------------------------------------------ *
   * Profile page. React owns the markup; the script adds its own nodes
   * (title pills, bio toggle, stats panel) and sets --bsp-avatar. Every
   * sync step writes only when something changed, so the mutations it
   * causes settle after one extra pass.
   * ------------------------------------------------------------------ */
  const isProfile = () => /^\/profile(?:\/\d+)?\/?$/.test(location.pathname);
  const profileApiUrl = () => {
    const id = location.pathname.match(/^\/profile\/(\d+)/)?.[1];
    return id ? `/api/users/id/${id}` : '/api/users/me';
  };
  // Firefox content scripts: content.fetch sends the page's cookies, as the site's own request does.
  const pageFetch = globalThis.content?.fetch?.bind(globalThis.content) ?? globalThis.fetch.bind(globalThis);

  const jsonCache = new Map(); // api url -> Promise<data>

  function loadJson(url, signal) {
    if (!jsonCache.has(url)) {
      const request = pageFetch(url, { signal, credentials: 'same-origin', headers: { accept: 'application/json' } })
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        });
      request.catch(() => jsonCache.delete(url)); // retry next time after a failure or abort
      jsonCache.set(url, request);
    }
    return jsonCache.get(url);
  }

  /** At most one request in flight per page; starting another (or leaving) aborts it. */
  function pageRequest(what) {
    let current = null; // { url, controller }
    return {
      pending: (url) => current?.url === url,
      abort() {
        current?.controller.abort();
        current = null;
      },
      start(url, onData) {
        this.abort();
        const controller = new AbortController();
        current = { url, controller };
        loadJson(url, controller.signal)
          .then(onData)
          .catch((error) => {
            if (error.name !== 'AbortError') console.warn(`[BeatSaver Plus] Could not load ${what}:`, error);
          })
          .finally(() => {
            if (current?.controller === controller) current = null;
          });
      },
    };
  }

  const statsRequest = pageRequest('profile stats');

  function syncProfile() {
    if (!isProfile()) {
      statsRequest.abort();
      return;
    }
    const identity = document.querySelector(SITE.profileIdentity);
    if (identity) {
      setUrlVar(identity, '--bsp-avatar', identity.querySelector('img.rounded-circle')?.getAttribute('src'));
      syncTitlePills(identity);
    }

    const about = document.querySelector(SITE.profileAbout);
    const body = about?.querySelector(':scope > .card-body');
    if (!body) return;

    const url = profileApiUrl();
    if (about.dataset.bspUrl !== url) {
      // A different user: drop the previous user's panel and bio state
      about.dataset.bspUrl = url;
      about.removeAttribute('data-bsp-bio-open');
      body.querySelector(':scope > .bsp-stats')?.remove();
      about.removeAttribute('data-bsp-stats');
    }
    syncBio(about, body);

    if (body.querySelector(':scope > .bsp-stats') || statsRequest.pending(url)) return;
    statsRequest.start(url, (user) => {
      const current = document.querySelector(SITE.profileAbout);
      if (profileApiUrl() !== url || !current) return;
      renderStats(current, user);
    });
  }

  /** Title pills from the site's own comma-joined titles line (kept for assistive tech). */
  function syncTitlePills(identity) {
    const titles = identity.querySelector(':scope > .card-body > .d-flex p.text-muted');
    if (!titles) return;
    const text = titles.textContent.trim();
    let pills = titles.parentElement.querySelector(':scope > .bsp-titles');
    if (pills?.dataset.text === text) return;
    pills ??= h('div', { className: 'bsp-titles', 'aria-hidden': 'true' });
    pills.dataset.text = text;
    pills.replaceChildren(...text.split(/\s*,\s*/).filter(Boolean).map((t) => h('span', { className: 'bsp-pill' }, t)));
    if (!pills.isConnected) titles.after(pills);
  }

  /* Bio: clamped to a few lines, with a Show more / Show less toggle when it overflows */
  const bioObserver = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const about = target.closest('.card.user-info');
      if (about) updateBioToggle(about);
    }
  });
  let observedBio = null;

  function syncBio(about, body) {
    const bio = body.querySelector(':scope > span:first-child');
    if (bio !== observedBio) {
      if (observedBio) bioObserver.unobserve(observedBio);
      if (bio) bioObserver.observe(bio);
      observedBio = bio;
    }
    if (!body.querySelector(':scope > .bsp-bio-toggle')) {
      body.append(
        h(
          'button',
          {
            type: 'button',
            className: 'bsp-bio-toggle',
            hidden: true,
            'aria-expanded': 'false',
            onclick: () => {
              about.toggleAttribute('data-bsp-bio-open');
              updateBioToggle(about);
            },
          },
          'Show more',
        ),
      );
    }
    updateBioToggle(about);
  }

  function updateBioToggle(about) {
    const bio = about.querySelector(':scope > .card-body > span:first-child');
    const toggle = about.querySelector(':scope > .card-body > .bsp-bio-toggle');
    if (!toggle) return;
    const open = about.hasAttribute('data-bsp-bio-open');
    // While clamped, show the toggle only if the text is cut off; once open, keep it to collapse again
    const show = open || (bio != null && bio.scrollHeight > bio.clientHeight + 1);
    if (toggle.hidden === show) toggle.hidden = !show;
    const label = open ? 'Show less' : 'Show more';
    if (toggle.textContent !== label) toggle.textContent = label;
    if (toggle.getAttribute('aria-expanded') !== String(open)) toggle.setAttribute('aria-expanded', String(open));
  }

  /* Stats panel */
  const number = new Intl.NumberFormat();
  const number1 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

  function formatMonthYear(iso) {
    const options = { month: 'short', year: 'numeric' };
    return T ? T.Instant.from(iso).toLocaleString(undefined, options) : new Date(iso).toLocaleDateString(undefined, options);
  }

  /** "3 weeks ago": the largest unit that fits, calendar-aware with Temporal. */
  function formatRelative(iso) {
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
    let parts;
    if (T) {
      const zone = T.Now.timeZoneId();
      const then = T.Instant.from(iso).toZonedDateTimeISO(zone);
      const d = T.Now.zonedDateTimeISO(zone).since(then, { largestUnit: 'year', smallestUnit: 'minute' });
      parts = { year: d.years, month: d.months, week: Math.floor(d.days / 7), day: d.days, hour: d.hours, minute: d.minutes };
    } else {
      const minutes = Math.max(0, (Date.now() - Date.parse(iso)) / 60_000);
      const days = minutes / 1440;
      parts = { year: days / 365.25, month: days / 30.44, week: days / 7, day: days, hour: minutes / 60, minute: minutes };
    }
    for (const unit of ['year', 'month', 'week', 'day', 'hour', 'minute']) {
      const value = Math.floor(parts[unit]);
      if (value >= 1) return rtf.format(-value, unit);
    }
    return rtf.format(0, 'minute');
  }

  /** Average map length, e.g. "3m 25s" (or "1h 2m 5s"). */
  function formatDuration(seconds) {
    const total = Math.round(seconds);
    const parts = { hours: Math.floor(total / 3600), minutes: Math.floor(total / 60) % 60, seconds: total % 60 };
    if (typeof Intl.DurationFormat === 'function') {
      return new Intl.DurationFormat(undefined, { style: 'narrow' }).format(parts);
    }
    const clock = `${pad(parts.minutes)}:${pad(parts.seconds)}`;
    return parts.hours ? `${parts.hours}:${clock}` : clock.replace(/^0/, '');
  }

  const DIFFICULTIES = [
    ['easy', 'Easy'],
    ['normal', 'Normal'],
    ['hard', 'Hard'],
    ['expert', 'Expert'],
    ['expertPlus', 'Expert+'],
  ];

  function tile(label, value, ...extra) {
    return h('div', { className: 'bsp-tile' }, h('dt', {}, label), h('dd', {}, value), ...extra.filter(Boolean));
  }

  /** Full local date and time, e.g. "13 April 2024 at 22:33" (for tooltips). */
  function formatDate(iso) {
    const options = { dateStyle: 'long', timeStyle: 'short' };
    return T ? T.Instant.from(iso).toLocaleString(undefined, options) : new Date(iso).toLocaleString(undefined, options);
  }

  /** Song length as a clock, e.g. "2:02" (or "1:02:05"). */
  function formatClock(seconds) {
    const total = Math.round(seconds);
    const parts = { hours: Math.floor(total / 3600), minutes: Math.floor(total / 60) % 60, seconds: total % 60 };
    if (typeof Intl.DurationFormat === 'function') {
      // Digital style pads the leading minutes ("02:02"); song lengths read better as "2:02"
      const text = new Intl.DurationFormat(undefined, { style: 'digital', hoursDisplay: 'auto' }).format(parts);
      return parts.hours ? text : text.replace(/^0(?=\d)/, '');
    }
    return parts.hours ? `${parts.hours}:${pad(parts.minutes)}:${pad(parts.seconds)}` : `${parts.minutes}:${pad(parts.seconds)}`;
  }

  /** Short local date, e.g. "Aug 18, 2026". */
  function formatShortDate(iso) {
    const options = { dateStyle: 'medium' };
    return T ? T.Instant.from(iso).toLocaleString(undefined, options) : new Date(iso).toLocaleDateString(undefined, options);
  }

  /** The site-wide date style: "Aug 18, 2026 (3 months ago)". */
  const dateText = (iso) => `${formatShortDate(iso)} (${formatRelative(iso)})`;

  const sub = (...children) => h('dd', { className: 'bsp-tile-sub' }, ...children);
  // bsp-time: the script's own times, which syncSiteTimes leaves alone
  const time = (iso, text = dateText(iso)) => h('time', { className: 'bsp-time', dateTime: iso, title: formatDate(iso) }, text);

  /**
   * The site's own relative times (react-timeago, which rewrites its text on a
   * timer): the short date goes in data-bsp-date, and CSS shows it before the
   * text as "Aug 18, 2026 (3 months ago)".
   */
  function syncSiteTimes() {
    for (const el of document.querySelectorAll(`${SITE.reactRoot} time[datetime]:not(.bsp-time)`)) {
      const iso = el.getAttribute('datetime');
      let text = '';
      try {
        text = iso ? formatShortDate(new Date(iso).toISOString()) : '';
      } catch { /* not a date: leave it */ }
      if (el.dataset.bspDate !== text) {
        if (text) el.dataset.bspDate = text;
        else delete el.dataset.bspDate;
      }
    }
  }

  function renderStats(about, user) {
    const body = about.querySelector(':scope > .card-body');
    if (!body) return;
    body.querySelector(':scope > .bsp-stats')?.remove();
    const s = user?.stats;
    if (!s || (!s.totalMaps && !s.totalPlaylists)) {
      about.removeAttribute('data-bsp-stats');
      return;
    }

    const votes = s.totalUpvotes + s.totalDownvotes;
    const ratio = h('dd', { className: 'bsp-ratio', 'aria-hidden': 'true' }, h('span'));
    ratio.style.setProperty('--bsp-up-share', votes ? s.totalUpvotes / votes : 0);

    const tiles = [
      tile('Maps', number.format(s.totalMaps), s.rankedMaps > 0 && sub(`${number.format(s.rankedMaps)} ranked`)),
      s.totalMaps > 0 &&
        tile(
          'Rating',
          `${number1.format(s.avgScore)}%`,
          sub(
            h('span', { className: 'bsp-up' }, h('span', { 'aria-hidden': 'true' }, '▲ '), number.format(s.totalUpvotes)),
            h('span', { className: 'bsp-visually-hidden' }, ' upvotes'),
            ' · ',
            h('span', { className: 'bsp-down' }, h('span', { 'aria-hidden': 'true' }, '▼ '), number.format(s.totalDownvotes)),
            h('span', { className: 'bsp-visually-hidden' }, ' downvotes'),
          ),
          ratio,
        ),
      s.totalMaps > 0 && tile('Avg BPM', number1.format(s.avgBpm)),
      s.totalMaps > 0 && tile('Avg length', formatDuration(s.avgDuration)),
      s.firstUpload && tile('Mapping since', time(s.firstUpload, formatMonthYear(s.firstUpload))),
      s.lastUpload && tile('Last upload', time(s.lastUpload, formatMonthYear(s.lastUpload))),
    ].filter(Boolean);

    const panel = h('section', { className: 'bsp-stats', 'aria-label': 'Statistics' }, h('dl', { className: 'bsp-tiles' }, ...tiles));

    const ds = s.diffStats;
    const spread = DIFFICULTIES.map(([key, label]) => [key, label, ds?.[key] ?? 0]).filter(([, , n]) => n > 0);
    const total = spread.reduce((sum, [, , n]) => sum + n, 0);
    if (total > 0) {
      const summary = spread.map(([, label, n]) => `${label} ${number.format(n)}`).join(', ');
      const bar = h('div', { className: 'bsp-spread-bar', role: 'img', 'aria-label': `Difficulty spread: ${summary}` });
      const legend = h('ul', { className: 'bsp-spread-legend', 'aria-hidden': 'true' });
      for (const [key, label, n] of spread) {
        const segment = h('span', { className: `bsp-diff-${key}` });
        segment.style.flexGrow = String(n);
        bar.append(segment);
        legend.append(
          h(
            'li',
            { className: `bsp-diff-${key}` },
            h('span', { className: 'bsp-swatch' }),
            label,
            h('span', { className: 'bsp-spread-count' }, `${number.format(n)} · ${Math.round((n / total) * 100)}%`),
          ),
        );
      }
      panel.append(h('div', { className: 'bsp-spread' }, h('h3', {}, 'Difficulty spread'), bar, legend));
    }

    body.append(panel);
    about.setAttribute('data-bsp-stats', '');
  }

  /* ------------------------------------------------------------------ *
   * Mappers page. The table stays React's; the script adds a label or a
   * sort button to each heading (its click bubbles to the site's handler
   * on the cell) and marks the cells that CSS can't style from their text.
   * ------------------------------------------------------------------ */
  const isMappers = () => /^\/mappers\/?$/.test(location.pathname);

  // In the site's column order. `label`: shown beside headings that are only an icon
  const MAPPER_COLUMNS = [
    { name: 'Rank' },
    { name: 'Avatar' },
    { name: 'Mapper' },
    { name: 'Average BPM', label: 'BPM' },
    { name: 'Average length', label: 'Length' },
    { name: 'Total upvotes', label: 'Upvotes' },
    { name: 'Total downvotes', label: 'Downvotes' },
    { name: 'Upvote ratio', label: 'Ratio' },
    { name: 'Total maps', label: 'Maps' },
    { name: 'Ranked maps', label: 'Ranked' },
    { name: 'First upload' },
    { name: 'Last upload' },
    { name: 'Days since the last upload' },
    { name: 'Days between the first and last upload' },
    { name: 'Download a playlist of their maps' },
  ];

  function syncMapperHeading(th, { name, label }) {
    // BeatSaver decides whether the list can be sorted, and only then sets aria-sort
    const sortable = th.hasAttribute('aria-sort');
    const tag = sortable ? 'button' : 'span';
    const own = th.querySelector(':scope > .bsp-heading');
    if (own?.localName !== tag) {
      own?.remove();
      if (sortable) th.append(h('button', { type: 'button', className: 'bsp-heading', 'aria-label': label ? null : `Sort by ${name.toLowerCase()}` }, label ?? ''));
      else if (label) th.append(h('span', { className: 'bsp-heading' }, label));
    }
    setAttr(th, 'title', name);
    const siteIcon = th.querySelector(':scope > i');
    if (siteIcon) setAttr(siteIcon, 'aria-hidden', 'true');
  }

  function syncMapperRow(row) {
    const cells = row.cells;
    if (cells.length !== MAPPER_COLUMNS.length) return;
    const textOf = (i) => cells[i].textContent.trim();
    const nameLink = cells[2].querySelector('a');
    if (nameLink) watchTitle(nameLink);

    const share = Number.parseFloat(textOf(7)) / 100;
    const voted = Number.isFinite(share) && !(textOf(5) === '0' && textOf(6) === '0');
    setAttr(cells[7], 'data-bsp-bar', voted ? '' : null);
    const value = voted ? String(share) : '';
    if (cells[7].style.getPropertyValue('--bsp-up-share') !== value) cells[7].style.setProperty('--bsp-up-share', value);

    for (const i of [10, 11]) {
      const text = textOf(i);
      const [, y, m, d] = text.match(/^(\d{4})-(\d\d)-(\d\d)$/) ?? [];
      const iso = y && new Date(y, m - 1, d).toISOString(); // a local date, as the site prints it
      setAttr(cells[i], 'data-bsp-date', text ? (iso ? formatMonthYear(iso) : '–') : null); // "Invalid date" without maps
      setAttr(cells[i], 'title', iso ? formatShortDate(iso) : null);
    }

    const download = cells[14].querySelector('a');
    if (download) {
      const name = `Download a playlist of ${textOf(2)}'s maps`;
      setAttr(download, 'title', name);
      setAttr(download, 'aria-label', name);
    }
  }

  function syncMappers() {
    const table = isMappers() && document.querySelector(SITE.mappers);
    if (!table?.tHead) return;
    const headings = [...(table.tHead.rows[0]?.cells ?? [])];
    if (headings.length !== MAPPER_COLUMNS.length) return; // the site changed its columns
    headings.forEach((th, i) => syncMapperHeading(th, MAPPER_COLUMNS[i]));
    for (const row of table.tBodies[0]?.rows ?? []) syncMapperRow(row);
  }

  /** The name's link covers its row, except the date cells: they sit above it for their tooltips, so they pass clicks on. */
  function installMapperDateClicks() {
    document.addEventListener('click', (event) => {
      const cell = event.target.closest?.(`${SITE.mappers} td[data-bsp-date]`);
      if (!cell) return;
      const { ctrlKey, metaKey, shiftKey } = event;
      cell.parentElement.cells[2].querySelector('a')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey, metaKey, shiftKey }));
    });
  }

  /* ------------------------------------------------------------------ *
   * Map page. React's pieces stay where they are: CSS turns #root into
   * one grid and places them, next to the script's own hero, difficulty
   * panel and leaderboards (built from the map and scores APIs, added to #root).
   * Until that data has rendered, or if it fails, the site's layout stays.
   * ------------------------------------------------------------------ */
  const mapRoute = () => location.pathname.match(/^\/(maps|beatsaver)\/([0-9a-z]+)\/?$/i);
  const isMap = () => mapRoute() != null;
  const mapApiUrl = () => {
    const route = mapRoute();
    return route && `/api/maps/${route[1].toLowerCase() === 'maps' ? 'id' : 'beatsaver'}/${route[2]}`;
  };

  const mapRequest = pageRequest('map details');
  let mapState = null; // { url, map, version, panel, backdrop, diffId }

  const CHARACTERISTICS = {
    standard: 'Standard',
    onesaber: 'One Saber',
    noarrows: 'No Arrows',
    '90degree': '90 Degree',
    '360degree': '360 Degree',
    lightshow: 'Lightshow',
    lawless: 'Lawless',
    legacy: 'Legacy',
  };
  const SENTIMENT = {
    PENDING: ['Pending', ''],
    VERY_NEGATIVE: ['Very Negative', 'bsp-down'],
    MOSTLY_NEGATIVE: ['Mostly Negative', 'bsp-down'],
    MIXED: ['Mixed', ''],
    MOSTLY_POSITIVE: ['Mostly Positive', 'bsp-up'],
    VERY_POSITIVE: ['Very Positive', 'bsp-up'],
  };
  // The site's badge colours (main.css), for chips tinted like its tag, environment and characteristic badges
  const BADGE_COLORS = {
    primary: '#375a7f', secondary: '#444', success: '#00a279', info: '#3498db', warning: '#f39c12',
    danger: '#b52a1c', 'danger-light': '#ff4c38', light: '#999', dark: '#303030', blue: '#1268a1',
    green: '#008055', expert: '#b52a1c', purple: '#7646af', hard: '#bd5500', unsure: '#fff301', patreon: '#f47fff',
  };
  const badgeColor = (badge) => [...(badge?.classList ?? [])].map((c) => BADGE_COLORS[c.replace(/^badge-/, '')]).find(Boolean);

  // Leaderboards: the site's /api/scores proxy, one board per service
  const BOARDS = [
    { type: 'ScoreSaber', board: 'https://scoresaber.com/leaderboard/', player: 'https://scoresaber.com/u/' },
    { type: 'BeatLeader', board: 'https://beatleader.com/leaderboard/global/', player: 'https://beatleader.com/u/', playerIds: beatLeaderIds },
  ];
  const BOARD_PAGE_SIZE = 12; // scores per page of the proxy

  /** GET JSON from another origin: the site's CSP blocks fetch, so this goes through the userscript manager. */
  function crossOriginJson(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') throw new Error('GM_xmlhttpRequest is unavailable');
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers: { accept: 'application/json' },
        anonymous: true, // no cookies
        timeout: 15000,
        onload: ({ status, responseText }) => {
          if (status < 200 || status >= 300) {
            reject(new Error(`HTTP ${status}`));
            return;
          }
          try {
            resolve(JSON.parse(responseText));
          } catch (error) {
            reject(error);
          }
        },
        onerror: () => reject(new Error('Request failed')),
        onabort: () => reject(new Error('Request aborted')),
        ontimeout: () => reject(new Error('Request timed out')),
      });
    });
  }

  /**
   * Player name -> ID for one page of a BeatLeader board: the site's proxy sends 0 for every BeatLeader ID.
   * A name used twice on the page is left out, as it could link to the wrong player.
   */
  async function beatLeaderIds(uid, page) {
    const data = await crossOriginJson(
      `https://api.beatleader.com/leaderboard/${encodeURIComponent(uid)}?page=${page}&count=${BOARD_PAGE_SIZE}`,
    );
    const ids = new Map();
    for (const { player, playerId } of data.scores ?? []) {
      if (player?.name) ids.set(player.name, ids.has(player.name) ? null : playerId);
    }
    return ids;
  }
  const DIFFICULTY_IDX = { easy: 1, normal: 3, hard: 5, expert: 7, expertplus: 9 };

  const MOD_FLAGS = [
    ['chroma', 'Chroma'],
    ['ne', 'Noodle Extensions'],
    ['me', 'Mapping Extensions'],
    ['cinema', 'Cinema'],
    ['vivify', 'Vivify'],
  ];

  // Letters and digits only, in any script (so Japanese titles still compare)
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const characteristicName = (c) => CHARACTERISTICS[norm(c)] ?? String(c);
  const difficultyName = (d) => DIFFICULTIES.find(([key]) => norm(key) === norm(d))?.[1] ?? String(d);
  const difficultyKey = (d) => DIFFICULTIES.find(([key]) => norm(key) === norm(d))?.[0];
  const diffId = (d) => `${norm(d.characteristic)}/${norm(d.difficulty)}`;

  /**
   * The API difficulty for one of the site's difficulty rows: the characteristic
   * from the icon's file name, the difficulty from the start of its title
   * ("Expert+ Standard"). Longest names first, so "Expert" can't match "Expert+".
   */
  function diffForRow(row, diffs) {
    const img = row?.querySelector('img.mode');
    if (!img) return null;
    const characteristic = img.getAttribute('src')?.match(/([^/]+)\.svg$/)?.[1];
    const title = img.getAttribute('title') ?? '';
    const candidates = diffs
      .filter((d) => norm(d.characteristic) === norm(characteristic))
      .sort((a, b) => difficultyName(b.difficulty).length - difficultyName(a.difficulty).length);
    return candidates.find((d) => title.startsWith(`${difficultyName(d.difficulty)} `)) ?? null;
  }

  /**
   * Jump distance (m) and reaction time (ms), as Beat Saber spawns notes:
   * the half jump starts at 4 beats and halves until it fits in 18 m,
   * then the map's offset is added, with a floor of a quarter beat.
   */
  function jumpStats(njs, offset, bpm) {
    if (!(njs > 0) || !(bpm > 0)) return null;
    const beat = 60 / bpm;
    let halfJump = 4;
    while (njs * beat * halfJump > 17.999) halfJump /= 2;
    halfJump = Math.max(halfJump + (offset || 0), 0.25);
    return { jd: njs * beat * halfJump * 2, rt: beat * halfJump * 1000 };
  }

  /** A same-page link: react-router handles it without a reload; modified clicks behave as usual. */
  function routeLink(href, props, ...children) {
    return h(
      'a',
      {
        href,
        ...props,
        onclick: (event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          navigate(new URL(href, location.origin));
        },
      },
      ...children,
    );
  }

  const icon = (name) => h('i', { className: `fas fa-${name}`, 'aria-hidden': 'true' });
  const hidden = (text) => h('span', { className: 'bsp-visually-hidden' }, text);
  const chip = (title, ...children) => h('span', { className: 'bsp-chip', title }, ...children);

  function clearMap(root) {
    mapState?.boards.forEach((b) => b.abort());
    if (mapState?.badges) badgesObserver.unobserve(mapState.badges);
    if (mapState?.backdrop) backdropObserver.unobserve(mapState.backdrop);
    root.style.removeProperty('--bsp-badges-end');
    if (observedDesc) descObserver.unobserve(observedDesc);
    observedDesc = null;
    root.removeAttribute('data-bsp-desc-open');
    mapState = null;
    root.querySelectorAll(':scope > .bsp-map-node').forEach((node) => node.remove());
    root.removeAttribute('data-bsp-map');
  }

  function syncMap() {
    const root = document.querySelector(SITE.reactRoot);
    if (!root) return;
    const url = isMap() ? mapApiUrl() : null;
    if (mapState && mapState.url !== url) clearMap(root);
    if (!url) {
      mapRequest.abort();
      return;
    }
    // Wait for React to render the page (and its difficulty rows)
    const card = root.querySelector(SITE.mapCard);
    if (!card || !root.querySelector(SITE.mapStats)) return;

    if (mapState) {
      syncMapLive(root, card);
      return;
    }
    if (mapRequest.pending(url)) return;
    mapRequest.start(url, (map) => {
      const current = document.querySelector(SITE.reactRoot);
      if (mapApiUrl() !== url || !current || mapState) return;
      renderMap(current, url, map);
    });
  }

  /** The parts that follow the page: the cover (and NSFW reveal), and the selected difficulty. */
  function syncMapLive(root, card) {
    const img = card.querySelector('img.cover');
    setUrlVar(mapState.backdrop, '--bsp-cover', img && !img.classList.contains('nsfw') ? img.getAttribute('src') : null);

    // Reviews render only while their tab is active; the tab bar is hidden and the boards replace the scores
    const reviewsTab = root.querySelector('#nav-rv');
    if (reviewsTab && !reviewsTab.classList.contains('active')) reviewsTab.click();

    syncDescription(root, card);

    const diffs = mapState.version.diffs;
    const diff = diffForRow(root.querySelector(`${SITE.mapStats} > a.active`), diffs) ?? diffs[0];
    if (!diff || mapState.diffId === diffId(diff)) return;
    mapState.diffId = diffId(diff);
    mapState.panel.replaceChildren(...renderDiffPanel(diff, mapState.map));
    mapState.boards.forEach((b) => b.reset(diff));
  }

  function renderMap(root, url, map) {
    const version = map.versions?.find((v) => v.state === 'Published');
    // Deleted and unpublished (testplay) maps keep the site's own page
    if (!version?.diffs?.length || map.deletedAt) return;

    const siteInfo = root.querySelector(SITE.mapInfoList);
    const backdrop = h('div', { className: 'bsp-map-node bsp-map-backdrop', 'aria-hidden': 'true' });
    backdropObserver.observe(backdrop);
    const panel = h('aside', { className: 'bsp-map-node bsp-map-panel', 'aria-label': 'Selected difficulty' });
    const boards = BOARDS.map((info) => leaderboard(info, version.hash));
    const descToggle = h(
      'button',
      {
        type: 'button',
        className: 'bsp-map-node bsp-desc-toggle',
        hidden: true,
        'aria-expanded': 'false',
        onclick: () => {
          root.toggleAttribute('data-bsp-desc-open');
          updateDescToggle(root);
        },
      },
      'Show more',
    );
    const [info, badges] = renderMapInfo(map, siteInfo);
    mapState = { url, map, version, panel, backdrop, boards, descToggle, badges, diffId: null };

    root.prepend(info, ...(badges ? [badges] : []));
    if (badges) badgesObserver.observe(badges);
    root.append(
      backdrop,
      panel,
      descToggle,
      h('section', { className: 'bsp-map-node bsp-boards', 'aria-label': 'Leaderboards' }, ...boards.map((b) => b.el)),
    );
    root.setAttribute('data-bsp-map', '');
    syncMapLive(root, root.querySelector(SITE.mapCard));
  }

  /* The pills' height (plus the gap after them), so the link buttons can sit under them in the same grid area */
  const badgesObserver = new ResizeObserver(([entry]) => {
    const root = document.querySelector(SITE.reactRoot);
    if (!root || !mapState) return;
    const size = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.offsetHeight;
    const value = size > 0 ? `calc(${Math.ceil(size)}px + 1rem)` : '';
    if (root.style.getPropertyValue('--bsp-badges-end') === value) return;
    if (value) root.style.setProperty('--bsp-badges-end', value);
    else root.style.removeProperty('--bsp-badges-end');
  });

  /* The hero's height while the description is collapsed: the backdrop image keeps that size */
  const backdropObserver = new ResizeObserver(([entry]) => {
    const root = document.querySelector(SITE.reactRoot);
    if (!root || root.hasAttribute('data-bsp-desc-open')) return;
    const size = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.offsetHeight;
    if (!(size > 0)) return;
    const value = `${Math.round(size)}px`;
    if (entry.target.style.getPropertyValue('--bsp-backdrop-size') !== value) entry.target.style.setProperty('--bsp-backdrop-size', value);
  });

  /* Description: clamped to a few lines, with a Show more / Show less toggle when it overflows */
  const descObserver = new ResizeObserver(() => {
    const root = document.querySelector(SITE.reactRoot);
    if (root && mapState) updateDescToggle(root);
  });
  let observedDesc = null;

  function syncDescription(root, card) {
    const text = card.querySelector('.mapinfo > .card-text > p');
    if (text !== observedDesc) {
      if (observedDesc) descObserver.unobserve(observedDesc);
      if (text) descObserver.observe(text);
      observedDesc = text;
    }
    updateDescToggle(root);
  }

  function updateDescToggle(root) {
    const toggle = mapState?.descToggle;
    if (!toggle) return;
    const text = observedDesc;
    const open = root.hasAttribute('data-bsp-desc-open');
    // While clamped, show the toggle only if the text is cut off; once open, keep it to collapse again
    const show = text != null && text.textContent.trim() !== '' && (open || text.scrollHeight > text.clientHeight + 1);
    if (toggle.hidden === show) toggle.hidden = !show;
    const label = open ? 'Show less' : 'Show more';
    if (toggle.textContent !== label) toggle.textContent = label;
    if (toggle.getAttribute('aria-expanded') !== String(open)) toggle.setAttribute('aria-expanded', String(open));
  }

  /**
   * One leaderboard (ScoreSaber or BeatLeader) in the site's own score-table
   * markup, so its CSS (a scrolling body, column widths) applies. Loads the
   * first three pages, then the next one when its body is scrolled near the end.
   */
  function leaderboard({ type, board, player, playerIds }, hash) {
    const heading = h('span', {}, type);
    const tbody = h('tbody');
    const el = h(
      'div',
      { className: 'bsp-board' },
      h('h2', { className: 'bsp-board-title' }, h('img', { src: `/static/${type.toLowerCase()}.svg`, alt: '', width: 20, height: 20 }), heading),
      h(
        'div',
        { className: 'scores' },
        h(
          'table',
          { className: 'table table-striped table-dark' },
          h(
            'thead',
            {},
            h('tr', {}, ...['#', 'Player', 'Score', 'Mods', '%', 'PP', ''].map((label) => h('th', { scope: 'col' }, label))),
          ),
          tbody,
        ),
      ),
    );

    let diff = null;
    let page = 1;
    let done = false;
    let controller = null;
    let rows = 0;

    const status = (text) => tbody.replaceChildren(h('tr', { className: 'bsp-board-status' }, h('td', { colSpan: 6 }, text)));

    const grade = (accuracy) =>
      accuracy > 0.9 ? 'text-info' : accuracy > 0.8 ? 'text-success' : accuracy > 0.7 ? '' : accuracy > 0.6 ? 'text-warning' : 'text-danger';

    const playerLink = (id, name) => h('a', { href: `${player}${id}`, target: '_blank', rel: 'noopener', title: name }, name);

    /** Links the names on a page of rows whose IDs the proxy didn't send. Without them, the names stay plain text. */
    async function linkPlayers(uid, pageNumber, scores, pageRows) {
      try {
        const ids = await playerIds(uid, pageNumber);
        scores.forEach(({ name }, i) => {
          const id = ids.get(name);
          // A name listed twice here is ambiguous too
          if (id && scores.filter((s) => s.name === name).length === 1) pageRows[i].cells[1].replaceChildren(playerLink(id, name));
        });
      } catch (error) {
        console.warn(`[BeatSaver Plus] ${type} player links:`, error);
      }
    }

    function row(score) {
      const accuracy = score.accuracy ?? (diff.maxScore ? score.score / diff.maxScore : 0);
      rows += 1;
      return h(
        'tr',
        {},
        h('th', { scope: 'row' }, number.format(rows)),
        h('td', {}, Number(score.playerId) ? playerLink(score.playerId, score.name) : score.name),
        h('td', {}, number.format(score.score)),
        h('td', {}, score.mods?.length ? score.mods.join(', ') : '-'),
        h('td', { className: grade(accuracy) }, `${(accuracy * 100).toFixed(2)}%`),
        h('td', {}, Number(score.pp ?? 0).toFixed(2)),
      );
    }

    async function loadNext() {
      if (done || controller || !diff) return;
      const current = new AbortController();
      controller = current;
      const mode = Math.max(0, SITE.characteristics.indexOf(norm(diff.characteristic)));
      const url =
        `/api/scores/${hash}/${page}?difficulty=${DIFFICULTY_IDX[norm(diff.difficulty)] ?? 9}` +
        `&gameMode=${mode}&type=${type}`;
      try {
        const response = await pageFetch(url, { signal: current.signal, credentials: 'same-origin', headers: { accept: 'application/json' } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        // Player IDs are numbers too big for JavaScript, which would round them: read them as strings
        const data = JSON.parse((await response.text()).replace(/("playerId"\s*:\s*)(\d+)/g, '$1"$2"'));
        if (controller !== current) return;
        controller = null;
        if (data.uid && !heading.querySelector('a')) {
          heading.replaceChildren(h('a', { href: `${board}${data.uid}`, target: '_blank', rel: 'noopener' }, type));
        }
        const scores = data.scores ?? [];
        if (page === 1) tbody.replaceChildren();
        if (!scores.length) {
          done = true;
          if (page === 1) status('No scores yet');
          return;
        }
        const pageRows = scores.map(row);
        tbody.append(...pageRows);
        if (playerIds && data.uid) linkPlayers(data.uid, page, scores, pageRows);
        // The header's last, empty column sits over the body's scrollbar: match its real width
        const scrollbar = tbody.offsetWidth - tbody.clientWidth;
        if (el.style.getPropertyValue('--bsp-scrollbar') !== `${scrollbar}px`) el.style.setProperty('--bsp-scrollbar', `${scrollbar}px`);
        page += 1;
        if (page <= 3) loadNext();
        else if (tbody.scrollHeight - tbody.clientHeight - tbody.scrollTop < 100) loadNext(); // still room below
      } catch (error) {
        if (controller !== current) return;
        controller = null;
        if (error.name === 'AbortError') return;
        done = true;
        if (page === 1) status("Couldn't load scores");
        console.warn(`[BeatSaver Plus] ${type} scores:`, error);
      }
    }

    tbody.addEventListener('scroll', () => {
      if (tbody.scrollHeight - (tbody.scrollTop + tbody.clientHeight) < 100) loadNext();
    }, { passive: true });

    return {
      el,
      abort() {
        controller?.abort();
        controller = null;
      },
      reset(next) {
        this.abort();
        diff = next;
        page = 1;
        rows = 0;
        done = false;
        tbody.scrollTop = 0;
        status('Loading…');
        loadNext();
      },
    };
  }

  function userLink(user) {
    return routeLink(`/profile/${user.id}`, { className: 'bsp-map-user' }, user.name);
  }

  /** "!bsr <key>" chip that copies the command; the status bubble beside it reports the result. */
  function bsrChip(key) {
    const command = `!bsr ${key}`;
    const tip = h('span', { className: 'bsp-copy-tip', role: 'status' });
    const glyph = icon('copy');
    let timer = 0;
    const report = (ok) => {
      clearTimeout(timer);
      glyph.className = `fas fa-${ok ? 'check' : 'times'}`;
      tip.textContent = '';
      requestAnimationFrame(() => (tip.textContent = ok ? 'Copied' : 'Copy failed'));
      timer = setTimeout(() => {
        glyph.className = 'fas fa-copy';
        tip.textContent = '';
      }, 2000);
    };
    const button = h(
      'button',
      {
        type: 'button',
        className: 'bsp-chip bsp-chip-button',
        title: `Copy “${command}” for Beat Saber chat requests`,
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(command);
            report(true);
          } catch {
            report(false);
          }
        },
      },
      glyph,
      h('code', {}, command),
    );
    return h('span', { className: 'bsp-copy' }, button, tip);
  }

  const avatar = (user, size) =>
    user.avatar ? h('img', { className: 'bsp-map-avatar', src: user.avatar, alt: '', width: size, height: size }) : '';

  /**
   * "mapped by" line. Up to MAPPERS_SHOWN mappers are listed in full, each with their avatar; a bigger
   * collab shows the first few as an overlapping avatar stack and names, and "& N others" opens the full list.
   */
  const MAPPERS_SHOWN = 4;
  function renderMappers(mappers, levelAuthorName) {
    const author = levelAuthorName ? h('span', { className: 'bsp-muted' }, ` (${levelAuthorName})`) : '';
    // A comma stays attached to the name before it
    const named = (list, last) =>
      list.flatMap((user, i) => [
        i > 0 && i === last ? '&' : '',
        h('span', { className: 'bsp-map-mapper' }, avatar(user, 32), userLink(user), i < last - 1 ? ',' : ''),
      ]);

    if (mappers.length <= MAPPERS_SHOWN) {
      return h('p', { className: 'bsp-map-mappers' }, 'mapped by', ...named(mappers, mappers.length - 1), author);
    }

    const lead = mappers.slice(0, MAPPERS_SHOWN - 1);
    const rest = mappers.length - lead.length;
    const stack = h(
      'span',
      { className: 'bsp-map-stack' },
      ...lead.map((user) => routeLink(`/profile/${user.id}`, { title: user.name, 'aria-label': user.name }, avatar(user, 32))),
      h('span', { className: 'bsp-map-stack-more', 'aria-hidden': 'true' }, `+${rest}`),
    );
    const list = h(
      'ul',
      { className: 'bsp-map-crew', id: 'bsp-map-crew', hidden: true, 'aria-label': `All ${mappers.length} mappers` },
      ...mappers.map((user) => h('li', {}, avatar(user, 24), userLink(user))),
    );
    const toggle = h(
      'button',
      {
        type: 'button',
        className: 'bsp-map-crew-toggle',
        'aria-expanded': 'false',
        'aria-controls': list.id,
        onclick: () => {
          list.hidden = !list.hidden;
          toggle.setAttribute('aria-expanded', String(!list.hidden));
        },
      },
      `${rest} others`,
      icon('chevron-down'),
    );
    const line = h(
      'p',
      { className: 'bsp-map-mappers' },
      'mapped by',
      stack,
      ...lead.map((user, i) => h('span', { className: 'bsp-map-mapper' }, userLink(user), i < lead.length - 1 ? ',' : '')),
      '&',
      toggle,
      author,
    );
    return h('div', { className: 'bsp-map-credits' }, line, list);
  }

  function renderMapInfo(map, siteInfo) {
    const meta = map.metadata ?? {};
    const stats = map.stats ?? {};

    // One Ranked and one Qualified pill at most, with the logos of the services it applies to (as on the
    // map cards). Ranked wins when a service reports both.
    const services = [
      ['ScoreSaber', map.ranked, map.qualified],
      ['BeatLeader', map.blRanked, map.blQualified],
    ];
    const servicePill = (kind, text, names) =>
      names.length > 0 && [kind, text, `${text} on ${names.join(' and ')}`, names];
    const status = [
      servicePill('ranked', 'Ranked', services.filter(([, ranked]) => ranked).map(([name]) => name)),
      servicePill('qualified', 'Qualified', services.filter(([, ranked, qualified]) => qualified && !ranked).map(([name]) => name)),
      map.curator && ['curated', 'Curated', `Curated by ${map.curator.name}`],
      map.uploader?.verifiedMapper && ['verified', 'Verified mapper', 'Uploaded by a verified mapper'],
      (map.automapper || (map.declaredAi && map.declaredAi !== 'None')) && ['ai', 'AI', 'Made with AI or an automapper'],
    ]
      .filter(Boolean)
      .map(([kind, text, title, logos = []]) =>
        h(
          'span',
          { className: 'bsp-pill bsp-status', 'data-status': kind, title },
          ...logos.map((name) => h('img', { src: `/static/${name.toLowerCase()}.svg`, alt: name, width: 16, height: 16 })),
          text,
        ),
      );

    const title = h('h1', { className: 'bsp-map-title' }, meta.songName || map.name);
    if (meta.songSubName) title.append(' ', h('span', { className: 'bsp-map-subtitle' }, meta.songSubName));

    // The upload name is often "Artist - Song"; show it only when it says something else
    const expected = [meta.songAuthorName, meta.songName].filter(Boolean).join(' - ');
    const caption = map.name && norm(map.name) !== norm(expected) && norm(map.name) !== norm(`${expected} ${meta.songSubName ?? ''}`);

    const mapperLine = renderMappers([map.uploader, ...(map.collaborators ?? [])].filter(Boolean), meta.levelAuthorName);

    const dates = [];
    if (map.uploaded) dates.push(h('span', {}, 'Uploaded ', time(map.uploaded)));
    if (map.lastPublishedAt && map.uploaded && Date.parse(map.lastPublishedAt) - Date.parse(map.uploaded) > 60_000) {
      dates.push(h('span', {}, 'Updated ', time(map.lastPublishedAt)));
    }
    if (map.curator) {
      dates.push(
        h(
          'span',
          {},
          'Curated by ',
          routeLink(`/profile/${map.curator.id}#curated`, { className: 'bsp-map-user' }, map.curator.name),
          map.curatedAt ? ' ' : '',
          map.curatedAt ? time(map.curatedAt) : '',
        ),
      );
    }

    const up = stats.upvotes ?? 0;
    const down = stats.downvotes ?? 0;
    const [sentiment, sentimentClass] = SENTIMENT[stats.sentiment] ?? SENTIMENT.PENDING;
    const reviews = stats.reviews ?? 0;
    const chips = [
      meta.duration > 0 && chip('Length', icon('clock'), hidden('Length '), formatClock(meta.duration)),
      meta.bpm > 0 && chip('Beats per minute', icon('drum'), number1.format(meta.bpm), ' BPM'),
      chip(
        'Rating',
        h('span', { className: 'bsp-up' }, h('span', { 'aria-hidden': 'true' }, '▲ '), number.format(up), hidden(' upvotes')),
        h('span', { className: 'bsp-down' }, h('span', { 'aria-hidden': 'true' }, '▼ '), number.format(down), hidden(' downvotes')),
        h('strong', {}, `${number1.format((stats.score ?? 0) * 100)}%`),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'bsp-chip bsp-chip-button',
          title: 'Go to reviews',
          onclick: () => {
            const target = document.querySelector(`${SITE.reactRoot} .reviews`) ?? document.querySelector('.bsp-boards');
            target?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
          },
        },
        icon('comment-alt'),
        // One span, so the chip's gap doesn't split "Pending · 1 review"
        h(
          'span',
          {},
          `${number.format(reviews)} ${reviews === 1 ? 'review' : 'reviews'}`,
        ),
      ),
      stats.plays > 0 && chip('Plays', icon('play'), number.format(stats.plays), hidden(' plays')),
      stats.downloads > 0 && chip('Downloads', icon('download'), number.format(stats.downloads), hidden(' downloads')),
      map.id && bsrChip(map.id),
    ].filter(Boolean);

    // Tags: the site's names and colours (from its hidden info list), as pills that search the tag
    let tags = '';
    if (map.tags?.length) {
      const badges = siteBadges(siteInfo, 'Tags');
      const matched = badges.length === map.tags.length;
      tags = h(
        'ul',
        { className: 'bsp-map-tags', 'aria-label': 'Tags' },
        ...map.tags.map((tag, i) => {
          const name = matched ? badges[i].textContent.trim() : tag;
          const link = routeLink(`/?tags=${encodeURIComponent(tag)}`, { className: 'bsp-map-tag', title: `Search maps tagged ${name}` }, name);
          const color = matched && badgeColor(badges[i]);
          if (color) link.style.setProperty('--bsp-c', color);
          return h('li', {}, link);
        }),
      );
    }

    const info = h(
      'header',
      { className: 'bsp-map-node bsp-map-info' },
      title,
      meta.songAuthorName ? h('p', { className: 'bsp-map-artist' }, meta.songAuthorName) : '',
      caption ? h('p', { className: 'bsp-map-name' }, map.name) : '',
      mapperLine,
      dates.length ? h('p', { className: 'bsp-map-dates' }, ...dates.flatMap((d, i) => (i ? [h('span', { 'aria-hidden': 'true' }, ' · '), d] : [d]))) : '',
      h('div', { className: 'bsp-map-chips' }, ...chips),
    );
    // Under the cover: status pills, then the tags
    const badges =
      status.length || tags
        ? h('div', { className: 'bsp-map-node bsp-map-badges' }, status.length ? h('div', { className: 'bsp-map-pills' }, ...status) : '', tags)
        : null;
    return [info, badges];
  }

  /** A value with a bar filled to `fraction` and coloured by it, green to red (the bar is decoration; the value is text). */
  function meter(label, value, fraction) {
    const bar = h('dd', { className: 'bsp-meter-bar', 'aria-hidden': 'true' }, h('span'));
    bar.style.setProperty('--bsp-fill', Math.max(0, Math.min(1, fraction)));
    return h('div', { className: 'bsp-meter' }, h('dt', {}, label), bar, h('dd', { className: 'bsp-meter-value' }, value));
  }

  function renderDiffPanel(diff, map) {
    const key = difficultyKey(diff.difficulty);
    const name = difficultyName(diff.difficulty);
    const parity = diff.paritySummary ?? {};
    const jump = jumpStats(diff.njs, diff.offset, map.metadata?.bpm);

    const stars = [
      diff.stars != null && h('span', { className: 'bsp-star', title: 'ScoreSaber stars' }, 'SS ', icon('star'), ` ${number1.format(diff.stars)}`),
      diff.blStars != null && h('span', { className: 'bsp-star', title: 'BeatLeader stars' }, 'BL ', icon('star'), ` ${number1.format(diff.blStars)}`),
    ].filter(Boolean);

    // One line: swatch, the custom label (or the difficulty), characteristic. The swatch shows the difficulty;
    // under a custom label, the difficulty is still named for assistive tech and in the tooltip.
    const label = diff.label?.trim();
    const hasLabel = label && norm(label) !== norm(name);
    const characteristic = characteristicName(diff.characteristic);

    const head = h(
      'div',
      { className: 'bsp-panel-head' },
      h(
        'h2',
        { className: `bsp-panel-diff bsp-diff-${key}`, title: hasLabel ? `${name} ${characteristic}` : null },
        h('span', { className: 'bsp-swatch', 'aria-hidden': 'true' }),
        hasLabel ? h('span', { className: 'bsp-panel-label' }, label) : name,
        hasLabel ? hidden(` (${name})`) : '',
        h('span', { className: 'bsp-muted' }, ` ${characteristic}`),
      ),
      stars.length ? h('div', { className: 'bsp-panel-stars' }, ...stars) : '',
    );

    const meters = h(
      'dl',
      { className: 'bsp-meters' },
      meter('NJS', number1.format(diff.njs), diff.njs / 24),
      meter('NPS', number.format(Math.round(diff.nps * 100) / 100), diff.nps / 12),
    );

    const counts = h(
      'dl',
      { className: 'bsp-tiles bsp-panel-tiles' },
      tile('Notes', number.format(diff.notes)),
      tile('Bombs', number.format(diff.bombs)),
      tile('Walls', number.format(diff.obstacles)),
      tile('Length', diff.seconds > 0 ? formatClock(diff.seconds) : '–'),
      tile(h('abbr', { title: 'Jump Distance' }, 'JD'), jump ? `${number1.format(jump.jd)} m` : '–'),
      tile(h('abbr', { title: 'Reaction Time' }, 'RT'), jump ? `${number.format(Math.round(jump.rt))} ms` : '–'),
    );

    const issue = (n, singular, plural) => h('span', { className: n > 0 ? 'bsp-down' : '' }, `${number.format(n)} ${n === 1 ? singular : plural}`);
    const parityLine = h(
      'p',
      { className: 'bsp-panel-parity' },
      h('span', { className: 'bsp-muted' }, 'Parity: '),
      issue(parity.errors ?? 0, 'error', 'errors'),
      ' · ',
      issue(parity.warns ?? 0, 'warning', 'warnings'),
      ' · ',
      issue(parity.resets ?? 0, 'reset', 'resets'),
    );

    const extras = [
      ...MOD_FLAGS.filter(([flag]) => diff[flag]).map(([, label]) => h('span', { className: 'bsp-pill' }, label)),
      diff.environment ? h('span', { className: 'bsp-pill', title: 'Environment' }, prettyEnvironment(diff.environment)) : '',
    ].filter(Boolean);

    return [head, meters, counts, parityLine, extras.length ? h('div', { className: 'bsp-panel-extras' }, ...extras) : ''].filter(Boolean);
  }

  /** "BigMirrorEnvironment" → "Big Mirror", for the panel's environment pill. */
  const prettyEnvironment = (env) => String(env).replace(/Environment$/, '').replace(/([a-z])([A-Z])/g, '$1 $2');

  /** A row of the site's (hidden) info list, found by its label text. */
  function siteInfoRow(list, label) {
    return [...(list?.children ?? [])].find((row) => row.firstChild?.nodeType === Node.TEXT_NODE && row.firstChild.textContent.trim() === label);
  }

  /** Copies of the site's badges in a row: its own names and colours, without React's handlers. */
  function siteBadges(list, label) {
    return [...(siteInfoRow(list, label)?.querySelectorAll('.badge') ?? [])].map((badge) => {
      const copy = badge.cloneNode(true);
      copy.classList.remove('ms-2');
      copy.removeAttribute('style');
      return copy;
    });
  }

  function observePage() {
    const pending = new Set();
    let scheduled = false;
    const flush = () => {
      scheduled = false;
      for (const card of pending) if (card.isConnected) processCard(card);
      pending.clear();
      closeStaleFilters();
      if (isHome()) syncFilterChips();
      syncSiteTimes();
      if (isProfile()) syncProfile();
      if (isMap() || mapState) syncMap();
      syncMappers();
    };

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const target = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
        const card = target?.closest(SITE.anyCard);
        if (card) pending.add(card);
        for (const node of record.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.matches(SITE.anyCard)) pending.add(node);
          for (const c of node.querySelectorAll(SITE.anyCard)) pending.add(c);
        }
      }
      // Fallback route detection: every route change re-renders #root.
      if (location.href !== lastHref) sync();
      // Every page has the site's relative times to date, so any change schedules one pass per frame
      if (!scheduled) {
        scheduled = true;
        requestAnimationFrame(flush);
      }
    });

    observer.observe(document.querySelector(SITE.reactRoot) ?? document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      // Cover changes, NSFW reveals and reused <time>s. The script's own writes (style, title, data-*) are not listed, so no loops.
      attributes: true,
      attributeFilter: ['src', 'class', 'datetime'],
    });
    document.querySelectorAll(SITE.anyCard).forEach(processCard);
  }

  /* ------------------------------------------------------------------ *
   * Styles. Deliberately not in a cascade layer: the site's CSS is
   * unlayered, and unlayered rules beat layered ones whatever their
   * specificity, so layered overrides would never apply.
   * ------------------------------------------------------------------ */
  function buildStyles() {
    const chipOf = (c) => `a.list-group-item:has(> img.mode[src$="/${c}.svg"])`;
    // Missing characteristics leave empty rows, which take no space
    const chipRows = SITE.characteristics
      .map((c, i) => `${SITE.mapLayout} > .row.mt-3 > .col-lg-4 > .mapstats > ${chipOf(c)} { grid-row: ${i + 1}; }`)
      .join('\n');
    const chipColors = Object.entries(BADGE_COLORS)
      .map(([name, color]) => `${SITE.siteSearchForm} ${SITE.filterChip}.badge-${name} { --bsp-c: ${color}; }`)
      .join('\n');
    // The sorted column stands out in every row
    const mapperSortedColumn = MAPPER_COLUMNS.map((_, i) => i + 1)
      .filter((n) => n > 3 && n < 15)
      .map((n) => `${SITE.mappers}:has(th:nth-child(${n}):is([aria-sort="ascending"], [aria-sort="descending"])) td:nth-child(${n})`)
      .join(',\n')
      .concat(' {\n  --bsp-cell-tint: rgb(47 214 160 / .07);\n  font-weight: 700;\n}');
    return `
:root {
  --bsp-control-hover: rgb(255 255 255 / .1);
  --bsp-accent: #007a5a;
  --bsp-accent-edge: #2fd6a0;
  --bsp-accent-hover: #00684d;
  --bsp-accent-active: #005c44;
  --bsp-accent-ring: rgb(47 214 160 / .35);
  --bsp-accent-soft: rgb(0 122 90 / .5);
  --bsp-text: #fff;
  --bsp-gap: .5rem;
  --bsp-content-gap: .875rem;
  --bsp-text-shadow: 0 1px 2px rgb(0 0 0 / .9), 0 0 6px rgb(0 0 0 / .6);

  --bsp-field-radius: 10px;
  --bsp-edge-bg: #1c1c1c; /* the window's edges, beside the content */

  /* Header */
  --bsp-header-bg: rgb(22 22 22 / .78);
  --bsp-header-bg-solid: #161616;
  --bsp-header-border: rgb(255 255 255 / .08);
  --bsp-header-blur: blur(12px) saturate(1.2);
  --bsp-header-pad: .25rem;
  --bsp-input-bg: rgb(255 255 255 / .07);
  --bsp-input-border: rgb(255 255 255 / .14);
  --bsp-search-size: clamp(14rem, 24vw, 22rem);
  --bsp-search-button-size: 2.5rem;
  --bsp-track-bg: rgb(255 255 255 / .06);
  --bsp-group-gap: 1.25rem;
  --bsp-label-color: rgb(255 255 255 / .65);

  /* Default Filters panel */
  --bsp-filter-pad: 1.25rem;
  --bsp-filter-gap: 1rem;
  --bsp-filter-column-gap: 1.25rem;
  --bsp-filter-control-size: 2.375rem;
  --bsp-filter-window-size: 78rem;
  --bsp-filter-window-inset: 1rem; /* smallest gap to the screen edges */
  /* Light versions of Bootstrap's dark-on-light switch knob and select chevron */
  --bsp-switch-knob: url("data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg' viewBox='-4 -4 8 8'%3e%3ccircle r='3' fill='rgba(255,255,255,.7)'/%3e%3c/svg%3e");
  --bsp-select-chevron: url("data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3e%3cpath fill='none' stroke='rgba(255,255,255,.7)' stroke-linecap='round' stroke-linejoin='round' stroke-width='2' d='m2 5 6 6 6-6'/%3e%3c/svg%3e");

  /* Map cards: rows are 155px (infinite scroll) minus the card's 5px margins */
  --bsp-row-block-size: 155px;
  --bsp-card-block-size: 145px;
  --bsp-card-radius: 10px;
  --bsp-panel-pad: .75rem;
  --bsp-panel-bg: #3a3a3a;
  --bsp-scrim-start: rgb(20 20 20 / .78);
  --bsp-scrim-end: rgb(20 20 20 / .55);
  --bsp-strip-bg: #333; /* darker than the site's #444 link hover background */
  --bsp-strip-collapsed: .75rem;
  --bsp-strip-expanded: 2.75rem;
  --bsp-strip-button-size: 2rem;
  --bsp-overlay-pad: 6px;
  --bsp-overlay-radius: 6px;
  --bsp-overlay-bg: rgb(0 0 0 / .6);
  --bsp-rating-bar-size: 4px;
  --bsp-rating-gap: 3px;
  --bsp-pill-text-dark: #111;
  --bsp-card-pill-size: 1.5rem;
  --bsp-card-pill-bg: rgb(12 12 12 / .72); /* dark enough to read on bright covers */

  /* Profile page */
  --bsp-sidebar-size: 21rem;
  --bsp-sidebar-gap: 1.5rem;
  --bsp-sidebar-scroll-lane: 1.125rem; /* how far the profile sidebar reaches into that gap, for its scrollbar */
  --bsp-scrollbar-thumb: rgb(255 255 255 / .4);
  --bsp-profile-card-bg: #2a2a2a;
  --bsp-avatar-size: 9rem;
  --bsp-avatar-ring: 4px;
  --bsp-banner-size: 6.5rem;
  --bsp-banner-blur: 18px;
  --bsp-tile-bg: rgb(255 255 255 / .05);
  --bsp-muted: rgb(255 255 255 / .65);
  --bsp-bio-lines: 6;
  --bsp-up-color: #2fd6a0;
  --bsp-down-color: #ff6b5b;
  /* Map page */
  --bsp-map-cover-size: 200px; /* the site's large play overlay is drawn for 200px */
  --bsp-map-panel-size: 21rem;
  --bsp-hero-pad: 1.5rem;
  --bsp-hero-gap: 1.5rem;
  --bsp-hero-radius: 14px;
  --bsp-desc-lines: 4;
  --bsp-backdrop-fade: 12rem; /* how far below the collapsed hero the cover fades to grey */
  --bsp-link-button-size: 2.5rem; /* four to a row under the 200px cover */
  --bsp-hero-scrim: linear-gradient(to right, rgb(16 16 16 / .8), rgb(16 16 16 / .45));
  --bsp-glass-bg: rgb(16 16 16 / .6);
  --bsp-chip-bg: rgb(0 0 0 / .4);
  --bsp-star-color: #f5c84c;
  --bsp-status-ranked: #f39c12;
  --bsp-status-qualified: #3498db;
  --bsp-status-curated: #00bc8c;
  --bsp-status-verified: #a07ddb;
  --bsp-status-ai: #9a9a9a;
  /* The site's difficulty colours */
  --bsp-diff-easy: #008055;
  --bsp-diff-normal: #1268a1;
  --bsp-diff-hard: #bd5500;
  --bsp-diff-expert: #b52a1c;
  --bsp-diff-expertPlus: #7646af;
}

/* ---- Header: the site's fixed navbar, dark and frosted ---- */
html body {
  padding-top: calc(var(--bsp-nav-block-size, 56px) + var(--bsp-content-gap));
}
/* The empty sides fade to a darker grey. The content keeps the page's own colour, which sticky headings are painted in */
@media (min-width: 1200px) {
  html body {
    --bsp-content-size: 1140px; /* the site's .container */
    --bsp-side: calc((100% - var(--bsp-content-size)) / 2);
    background-image: linear-gradient(
      to right,
      var(--bsp-edge-bg),
      var(--bs-body-bg, #222) var(--bsp-side) calc(100% - var(--bsp-side)),
      var(--bsp-edge-bg)
    );
  }
}
@media (min-width: 1400px) {
  html body {
    --bsp-content-size: 1320px;
  }
}
/* The bar spans the full nav width; the nav's .container keeps its own padding */
nav.navbar:has(> .bsp-bar) {
  flex-wrap: wrap;
  padding-block: var(--bsp-header-pad) 0;
  padding-inline: 0;
  border-block-end: 1px solid var(--bsp-header-border);
  /* !important: Bootstrap's .bg-primary utility is !important */
  background-color: var(--bsp-header-bg) !important;
  -webkit-backdrop-filter: var(--bsp-header-blur);
  backdrop-filter: var(--bsp-header-blur);
}
@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  nav.navbar:has(> .bsp-bar) {
    background-color: var(--bsp-header-bg-solid) !important;
  }
}
${SITE.findMaps} {
  display: none;
}
/* Home page only: /playlists uses the same form and shows it in the page */
:root[data-bsp-home] ${SITE.siteSearchForm}:not(:popover-open) {
  display: none;
}

/* ---- Filter row ---- */
.bsp-bar {
  flex: 1 0 100%;
  margin-block-start: var(--bsp-header-pad);
  padding-block: .3125rem;
  border-block-start: 1px solid var(--bsp-header-border);
  color: var(--bsp-text);
  font-size: .8125rem;

  > .container {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--bsp-gap) var(--bsp-group-gap);
  }
}

/* ---- Search: in the navbar row (≥992px) or the filter row ---- */
#navbar > .bsp-search {
  flex: 0 1 var(--bsp-search-size);
  margin-inline: 1rem;
}
.bsp-bar .bsp-search {
  flex: 1 1 100%;
}

.bsp-search-form {
  position: relative;
  display: flex;
  border: 1px solid var(--bsp-input-border);
  border-radius: 999px;
  background: var(--bsp-input-bg);
  color: var(--bsp-text);

  &:focus-within {
    border-color: var(--bsp-accent-edge);
  }

  /* The form draws the focus ring for the input */
  &:has(> input:focus-visible) {
    outline: 2px solid var(--bsp-text);
    outline-offset: 2px;
  }
}

.bsp-search-input {
  flex: 1;
  min-inline-size: 0;
  padding: .3125rem .875rem;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: .875rem;

  &::placeholder {
    color: var(--bsp-label-color);
    opacity: 1;
  }

  &:focus-visible {
    outline: none;
  }
}

/* "/" hint, only while the box is empty and unfocused */
.bsp-kbd {
  display: none;
  position: absolute;
  inset-block: 0;
  inset-inline-end: calc(var(--bsp-search-button-size) + .25rem);
  align-self: center;
  block-size: 1.25rem;
  padding: 0 .4rem;
  border: 1px solid var(--bsp-input-border);
  border-radius: .3rem;
  margin-block: auto;
  background: transparent;
  color: var(--bsp-label-color);
  font: inherit;
  font-size: .75rem;
  line-height: calc(1.25rem - 2px);
  pointer-events: none;
}
.bsp-search-form:has(> input:placeholder-shown):not(:focus-within) > .bsp-kbd {
  display: block;
}

.bsp-search-button {
  min-inline-size: var(--bsp-search-button-size);
  border: 0;
  border-inline-start: 1px solid var(--bsp-input-border);
  border-start-end-radius: 999px;
  border-end-end-radius: 999px;
  background: transparent;
  color: inherit;
  cursor: pointer;

  &:focus-visible {
    outline: 2px solid var(--bsp-text);
    outline-offset: -3px;
  }
}

/* ---- Filters: one segmented control per group ---- */
.bsp-toolbar {
  display: flex;
  flex: 1 1 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--bsp-gap) var(--bsp-group-gap);

  &[hidden] {
    display: none;
  }
}
/* Off the home page the row is empty unless it holds the search (<992px) */
.bsp-bar:not(:has(.bsp-search, .bsp-toolbar:not([hidden]))) {
  display: none;
}
nav.navbar:has(> .bsp-bar:not(:has(.bsp-search, .bsp-toolbar:not([hidden])))) {
  padding-block-end: var(--bsp-header-pad);
}

.bsp-group {
  display: flex;
  align-items: center;
  gap: .5rem;
}

.bsp-group-label {
  color: var(--bsp-label-color);
}

.bsp-segment {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: var(--bsp-track-bg);
}

/* Kept for assistive tech; the group gap does the visual separating */
.bsp-separator {
  align-self: stretch;
  opacity: 0;
  margin-inline: calc(var(--bsp-group-gap) / -2);
}

.bsp-button {
  min-block-size: 24px;
  min-inline-size: 24px;
  padding: .125rem .75rem;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: 1.4;
  cursor: pointer;

  &[aria-pressed="true"] {
    background: var(--bsp-accent);
    border-color: var(--bsp-accent-edge);
  }
}

.bsp-more {
  margin-inline-start: auto;
  background: var(--bsp-track-bg);
}

.bsp-button:focus-visible {
  outline: 2px solid var(--bsp-text);
  outline-offset: 2px;
}

@media (hover: hover) {
  .bsp-button:not([aria-pressed="true"]):hover,
  .bsp-search-button:hover {
    background: var(--bsp-control-hover);
  }
}

@media (pointer: coarse) {
  .bsp-button, .bsp-search-button {
    min-block-size: 44px;
  }
}

@media (prefers-reduced-motion: no-preference) {
  .bsp-button, .bsp-search-button {
    transition: background-color .15s;
  }
}

@media (forced-colors: active) {
  .bsp-button, .bsp-search-button, .bsp-search-form {
    border-color: ButtonText;
  }
  .bsp-button[aria-pressed="true"] {
    forced-color-adjust: none;
    background: Highlight;
    color: HighlightText;
  }
}

.bsp-visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* ---- Site accent: the site's UI blues (Bootstrap primary #375a7f, info #3498db) become the green ----
 * Bootstrap 5.1 writes the colour into each rule rather than a variable, so
 * each rule is overridden; ":root" outranks the site's selectors. Blues that
 * carry meaning stay: the Normal difficulty, the Qualified status, score grades. */
html:root {
  /* Used by the .text-*, .bg-* utilities; comma-separated, as Bootstrap 5.1 expects */
  --bs-primary-rgb: 0, 122, 90;
  --bs-info-rgb: 47, 214, 160;
  accent-color: var(--bsp-accent);
}
/* Leaderboard grades: 90%+ is info, 80%+ is green, so 90%+ keeps its blue */
.scores {
  --bs-info-rgb: 52, 152, 219;
}

/* Sign-in, register and password forms stack their fields edge to edge, which looks pinched with round corners.
 * Same gap as the site puts above their submit button */
:root .form-control + .form-control[type="password"] {
  margin-block-start: 10px;
}

/* ---- Buttons: the site's own rules still square off the inner ends of joined groups ---- */
:root .btn {
  border-radius: var(--bsp-field-radius);
  font-weight: 600;
}
/* A divider where two green buttons meet */
:root .btn-group > :is(.btn-primary, .btn-info, .btn-success) + :is(.btn-primary, .btn-info, .btn-success) {
  border-inline-start-color: rgb(255 255 255 / .3);
}
:root .btn:focus-visible {
  outline: 2px solid var(--bsp-text);
  outline-offset: 2px;
}

:root :is(.btn-primary, .btn-info, .btn-success) {
  color: var(--bsp-text);
  background-color: var(--bsp-accent);
  border-color: var(--bsp-accent);
}
:root :is(.btn-primary, .btn-info, .btn-success):is(:hover, :focus),
:root .btn-check:focus + :is(.btn-primary, .btn-info, .btn-success) {
  color: var(--bsp-text);
  background-color: var(--bsp-accent-hover);
  border-color: var(--bsp-accent-hover);
}
:root :is(.btn-primary, .btn-info, .btn-success):is(:active, .active),
:root .show > :is(.btn-primary, .btn-info, .btn-success).dropdown-toggle,
:root .btn-check:is(:checked, :active) + :is(.btn-primary, .btn-info, .btn-success) {
  color: var(--bsp-text);
  background-color: var(--bsp-accent-active);
  border-color: var(--bsp-accent-active);
}
:root :is(.btn-primary, .btn-info, .btn-success):is(:disabled, .disabled) {
  color: var(--bsp-text);
  background-color: var(--bsp-accent);
  border-color: var(--bsp-accent);
}

:root :is(.btn-outline-primary, .btn-outline-info) {
  color: var(--bsp-accent-edge);
  border-color: var(--bsp-accent-edge);
}
:root :is(.btn-outline-primary, .btn-outline-info):is(:hover, :active, .active, .dropdown-toggle.show),
:root .btn-check:is(:checked, :active) + :is(.btn-outline-primary, .btn-outline-info) {
  color: var(--bsp-text);
  background-color: var(--bsp-accent);
  border-color: var(--bsp-accent-edge);
}

/* ---- Text boxes and dropdowns ---- */
:root :is(.form-control, .form-select),
:root :is(.form-control, .form-select):focus {
  border-radius: var(--bsp-field-radius);
  background-color: var(--bsp-input-bg);
  color: var(--bsp-text);
  color-scheme: dark; /* scrollbars, resize grips, date pickers and autofill render dark too */
}
/* Errors and successes keep the site's border and icon */
:root :is(.form-control, .form-select):not(.is-invalid, .is-valid) {
  border-color: var(--bsp-input-border);
}
:root .form-control::placeholder {
  color: var(--bsp-label-color);
}
:root :is(.form-control, .form-select):disabled {
  opacity: .6;
}
:root .form-control[readonly] {
  color: var(--bsp-muted);
}
:root .form-control:autofill {
  box-shadow: inset 0 0 0 2px var(--bsp-accent-edge);
}
:root .form-control:autofill:focus {
  box-shadow: inset 0 0 0 2px var(--bsp-accent-edge), 0 0 0 .25rem var(--bsp-accent-ring);
}
:root .form-select:not(.is-invalid, .is-valid, [multiple], [size]) {
  background-image: var(--bsp-select-chevron);
}
:root .form-select option {
  background-color: var(--bsp-profile-card-bg);
  color: var(--bsp-text);
}
/* Firefox: Bootstrap redraws a focused dropdown's text in dark grey, as a shadow */
:root .form-select:-moz-focusring {
  text-shadow: 0 0 0 var(--bsp-text);
}
:root .form-control::file-selector-button,
:root .form-control:hover:not(:disabled):not([readonly])::file-selector-button {
  background-color: var(--bsp-control-hover);
  color: var(--bsp-text);
}
:root .input-group-text {
  border-color: var(--bsp-input-border);
  border-radius: var(--bsp-field-radius);
  background-color: var(--bsp-control-hover);
  color: var(--bsp-muted);
}
/* Date range fields (react-dates) */
:root :is(.DateRangePickerInput, .DateInput, .DateInput_input) {
  background: transparent;
  color: var(--bsp-text);
}
:root .DateRangePickerInput {
  border-color: var(--bsp-input-border);
  border-radius: var(--bsp-field-radius);
  background: var(--bsp-input-bg);
}

/* Character counter, in the box's bottom corner left of the resize grip. Its background covers text scrolling under it. */
:root textarea:has(+ #count_message) {
  padding-block-end: 1.75rem;
}
:root #count_message {
  margin: -1.5rem 1.25rem 0 0;
  padding: 0 .375rem;
  background: var(--bsp-panel-bg);
  color: var(--bsp-muted);
  font-size: .75rem;
  font-weight: 600;
  line-height: 1rem;
  font-variant-numeric: tabular-nums;
  pointer-events: none;

  &.badge-danger {
    color: var(--bsp-down-color);
  }
}

/* Focus rings */
:root :is(.btn, .form-control, .form-select, .form-check-input, .accordion-button, .page-link, .btn-close):focus,
:root .btn-check:focus + .btn {
  box-shadow: 0 0 0 .25rem var(--bsp-accent-ring);
}
:root :is(.form-control, .form-select, .form-check-input, .accordion-button):not(.is-invalid, .is-valid):focus {
  border-color: var(--bsp-accent-edge);
}
:root :is(.form-control, .form-select).is-invalid:focus {
  box-shadow: 0 0 0 .25rem rgb(255 76 56 / .25); /* the site's */
}

:root .form-check-input:is(:checked, [type="checkbox"]:indeterminate) {
  background-color: var(--bsp-accent);
  border-color: var(--bsp-accent);
}
/* Vendor pseudo-elements get a rule each: one unknown selector drops the whole rule */
:root .form-range::-moz-range-thumb {
  background-color: var(--bsp-accent-edge);
}
:root .form-range::-webkit-slider-thumb {
  background-color: var(--bsp-accent-edge);
}

:root :is(.dropdown-item:is(:hover, :focus, .active, :active), .thin-dd > div a:hover),
:root .dropdown-menu-dark .dropdown-item:is(.active, :active),
:root .nav-pills :is(.nav-link.active, .show > .nav-link),
:root .list-group-item.active {
  background-color: var(--bsp-accent);
  border-color: var(--bsp-accent);
}
:root :is(li, a).list-group-item:hover {
  background: var(--bsp-accent-soft);
}
:root .progress-bar {
  background-color: var(--bsp-accent);
}
:root :is(.link-primary, .link-info) {
  color: var(--bsp-accent-edge);
}
:root :is(.border-primary, .border-info) {
  border-color: var(--bsp-accent-edge) !important; /* the utilities are !important */
}
:root :is(.alert-primary, .alert-info) {
  background-color: var(--bsp-accent);
}

/* The site's own pieces: filter dropdowns, tag checkboxes, range slider, play progress */
:root .filter-dropdown {
  border-bottom-color: var(--bsp-accent-edge);
}
:root .filter-container .dropdown-menu .d-flex :is(.tags, .environments, .characteristics) input,
:root :is(.card .tags, .card .environments, .card .characteristics, .ul-tags, .card .collaborators) input {
  accent-color: var(--bsp-accent);
}
:root .slider .thumb {
  background: var(--bsp-accent-edge);
}
:root .slider .track-1 {
  background: var(--bsp-accent);
}
:root .audio-progress .pie .half-circle {
  border-color: var(--bsp-accent-edge);
}

/* ---- Default Filters: the site's search form as one panel ----
 * React owns the markup, so nothing is moved: the rows and columns become
 * display: contents and their pieces land on the form's grid, in source order.
 *   "search  search  search  apply"
 *   "filters filters filters filters"   (General | Tags + Characteristics | Environments)
 *   "nps     dates   sort    sort"
 */
${SITE.siteSearchForm} {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr)) auto;
  grid-template-areas:
    "search  search  search  apply"
    "filters filters filters filters"
    "nps     dates   sort    sort";
  gap: var(--bsp-filter-gap) var(--bsp-filter-column-gap);
  margin-block-end: var(--bsp-content-gap);
  padding: var(--bsp-filter-pad);
  border: 1px solid var(--bsp-header-border);
  border-radius: var(--bsp-hero-radius);
  background: var(--bsp-profile-card-bg);
  color: var(--bsp-text);
  color-scheme: dark; /* native pickers and checkboxes render dark too */
  font-size: .875rem;

  > .row {
    display: contents;
  }
  /* Undo Bootstrap's column widths, gutters and !important margin utilities */
  > .row > * {
    inline-size: auto;
    max-inline-size: none;
    margin: 0 !important;
    padding: 0;
  }
  > .row:first-child > :first-child { grid-area: search; }
  > .row:first-child > :last-child { grid-area: apply; }
  > .row:nth-child(2) > .filter-container { grid-area: filters; }
  > .row:nth-child(2) > :nth-child(2) { grid-area: nps; }
  > .row:nth-child(2) > :nth-child(3) { grid-area: dates; }
  > .row:nth-child(2) > :nth-child(4) { grid-area: sort; }

  /* ---- Search row ---- */
  .form-control,
  .form-select {
    block-size: var(--bsp-filter-control-size);
    border-radius: 999px;
    font-size: .875rem;
  }
  .form-control {
    padding-inline: 1rem;
  }
  .btn-group {
    display: flex;

    > .btn {
      flex: 1;
      block-size: var(--bsp-filter-control-size);
      padding-inline: 1.75rem;
      border-radius: 999px;
      font-size: .875rem;
      font-weight: 600;
    }
  }

  /* ---- The filters: always open, no inner toggle ---- */
  .filter-container {
    padding-block: var(--bsp-filter-gap);
    border-block: 1px solid var(--bsp-header-border);
    text-align: start;
  }
  .filter-dropdown {
    display: none;
  }
  .filter-container > .dropdown-menu {
    display: block;
    position: static;
    inset: auto !important; /* the site's "left: 50%" is !important */
    z-index: auto;
    min-inline-size: 0;
    margin: 0;
    padding: 0 !important;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    color: inherit;
    font-size: inherit;
    transform: none;
    white-space: normal;
  }
  .filter-container > .dropdown-menu > .d-flex {
    display: grid !important; /* .d-flex is !important */
    grid-template-columns: minmax(13rem, max-content) minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--bsp-filter-gap) calc(var(--bsp-filter-column-gap) * 1.5);
    align-items: start;
  }
  .dropdown-menu .d-flex :is(.tags, .environments, .characteristics) {
    display: flex;
    flex-wrap: wrap;
    gap: .375rem;
    align-content: start;
    inline-size: auto;
  }
  .dropdown-menu .d-flex .characteristics {
    margin-block-start: .75rem;
  }

  /* Section headings: GENERAL, TAGS, ENVIRONMENTS, REQUIREMENTS */
  .dropdown-menu h4 {
    margin-block: 0 .625rem;
    color: var(--bsp-label-color);
    font-size: .75rem;
    font-weight: 600;
    letter-spacing: .08em;
  }
  .dropdown-menu h4.mt-4 {
    margin-block-start: 1.25rem !important; /* .mt-4 is !important */
  }
  .dropdown-menu :is(.tags, .environments, .characteristics) h4 {
    margin-block-end: .125rem;
  }

  /* Category rows, each with a "select all" checkbox */
  .dropdown-menu h5 {
    gap: .5rem;
    margin-block: .5rem .125rem;
    color: var(--bsp-label-color);
    font-size: .6875rem;
    font-weight: 600;
    letter-spacing: .06em;

    > input {
      inline-size: 1rem;
      block-size: 1rem;
      margin: 0;
      cursor: pointer;
    }
    > label {
      cursor: pointer;
    }
  }

  /* Radio groups (All | Human | AI): one segmented control each */
  .multiple-choice {
    position: relative;
    display: flex;
    gap: 2px;
    inline-size: fit-content;
    max-inline-size: 100%;
    margin-block: 0 .5rem;
    padding: 2px;
    border-radius: 999px;
    background: var(--bsp-track-bg);

    /* Visually hidden rather than display: none, so arrow keys still reach them */
    > input[type="radio"] {
      display: block;
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      margin: 0;
      padding: 0;
      border: 0;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
      appearance: none;
    }
    > label {
      display: block;
      margin: 0;
      padding: .25rem .75rem;
      border: 1px solid transparent;
      border-radius: 999px;
      color: var(--bsp-text);
      font-size: .8125rem;
      line-height: 1.4;
      cursor: pointer;
    }
    > input:checked + label {
      border-color: var(--bsp-accent-edge);
      background: var(--bsp-accent);
      color: var(--bsp-text);
    }
    > input:focus-visible + label {
      outline: 2px solid var(--bsp-text);
      outline-offset: 2px;
    }
  }

  /* Switches */
  .form-check.form-switch {
    display: flex;
    align-items: center;
    gap: .625rem;
    min-block-size: 1.875rem;
    margin: 0;
    padding: 0;

    > .form-check-input {
      flex: none;
      float: none;
      inline-size: 2.25rem;
      block-size: 1.25rem;
      margin: 0;
      border-color: var(--bsp-input-border);
      cursor: pointer;
    }
    > .form-check-input:not(:checked) {
      background-color: var(--bsp-input-bg);
      background-image: var(--bsp-switch-knob);
    }
    > .form-check-label {
      display: block;
      font-size: .875rem;
      cursor: pointer;
    }
  }

  /* Tag, characteristic and environment chips */
  ${SITE.filterChip} {
    --bsp-c: #444;
    margin: 0 !important; /* .me-2 / .mb-2 are !important */
    padding: .3rem .7rem;
    border: 1px solid var(--bsp-c);
    border-radius: 999px;
    font-size: .75rem;
    font-weight: 600;
    line-height: 1.2;
    opacity: 1 !important; /* beats the inline opacity that marks unselected chips */
    cursor: pointer;

    &:focus-visible {
      outline: 2px solid var(--bsp-text);
      outline-offset: 2px;
    }
  }
  ${SITE.filterChip}:not([style*="0.4"]) {
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--bsp-c) 35%, transparent);
  }
  ${SITE.filterChip}[style*="0.4"] {
    border-color: color-mix(in srgb, var(--bsp-c) 50%, transparent);
    background-color: color-mix(in srgb, var(--bsp-c) 14%, transparent);
    color: color-mix(in srgb, var(--bsp-c) 40%, #fff);
  }
  /* Excluded tags (Alt-click) turn red: mark them so it doesn't read as selected */
  .tags .badge-danger:not([style*="0.4"]) {
    text-decoration: line-through;

    &::before {
      content: "−\\2009";
      text-decoration: none;
    }
  }

  /* ---- NPS (react-slider) ---- */
  .slider {
    block-size: 1.5rem;

    .track {
      block-size: 4px;
      margin-block-start: -2px;
      border-radius: 999px;
      background: rgb(255 255 255 / .14);
    }
    .thumb {
      inline-size: 1rem;
      block-size: 1rem;
      margin-block-start: .25rem;
      box-shadow: 0 0 0 3px rgb(0 0 0 / .35);

      &:focus-visible {
        outline: none;
        box-shadow: 0 0 0 .25rem var(--bsp-accent-ring), 0 0 0 1px var(--bsp-text);
      }
    }
  }
  .slider + .row {
    display: flex;
    justify-content: space-between;
    margin: .25rem 0 0;

    > .col {
      flex: none;
      inline-size: auto;
      padding: 0;
      color: var(--bsp-label-color);
    }
    > .col.text-end {
      color: var(--bsp-text);
      font-variant-numeric: tabular-nums;
    }
  }

  /* ---- Dates (react-dates) ---- */
  .DateRangePicker {
    display: block;
    left: auto;
    transform: none;

    > div {
      display: block;
    }
  }
  .DateRangePickerInput {
    display: flex;
    align-items: center;
    block-size: var(--bsp-filter-control-size);
    padding-inline: .5rem;
    border: 1px solid var(--bsp-input-border);
    border-radius: 999px;
    background: var(--bsp-input-bg);
  }
  .DateInput {
    flex: 1;
    inline-size: auto;
    min-inline-size: 0;
    background: transparent;
  }
  .DateInput_input {
    padding: .3125rem .5rem !important; /* the site's sizes are !important */
    border-block-end: 2px solid transparent;
    background: transparent;
    color: var(--bsp-text);
    font-size: .875rem !important;
    font-weight: 400;
    text-align: center;

    &::placeholder {
      color: var(--bsp-label-color);
      opacity: 1;
    }
  }
  .DateInput_input__focused {
    border-block-end-color: var(--bsp-accent-edge);
  }
  .DateRangePickerInput_arrow {
    color: var(--bsp-label-color);
  }
  .DateRangePickerInput_arrow_svg {
    fill: currentColor;
  }
  .DateRangePicker_picker {
    margin-block-start: .375rem;
    overflow: hidden;
    border: 1px solid var(--bsp-input-border);
    border-radius: 10px;
  }
  .CalendarDay__selected,
  .CalendarDay__selected:is(:hover, :active) {
    border-color: var(--bsp-accent-edge);
    background: var(--bsp-accent);
    color: var(--bsp-text);
  }
  :is(.CalendarDay__selected_span, .CalendarDay__hovered_span),
  :is(.CalendarDay__selected_span, .CalendarDay__hovered_span):is(:hover, :active) {
    border-color: var(--bsp-accent);
    background: var(--bsp-accent-soft);
    color: var(--bsp-text);
  }
  .DayPicker .presets button {
    border: 1px solid var(--bsp-accent-edge);
    border-radius: 999px;
    color: var(--bsp-accent-edge);
    font-weight: 600;

    &:hover {
      background: var(--bsp-accent);
      color: var(--bsp-text);
    }
  }

  /* ---- Sort ---- */
  > .row > :nth-child(4) > .d-flex {
    gap: .5rem;
  }
  .form-select {
    padding-inline: 1rem 2.25rem;
  }
  .form-select + .btn {
    flex: none;
    inline-size: var(--bsp-filter-control-size);
    block-size: var(--bsp-filter-control-size);
    margin: 0 !important; /* .ms-1 is !important */
    padding: 0;
    border-radius: 999px;
  }
}
${chipColors}

/* ---- Filter window: the same panel, floating over a blurred page (home page) ---- */
:root[data-bsp-filters-open] {
  overflow: hidden; /* also stops the scrollbar and the keyboard, which overscroll-behavior doesn't */
}
:root[data-bsp-filters-open="scrollbar"] {
  scrollbar-gutter: stable; /* keeps the page from shifting sideways */
}
${SITE.siteSearchForm}:popover-open {
  grid-template-areas:
    "head    head    head    head"
    "search  search  search  search"
    "filters filters filters filters"
    "nps     dates   sort    sort"
    "apply   apply   apply   apply";
  position: fixed;
  inset: 0;
  inline-size: min(100% - 2 * var(--bsp-filter-window-inset), var(--bsp-filter-window-size));
  block-size: fit-content;
  max-block-size: calc(100dvh - 2 * var(--bsp-filter-window-inset));
  margin: auto;
  padding-block: 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: rgb(255 255 255 / .3) transparent;
  box-shadow: 0 1.5rem 4rem rgb(0 0 0 / .6);
  transition: opacity .18s ease-out, scale .18s ease-out;

  @starting-style {
    opacity: 0;
    scale: .97;
  }
  &:focus-visible {
    outline: none; /* focus starts on the window itself, not on a control */
  }

  &::backdrop {
    background: rgb(0 0 0 / .5);
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
    transition: opacity .18s ease-out;

    @starting-style {
      opacity: 0;
    }
  }

  /* Title and Search stay in view when a short screen makes the window scroll */
  > .bsp-filters-head,
  > .row:first-child > :last-child {
    position: sticky;
    z-index: 2;
    margin-inline: calc(-1 * var(--bsp-filter-pad)) !important; /* edge to edge; the margin reset is !important */
    padding: .75rem var(--bsp-filter-pad);
    background: var(--bsp-profile-card-bg);
  }
  > .bsp-filters-head {
    inset-block-start: 0;
    margin-block-end: calc(-1 * var(--bsp-filter-gap)) !important;
  }
  > .row:first-child > :last-child {
    inset-block-end: 0;
    justify-content: flex-end;
    border-block-start: 1px solid var(--bsp-header-border);

    > .btn {
      flex: 0 1 12rem;
    }
  }
  /* The date fields are at the bottom now: open the calendar upwards */
  ${SITE.calendar} {
    inset-block: auto 100% !important; /* react-dates sets an inline top */
    margin-block: 0 .375rem;
  }
}
.bsp-filters-head {
  display: flex;
  grid-area: head;
  align-items: center;
  justify-content: space-between;

  > h2 {
    margin: 0;
    font-size: 1.125rem;
    font-weight: 600;
  }
}
${SITE.siteSearchForm}:not(:popover-open) > .bsp-filters-head {
  display: none;
}
.bsp-filters-close {
  inline-size: 2rem;
  block-size: 2rem;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--bsp-track-bg);
  color: var(--bsp-text);

  &:hover {
    background: var(--bsp-control-hover);
  }
  &:focus-visible {
    outline: 2px solid var(--bsp-text);
    outline-offset: 2px;
  }
}
@media (prefers-reduced-motion: reduce) {
  ${SITE.siteSearchForm}:popover-open {
    transition: opacity .1s;

    @starting-style {
      scale: 1;
    }
  }
}

/* Customizable select where supported (not Firefox yet); the native dropdown otherwise */
@supports (appearance: base-select) {
  ${SITE.siteSearchForm} .form-select,
  ${SITE.siteSearchForm} .form-select::picker(select) {
    appearance: base-select;
  }
  ${SITE.siteSearchForm} .form-select {
    display: flex;
    align-items: center;
    background-image: none;

    &::picker-icon {
      color: var(--bsp-label-color);
    }
    &::picker(select) {
      margin-block-start: .375rem;
      padding: .25rem;
      border: 1px solid var(--bsp-input-border);
      border-radius: 10px;
      background: var(--bsp-profile-card-bg);
      color: var(--bsp-text);
    }
    option {
      padding: .375rem .625rem;
      border-radius: 6px;
    }
    option:is(:hover, :focus-visible) {
      background: var(--bsp-control-hover);
    }
    option:checked {
      background: var(--bsp-accent);
    }
  }
}

@media (hover: hover) {
  ${SITE.siteSearchForm} ${SITE.filterChip}:hover {
    filter: brightness(1.15);
  }
  ${SITE.siteSearchForm} .multiple-choice > input:not(:checked) + label:hover {
    background: var(--bsp-control-hover);
  }
}

@media (forced-colors: active) {
  ${SITE.siteSearchForm} ${SITE.filterChip}:not([style*="0.4"]),
  ${SITE.siteSearchForm} .multiple-choice > input:checked + label {
    forced-color-adjust: none;
    background: Highlight;
    color: HighlightText;
  }
  ${SITE.siteSearchForm} .multiple-choice > label {
    border-color: ButtonText;
  }
}

@media (max-width: 1199.98px) {
  ${SITE.siteSearchForm} .filter-container > .dropdown-menu > .d-flex {
    grid-template-columns: minmax(13rem, max-content) minmax(0, 1fr);

    > .environments {
      grid-column: 1 / -1;
    }
  }
}

@media (max-width: 767.98px) {
  ${SITE.siteSearchForm} {
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas: "search" "apply" "filters" "nps" "dates" "sort";
  }
  ${SITE.siteSearchForm}:popover-open {
    grid-template-areas: "head" "search" "filters" "nps" "dates" "sort" "apply";

    > .row:first-child > :last-child > .btn {
      flex: 1;
    }
  }
  ${SITE.siteSearchForm} .filter-container > .dropdown-menu > .d-flex {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* ---- Cards ----
 * Map cards, and the base for playlist cards, whose own pieces come after.
 * React owns the markup, so nothing is moved: .content and .info become
 * display: contents and every piece is placed on one grid.
 *   columns: thumbnail | service pills | Curated or Verified | (space) | links strip
 *   rows:    title | mapper | status pills | difficulties
 */
${SITE.anyCard} {
  /* Infinite scroll assumes fixed rows; beat React's inline auto height */
  block-size: var(--bsp-row-block-size) !important;

  .card.colored {
    display: grid;
    grid-template-columns: var(--bsp-card-block-size) auto auto minmax(0, 1fr) auto;
    grid-template-rows: auto auto 1fr auto;
    overflow: hidden;
    border-radius: var(--bsp-card-radius);
    background: var(--bsp-strip-bg);

    /* Inner panel: the cover again, enlarged and dimmed. It always reaches under the strip and is
       clipped to make room for it, so the image stays still while the strip opens. */
    --bsp-strip-size: var(--bsp-strip-collapsed);

    &::before {
      content: "";
      grid-column: 2 / -1;
      grid-row: 1 / -1;
      z-index: 1;
      margin-inline-start: calc(-1 * var(--bsp-card-radius));
      clip-path: inset(0 var(--bsp-strip-size) 0 0 round var(--bsp-card-radius));
      background:
        linear-gradient(to right, var(--bsp-scrim-start), var(--bsp-scrim-end)),
        var(--bsp-cover, none) center / cover no-repeat,
        var(--bsp-panel-bg);
    }
  }

  /* The site's ".search-results .beatmap .card.colored .content { display: flex }"
     is five classes deep and otherwise wins, collapsing the whole card into the
     first column. The repeated class makes this one more specific, whatever the
     stylesheet order. */
  .card.colored > .content.content, .info {
    display: contents;
  }

  /* Thumbnail: full card height, with play overlay and rating on top */
  .content > div:not(.info):has(> img.cover) {
    grid-column: 1;
    grid-row: 1 / -1;
    position: relative;
    z-index: 0;
    overflow: hidden;

    > img.cover {
      display: block;
      inline-size: 100%;
      block-size: 100%;
      margin: 0;
      object-fit: cover;
    }

    > .audio-progress {
      inset: 0;
      inline-size: auto;
      block-size: auto;
      display: grid;
      place-items: center;

      > i {
        inline-size: auto;
        margin: 0;
      }

      > .pie {
        inset: 0;
        margin: auto;
      }
    }

    > div:has(> small.vote) {
      position: absolute;
      z-index: 11;
      inset-block-end: var(--bsp-overlay-pad);
      inset-inline: var(--bsp-overlay-pad) calc(var(--bsp-overlay-pad) + var(--bsp-card-radius));
    }
  }
  div:has(> small.vote) {
    /* Counts and percentage on one line, a slim full-width bar underneath
       (the bar comes first in the DOM, hence column-reverse) */
    display: flex;
    flex-direction: column-reverse;
    gap: var(--bsp-rating-gap);
    padding: 4px 6px 5px;
    border-radius: var(--bsp-overlay-radius);
    background: var(--bsp-overlay-bg);
    pointer-events: none; /* clicks still reach the play overlay */

    /* The site gives the bar a fixed 100px width and a -19px bottom margin
       so its own text overlaps it */
    small.vote {
      inline-size: auto;
      margin: 0;
      border-radius: calc(var(--bsp-rating-bar-size) / 2);

      > div {
        block-size: var(--bsp-rating-bar-size);
      }
    }

    .percentage {
      line-height: 1.1;
    }
  }

  /* Title and mapper */
  .info > :is(a, p) {
    grid-column: 2 / 5;
    z-index: 2;
    display: block;
    padding-inline: var(--bsp-panel-pad);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    text-shadow: var(--bsp-text-shadow);
  }

  .info > a {
    grid-row: 1;
    padding-block-start: var(--bsp-panel-pad);
    color: var(--bsp-text);
    font-size: 1.15rem;
    font-weight: 700;
  }

  .info > p {
    grid-row: 2;
    font-size: .875rem;
  }

  /* Two lines at the bottom: the status pills, then the difficulties, all the same height */
  :is(.color, .ranked-statuses) {
    min-inline-size: 0;
    overflow: hidden;
    grid-row: 3;
    z-index: 2;
    align-self: end;
    margin-block: 0 .375rem;
  }

  :is(.ranked-status, .card.colored > .color) {
    --bsp-s: var(--bsp-status-ranked);
    align-items: center;
    gap: .3rem;
    block-size: var(--bsp-card-pill-size);
    padding: 0 .6rem;
    border: 1px solid var(--bsp-s);
    border-radius: 999px;
    background: color-mix(in srgb, var(--bsp-s) 22%, var(--bsp-card-pill-bg));
    color: var(--bsp-text);
    font-size: .75rem;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
  }

  /* ScoreSaber and BeatLeader. Always in the grid: when empty it is just the row's left padding */
  .ranked-statuses {
    grid-column: 2;
    display: flex;
    margin-inline-start: var(--bsp-panel-pad);

    > .ranked-status {
      display: inline-flex;
      margin: 0 .375rem 0 0;

      > img {
        margin: 0;
      }

      &[data-bsp-status="qualified"] { --bsp-s: var(--bsp-status-qualified); }
    }

    /* Same status on both services: one pill with both logos and the word once */
    &[data-bsp-merged] > .ranked-status:first-child {
      margin-inline-end: 0;
      padding-inline-end: 0;
      border-inline-end: 0;
      border-start-end-radius: 0;
      border-end-end-radius: 0;
      font-size: 0; /* hides the repeated word; screen readers still get it */
    }
    &[data-bsp-merged] > .ranked-status:last-child {
      padding-inline-start: 0;
      border-inline-start: 0;
      border-start-start-radius: 0;
      border-end-start-radius: 0;
    }
  }

  /* The site's status strip. Its "Ranked" repeats the service pills, so only Curated and Verified show */
  .card.colored > .color {
    grid-column: 3;
    display: none;
    margin-inline-end: .375rem;

    &[title*="Curated"], &[title="Verified"] {
      display: inline-flex;
    }
    &[title*="Curated"] {
      --bsp-s: var(--bsp-status-curated);

      &::before { content: "Curated"; }
    }
    &[title="Verified"] {
      --bsp-s: var(--bsp-status-verified);

      &::before { content: "Verified"; }
    }
  }

  /* Difficulties: per characteristic, one dark pill with its icon and a colour bar per difficulty.
     The script marks each badge's place in its group (data-bsp-group). */
  .diffs {
    grid-column: 2 / 5;
    grid-row: 4;
    z-index: 2;
    display: flex;
    min-inline-size: 0;
    overflow: hidden;
    margin: 0 var(--bsp-panel-pad) var(--bsp-panel-pad);

    > .badge {
      --bsp-c: var(--bsp-diff-expert);
      position: relative;
      display: inline-flex;
      flex: none;
      align-items: center;
      block-size: var(--bsp-card-pill-size);
      min-inline-size: 0;
      margin: 0;
      padding: 0 1.5px;
      border: 0 solid rgb(255 255 255 / .16);
      border-block-width: 1px;
      border-radius: 0 !important; /* .rounded-pill is !important */
      background: var(--bsp-card-pill-bg);
      font-size: 0;

      &::after {
        content: "";
        inline-size: 5px;
        block-size: .875rem;
        border-radius: 999px;
        background: color-mix(in oklab, var(--bsp-c) 90%, #fff);
        pointer-events: none; /* hovering reaches the icon's tooltip ("Expert Standard") */
        z-index: 1;
        forced-color-adjust: none;
      }

      /* The icon shows once per group; the others lie invisibly over their bar, for their tooltip */
      > img.mode {
        position: absolute;
        inset: 0;
        inline-size: 100%;
        block-size: 100%;
        margin: 0;
        opacity: 0;
      }

      &.badge-green { --bsp-c: var(--bsp-diff-easy); }
      &.badge-blue { --bsp-c: var(--bsp-diff-normal); }
      &.badge-hard { --bsp-c: var(--bsp-diff-hard); }
      &.badge-purple { --bsp-c: var(--bsp-diff-expertPlus); }
    }

    > .badge:is([data-bsp-group="start"], [data-bsp-group="only"]) {
      padding-inline-start: .5rem;
      border-inline-start-width: 1px;
      border-start-start-radius: 999px !important;
      border-end-start-radius: 999px !important;

      /* Padded to reach under the first bar, so that bar has a tooltip too */
      > img.mode {
        position: static;
        box-sizing: content-box;
        inline-size: 16px;
        block-size: 16px;
        padding-inline-end: 10px;
        margin-inline-end: -5px;
        opacity: 1;
      }
    }
    > .badge:is([data-bsp-group="end"], [data-bsp-group="only"]) {
      margin-inline-end: .375rem;
      padding-inline-end: .5rem;
      border-inline-end-width: 1px;
      border-start-end-radius: 999px !important;
      border-end-end-radius: 999px !important;
    }
  }

  /* Key, length and BPM stay hidden; its bookmark and playlist buttons (signed in only) join the strip */
  .additional {
    display: none;

    > span {
      display: none;
    }
    > div {
      display: contents;
    }
  }

  /* Vote counts (kept by the site in title="up/down") on the left, percentage on the right */
  .percentage {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: .25rem;
    inline-size: auto;
    padding-inline: 2px;
    font-size: 12px;

    &::before {
      content: attr(title);
      content: attr(title) / "";
      font-size: 14px;
      white-space: nowrap;
    }
  }

  /* Right strip: collapsed grey edge that opens to show the buttons */
  .links, .additional:has(> div > a), .buttons {
    grid-column: 5;
    grid-row: 1 / -1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: center;
    inline-size: var(--bsp-strip-size);
    min-inline-size: var(--bsp-strip-size); /* a full row of status pills gives way, not the buttons */
    margin: 0;
    overflow: hidden;
    opacity: 0;

    a {
      margin-block: 3px;
    }
  }

  /* Signed in there are six buttons: two columns of three. Both containers lie on the same
     2 × 3 grid, where bookmark and playlist take the first row and the links the other two. */
  .card.colored:has(.additional > div:not(.buttons) > a) {
    --bsp-strip-expanded: 5.25rem;
  }
  .additional:has(> div > a),
  .additional:has(> div > a) + .links {
    display: grid;
    grid-template: repeat(3, var(--bsp-strip-button-size)) / repeat(2, var(--bsp-strip-button-size));
    place-content: center;
    place-items: stretch;
    gap: .5rem;

    a {
      display: grid;
      place-items: center;
      inline-size: auto;
      margin: 0 !important; /* the bookmark's .me-1 is !important */
      padding: 0;
      font-size: .875rem;
    }
  }
  .additional:has(> div > a) + .links > a {
    &:nth-child(1) { grid-area: 2 / 1; }
    &:nth-child(2) { grid-area: 2 / 2; }
    &:nth-child(3) { grid-area: 3 / 1; }
    &:nth-child(4) { grid-area: 3 / 2; }
  }
  /* On top of the links' grid, so only its buttons take clicks */
  .additional {
    z-index: 1;
    pointer-events: none;

    a {
      pointer-events: auto;
    }
  }

  &:is(:hover, :focus-within) .card.colored {
    --bsp-strip-size: var(--bsp-strip-expanded);
  }
  &:is(:hover, :focus-within) :is(.links, .additional, .buttons) {
    opacity: 1;
  }
}

/* Touch screens have no hover: keep the links strip open */
@media (hover: none) {
  ${SITE.anyCard} .card.colored {
    --bsp-strip-size: var(--bsp-strip-expanded);
  }
  ${SITE.anyCard} :is(.links, .additional, .buttons) {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: no-preference) {
  ${SITE.anyCard} :is(.links, .additional, .buttons) {
    transition: inline-size .2s ease, min-inline-size .2s ease, opacity .2s ease;
  }
  /* In step with the strip */
  ${SITE.anyCard} .card.colored::before {
    transition: clip-path .2s ease;
  }
}

/* ---- Playlist cards: the same card with the site's playlist pieces ----
 *   rows: title and owner | (space) | Curated or Verified | stats
 */
${SITE.playlistCard} {
  container-type: inline-size;

  .card.colored {
    /* The open strip's width is always kept free, so the stats don't rewrap when it opens */
    grid-template-columns: var(--bsp-card-block-size) auto auto minmax(0, 1fr) var(--bsp-strip-expanded);
    /* The space may shrink to nothing: with a plain 1fr, pieces spanning all rows would force it open */
    grid-template-rows: auto auto minmax(0, 1fr) auto;
    block-size: var(--bsp-card-block-size);
    border: 0;

    /* Bookmarks. An outline around the card, because the cover and panel would cover a border */
    &.border-warning {
      outline: 1px solid var(--bsp-status-ranked);
    }
  }
  .content .info, .content .additional {
    display: contents;
  }

  .info > img.cover {
    grid-column: 1;
    grid-row: 1 / -1;
    inline-size: 100%;
    block-size: 100%;
    min-block-size: 0;
    margin: 0;
    object-fit: cover;
  }

  .info > .title {
    grid-column: 2 / 5;
    grid-row: 1;
    z-index: 2;
    inline-size: auto !important; /* the site sets a width per breakpoint, !important */
    padding: var(--bsp-panel-pad) var(--bsp-panel-pad) 0;
    font-size: .875rem;
    text-shadow: var(--bsp-text-shadow);

    > a:first-child {
      color: var(--bsp-text);
      font-size: 1.15rem;
      font-weight: 700;
    }
  }

  .card.colored > .color {
    grid-column: 2 / 5;
    justify-self: start;
    margin-inline: var(--bsp-panel-pad);
  }

  /* The full path outranks the site's five-class selectors for these */
  .card.colored > .content > .additional {
    pointer-events: auto;

    /* Over the cover, like on map cards */
    > .rating {
      grid-column: 1;
      grid-row: 1 / -1;
      z-index: 2;
      display: block;
      align-self: end;
      margin: var(--bsp-overlay-pad);
      margin-inline-end: calc(var(--bsp-overlay-pad) + var(--bsp-card-radius));
      pointer-events: none;

      &:has(.percentage[title="0/0"]) {
        display: none;
      }
      /* Saved searches have a magnifying glass instead */
      > i {
        display: grid;
        place-items: center;
        inline-size: 2rem;
        block-size: 2rem;
        margin: 0 !important; /* .me-1 is !important */
        border-radius: 999px;
        background: var(--bsp-overlay-bg);
      }
    }

    > .stats {
      grid-column: 2 / 5;
      grid-row: 4;
      z-index: 2;
      flex-wrap: wrap;
      justify-content: flex-start;
      align-content: end;
      gap: .375rem;
      block-size: auto;
      margin: 0 var(--bsp-panel-pad) var(--bsp-panel-pad);

      > div {
        display: flex;
        align-items: center;
        gap: .375rem;
        block-size: var(--bsp-card-pill-size);
        padding-inline: .5rem;
        border: 1px solid rgb(255 255 255 / .16);
        border-radius: 999px;
        background: var(--bsp-card-pill-bg);
        font-size: .75rem;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        line-height: 1;
        white-space: nowrap;

        > * {
          margin: 0 !important; /* .me-1 and .ms-1 are !important */
        }
      }
    }

    > .buttons {
      justify-self: end;
      gap: .5rem;

      > a {
        display: grid;
        place-items: center;
        inline-size: var(--bsp-strip-button-size);
        block-size: var(--bsp-strip-button-size);
        margin: 0;
        padding: 0;
        background: #444; /* the site's link tiles, without needing the pointer on its own elements */
        font-size: .875rem;

        &:hover {
          background: #222;
        }
      }
    }
  }
}
/* Two per row, like the maps. The site's infinite scroll tracks items, not rows */
@media (min-width: 992px) {
  ${SITE.playlistCard} {
    inline-size: 50%;
  }
}

/* Narrow cards: smaller pills, so two lines of stats fit below the status pill */
@container (max-width: 35rem) {
  ${SITE.playlistCard} .card.colored {
    > .color {
      block-size: 1.25rem;
      font-size: .6875rem;
    }
    > .content > .additional > .stats {
      gap: .25rem;

      > div {
        gap: .25rem;
        block-size: 1.25rem;
        font-size: .6875rem;
      }
    }
  }
}

/* Phones: the stats can take three lines, so the status pill moves onto the cover */
@container (max-width: 24rem) {
  ${SITE.playlistCard} .card.colored > .color {
    grid-column: 1;
    grid-row: 1 / -1;
    align-self: start;
    margin: var(--bsp-overlay-pad);
  }
}

/* ---- Playlist page: its maps ---- */
.playlist .playlist-map {
  gap: .25rem;

  > .fa-grip-lines-vertical {
    flex: none;
    inline-size: 1rem;
    cursor: grab;
    text-align: center;
  }
  > .beatmap {
    flex: 1;
    min-inline-size: 0;
  }
  /* Beside the card, so it never covers the links strip */
  > .delete {
    position: static;
    flex: none;

    > .btn {
      display: grid;
      place-items: center;
      inline-size: 1.75rem;
      block-size: 1.75rem;
      padding: 0;
      border-radius: 999px;
      font-size: .75rem;
    }
  }
}
@media (hover: hover) {
  .playlist .playlist-map:not(:hover, :focus-within) > .delete {
    opacity: 0;
  }
}
@media (hover: none) {
  .playlist .playlist-map > .fa-grip-lines-vertical {
    visibility: visible;
  }
}
/* No room for the handle on phones; the whole row is draggable anyway */
@media (max-width: 575.98px) {
  .playlist .playlist-map > .fa-grip-lines-vertical {
    display: none;
  }
}

/* ---- Playlist page: sidebar ---- */
${SITE.playlistRow} > .playlist-info {
  display: flex;
  flex-direction: column;
  gap: .75rem;
  padding: 0 0 1.25rem;
  border-radius: var(--bsp-card-radius);
  background: var(--bsp-profile-card-bg);

  /* Details, downloads, then the owner's and curators' buttons, then the mappers */
  > * {
    flex: none;
    order: 2;
    inline-size: auto;
    margin: 0;
  }
  > .alert { order: -1; }
  > .list-group:has(> img) { order: 0; }
  > .btn-group.d-flex { order: 1; }
  > .list-group:not(:has(> img)) { order: 3; }
  > .break { display: none; }
  > :is(.btn-group, .alert) {
    margin-inline: 1.25rem;
  }
  > .alert {
    margin-block-start: 1.25rem;
  }

  > .list-group {
    > img {
      inline-size: 100%;
      margin-block-end: .75rem;
      border: 0;
      border-radius: var(--bsp-card-radius) var(--bsp-card-radius) 0 0;
    }
    > .list-group-item {
      padding: .25rem 1.25rem;
      border: 0;
      background-color: transparent;
      color: var(--bsp-muted);
      font-size: .875rem;

      > span {
        color: var(--bsp-text);
        font-weight: 600;
      }
    }
    > a.list-group-item:hover {
      background-color: var(--bsp-control-hover);
    }
    /* The name is the heading: its "Name" label stays for screen readers only */
    > img + .list-group-item {
      display: block !important; /* .d-flex is !important */
      font-size: 0;

      > span {
        display: block;
        margin: 0 !important; /* .ms-4 is !important */
        font-size: 1.5rem;
        font-weight: 700;
        line-height: 1.2;
        white-space: normal;
        overflow-wrap: anywhere;
      }
    }
    > .ws-normal {
      color: var(--bsp-text);
      line-height: 1.5;
    }
  }
}
@media (min-width: 992px) {
  /* Starts exactly where the sidebar sticks, so it never slides before sticking */
  ${SITE.playlistRow} {
    margin-block-start: 0 !important; /* .mt-3 is !important */
  }
  ${SITE.playlistRow} > .playlist-info {
    align-self: flex-start;
    /* Stays in view below the fixed navbar; one taller than the window scrolls on its own */
    position: sticky;
    inset-block-start: calc(var(--bsp-nav-block-size, 56px) + var(--bsp-content-gap));
    max-block-size: calc(100dvh - var(--bsp-nav-block-size, 56px) - 2 * var(--bsp-content-gap));
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
  }
}
@media (min-width: 1200px) {
  ${SITE.playlistRow} {
    display: grid;
    grid-template-columns: var(--bsp-sidebar-size) minmax(0, 1fr);
    column-gap: var(--bsp-sidebar-gap);
    margin-inline: 0;

    > * {
      inline-size: auto;
      max-inline-size: none;
      padding-inline: 0;
    }
  }
}
/* Above the maps: a small cover with the details beside it */
@media (max-width: 991.98px) {
  ${SITE.playlistRow} {
    margin-inline: 0;

    > .col-lg-8 {
      margin-block-start: var(--bsp-content-gap);
      padding-inline: 0;
    }
    > .playlist-info > .list-group:has(> img) {
      display: grid;
      grid-template-columns: 9rem minmax(0, 1fr);
      grid-auto-rows: min-content;
      padding: 1.25rem 0 0 1.25rem;

      > img {
        grid-row: 1 / span 6;
        aspect-ratio: 1;
        margin: 0;
        border-radius: var(--bsp-card-radius);
        object-fit: cover;
      }
      > .list-group-item {
        grid-column: 2;
      }
      > .ws-normal {
        grid-column: 1 / -1;
        padding: .75rem 1.25rem 0 0;
      }
    }
  }
}

/* ---- Tabs (profile and elsewhere) ---- */
#root .nav-minimal li > .nav-link {
  color: var(--bsp-muted);

  &.active {
    color: var(--bsp-text);
    border-bottom-color: var(--bsp-accent-edge);
  }
}

/* ---- Profile: sidebar layout from 1400px (narrower would squeeze the 2-per-row map cards) ---- */
@media (min-width: 1400px) {
  ${SITE.profileRoot} {
    display: grid;
    grid-template-columns: var(--bsp-sidebar-size) minmax(0, 1fr);
    /* The trailing 1fr row takes up the sidebar's extra height so the main rows don't stretch */
    grid-template-rows: repeat(8, auto) 1fr;
    column-gap: var(--bsp-sidebar-gap);
    align-items: start;

    > * {
      grid-column: 2;
    }

    > ${SITE.profileRow} {
      grid-column: 1;
      grid-row: 1 / -1;
      display: flex;
      flex-flow: column nowrap;
      gap: var(--bsp-gap) 0;
      /* Reaches into the column gap, so the scrollbar sits there and not on the cards */
      margin: 0 calc(-1 * var(--bsp-sidebar-scroll-lane)) 0 0;
      /* Stays in view below the fixed navbar while the maps scroll */
      position: sticky;
      inset-block-start: calc(var(--bsp-nav-block-size, 56px) + var(--bsp-content-gap));
      /* A sidebar taller than the window scrolls on its own instead of being cut off */
      max-block-size: calc(100dvh - var(--bsp-nav-block-size, 56px) - 2 * var(--bsp-content-gap));
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;

      > [class*="col-"] {
        inline-size: var(--bsp-sidebar-size); /* the same with or without a scrollbar */
        max-inline-size: none;
        flex: none;
        margin: 0 !important; /* Bootstrap's mb-3 utility is !important */
        padding: 0;
      }
    }
  }
}

/* ---- Profile and playlist sidebars: scrollbar ---- */
:is(${SITE.profileRow}, ${SITE.playlistRow} > .playlist-info) {
  scrollbar-color: var(--bsp-scrollbar-thumb) transparent;
}
/* Classic scrollbars are always drawn, so hide them until needed; they keep their space, so nothing shifts */
@media (hover: hover) {
  :is(${SITE.profileRow}, ${SITE.playlistRow} > .playlist-info):not(:hover, :focus-visible, :has(:focus-visible)) {
    scrollbar-color: transparent transparent;
  }
}

/* ---- Profile: identity card ---- */
${SITE.profileIdentity}, ${SITE.profileAbout} {
  height: auto;
  border: 0;
  border-radius: var(--bsp-card-radius);
  background: var(--bsp-profile-card-bg);
}

${SITE.profileIdentity} {
  overflow: hidden;

  /* Banner: the avatar again, enlarged, blurred and dimmed */
  &::before {
    content: "";
    display: block;
    block-size: var(--bsp-banner-size);
    background:
      linear-gradient(rgb(20 20 20 / .15), rgb(20 20 20 / .6)),
      var(--bsp-avatar, none) center / cover no-repeat,
      var(--bsp-panel-bg);
    filter: blur(var(--bsp-banner-blur));
    scale: 1.3;
  }

  > .card-body {
    position: relative;
    gap: .875rem;
    padding-block-start: 0;

    /* Bootstrap's d-flex / align-items-center / mb-2 utilities are !important */
    > .d-flex {
      flex-direction: column;
      align-items: flex-start !important;
      margin: 0 !important;
    }

    img.rounded-circle {
      inline-size: var(--bsp-avatar-size);
      block-size: var(--bsp-avatar-size);
      margin: calc(var(--bsp-avatar-size) / -2) 0 0 !important;
      border: var(--bsp-avatar-ring) solid var(--bsp-profile-card-bg);
      background: var(--bsp-panel-bg);
      object-fit: cover;
    }

    h4 {
      margin: .625rem 0 .375rem !important;
      font-size: 1.6rem;
      font-weight: 700;
      line-height: 1.2;
    }

    /* The titles line stays for assistive tech; the pills show it */
    p.text-muted:has(+ .bsp-titles) {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    /* Followers / following */
    > .mb-3 {
      display: flex;
      flex-wrap: wrap;
      gap: .25rem 1rem;
      margin: 0 !important;
      font-size: .875rem;

      a {
        color: var(--bsp-muted);
      }

      .text-warning {
        color: var(--bsp-text) !important;
        font-weight: 700;
      }
    }

    > .button-wrap {
      margin: 0;
      gap: .5rem;
    }
  }
}

.bsp-titles {
  display: flex;
  flex-wrap: wrap;
  gap: .375rem;
}

.bsp-pill {
  padding: .125rem .625rem;
  border: 1px solid var(--bsp-input-border);
  border-radius: 999px;
  background: var(--bsp-track-bg);
  font-size: .75rem;
  font-weight: 600;
  letter-spacing: .02em;
}

/* ---- Profile: bio and stats ---- */
${SITE.profileAbout} > .card-body {
  gap: 1rem;

  /* Bio first, then its toggle, the stats panel, and the site's table (hidden once the panel exists) */
  > span:first-child {
    order: 1;
    line-height: 1.5;
  }
  > .bsp-bio-toggle { order: 2; }
  > .bsp-stats { order: 3; }
  > table { order: 4; }
  > :is(.bsp-bio-toggle, .bsp-stats, table) {
    margin: 0;
  }
}

${SITE.profileAbout}:not([data-bsp-bio-open]) > .card-body > span:first-child {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: var(--bsp-bio-lines);
  line-clamp: var(--bsp-bio-lines);
  overflow: hidden;
}

${SITE.profileAbout}[data-bsp-stats] > .card-body > table {
  display: none;
}

.bsp-bio-toggle,
.bsp-desc-toggle {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: none;
  color: var(--bsp-accent-edge);
  font: inherit;
  font-size: .8125rem;
  font-weight: 600;
  cursor: pointer;

  &:focus-visible {
    outline: 2px solid var(--bsp-text);
    outline-offset: 2px;
  }

  &[hidden] {
    display: none;
  }
}

.bsp-stats {
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.bsp-tiles {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr));
  gap: .5rem;
  margin: 0;
}

.bsp-tile {
  display: flex;
  flex-direction: column;
  gap: .125rem;
  min-inline-size: 0;
  padding: .625rem .75rem;
  border-radius: .625rem;
  background: var(--bsp-tile-bg);

  dt {
    color: var(--bsp-muted);
    font-size: .6875rem;
    font-weight: 600;
    letter-spacing: .05em;
    text-transform: uppercase;
  }

  dd {
    margin: 0;
    font-size: 1.35rem;
    font-weight: 700;
    line-height: 1.2;
    font-variant-numeric: tabular-nums;
  }

  .bsp-tile-sub {
    color: var(--bsp-muted);
    font-size: .75rem;
    font-weight: 400;
  }
}

.bsp-up { color: var(--bsp-up-color); }
.bsp-down { color: var(--bsp-down-color); }

.bsp-ratio {
  block-size: 4px;
  margin-block-start: .25rem;
  overflow: hidden;
  border-radius: 2px;
  background: var(--bsp-down-color);

  > span {
    display: block;
    block-size: 100%;
    inline-size: calc(var(--bsp-up-share, 0) * 100%);
    background: var(--bsp-up-color);
  }
}

.bsp-spread {
  h3 {
    margin: 0 0 .5rem;
    color: var(--bsp-muted);
    font-size: .6875rem;
    font-weight: 600;
    letter-spacing: .05em;
    text-transform: uppercase;
  }
}

.bsp-spread-bar {
  display: flex;
  gap: 2px;
  block-size: 8px;
  overflow: hidden;
  border-radius: 4px;

  > span {
    flex-basis: 0;
    background: var(--bsp-c);
  }
}

.bsp-spread-legend {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr));
  gap: .25rem .75rem;
  margin: .625rem 0 0;
  padding: 0;
  list-style: none;
  font-size: .8125rem;

  li {
    display: flex;
    align-items: center;
    gap: .4rem;
  }
}

.bsp-swatch {
  flex: none;
  inline-size: .625rem;
  block-size: .625rem;
  border-radius: 50%;
  background: var(--bsp-c);
}

.bsp-spread-count {
  margin-inline-start: auto;
  color: var(--bsp-muted);
  font-variant-numeric: tabular-nums;
}

${DIFFICULTIES.map(([key]) => `.bsp-diff-${key} { --bsp-c: var(--bsp-diff-${key}); }`).join('\n')}

/* ---- Mappers page: one rounded row per mapper ----
 *   1 rank | 2 avatar | 3 name | 4 BPM | 5 length | 6 upvotes | 7 downvotes | 8 ratio | 9 maps
 *   10 ranked | 11 first | 12 last | 13 since | 14 age | 15 playlist
 * The site hides 11-12 below 1200px, 13-15 below 992px and 4-5 below 768px.
 * A row and its gap make 54px, the row height the site's infinite scroll expects. */
${SITE.mappers} {
  --bsp-row-bg: #2a2a2a;
  --bsp-row-radius: var(--bsp-card-radius);
  --bsp-cell-pad: .5rem;
  border-collapse: separate;
  border-spacing: 0 6px;
  font-variant-numeric: tabular-nums;

  > * {
    border: 0;
  }

  /* Headings */
  > thead {
    inset-block-start: var(--bsp-nav-block-size, 56px);
    z-index: 5;
    background: none;

    &::after {
      display: none;
    }
  }
  th {
    position: relative;
    box-sizing: border-box;
    block-size: 32px;
    padding: 0 var(--bsp-cell-pad);
    background: var(--bs-body-bg, #222);
    box-shadow: none;
    color: var(--bsp-muted);
    font-size: .75rem;
    font-weight: 600;
    text-align: end;
    vertical-align: middle;
    white-space: nowrap;

    &:is(:nth-child(1), :nth-child(15)) { text-align: center; }
    &:nth-child(3) { text-align: start; }
    /* Nothing to name above the pictures and the round buttons; still read out */
    &:is(:nth-child(2), :nth-child(15)) {
      font-size: 0;

      > i { display: none; }
    }

    > i {
      margin-inline-end: .3rem;
    }
    > .bsp-heading {
      padding: 0;
      border: 0;
      background: none;
      color: inherit;
      font: inherit;
    }
    /* The button's target is the whole cell */
    > button.bsp-heading::after {
      content: "";
      position: absolute;
      inset: 0;
      border-radius: 6px;
    }
    > button.bsp-heading:focus-visible {
      outline: none;

      &::after {
        outline: 2px solid var(--bsp-accent-edge);
        outline-offset: -2px;
      }
    }
  }
  /* One arrow instead of the site's pair */
  th[aria-sort] {
    &::after {
      display: none;
    }
    &::before {
      content: "▼";
      content: "▼" / "";
      inset-inline-end: 0;
      inset-block-start: 50%;
      translate: 0 -50%;
      font-size: .5rem;
      line-height: 1;
      opacity: 0;
    }
    &[aria-sort="ascending"]::before {
      content: "▲";
      content: "▲" / "";
    }
    &:hover {
      color: var(--bsp-text);

      &::before { opacity: .5; }
    }
    &:is([aria-sort="ascending"], [aria-sort="descending"]) {
      color: var(--bsp-accent-edge);

      &::before { opacity: 1; }
    }
  }

  /* Rows */
  > tbody > tr {
    position: relative;

    &:hover { --bsp-row-bg: #353535; }
    &:nth-child(1) { --bsp-medal: #f5c84c; }
    &:nth-child(2) { --bsp-medal: #cfd5de; }
    &:nth-child(3) { --bsp-medal: #d9935f; }
  }
  td {
    block-size: 48px;
    padding: 0 var(--bsp-cell-pad);
    border: 0;
    background: linear-gradient(var(--bsp-cell-tint, transparent) 0 0) var(--bsp-row-bg);
    box-shadow: none;
    color: var(--bsp-cell-color, var(--bsp-muted));
    text-align: end;
    transition: background-color .15s;

    &:nth-child(n + 4) {
      font-size: .875rem;
    }
    &:nth-child(1) {
      border-start-start-radius: var(--bsp-row-radius);
      border-end-start-radius: var(--bsp-row-radius);
      color: var(--bsp-medal, var(--bsp-muted));
      font-size: .875rem;
      font-weight: 700;
      text-align: center;
    }
    &:nth-child(15) {
      border-start-end-radius: var(--bsp-row-radius);
      border-end-end-radius: var(--bsp-row-radius);
      text-align: center;
    }
    &:nth-child(2) {
      padding: 0;
      text-align: center;

      > img {
        inline-size: 36px;
        block-size: 36px;
        object-fit: cover;
        box-shadow: 0 0 0 2px var(--bsp-medal, transparent);
      }
    }
    &:nth-child(3) {
      inline-size: auto;
      text-align: start;

      > a {
        color: var(--bsp-text);
        font-weight: 700;
        text-decoration: none;

        /* The whole row opens the profile */
        &::after {
          content: "";
          position: absolute;
          inset: 0;
          border-radius: var(--bsp-row-radius);
        }
        &:focus-visible {
          outline: none;

          &::after {
            outline: 2px solid var(--bsp-accent-edge);
            outline-offset: -2px;
          }
        }
      }
    }
    &:nth-child(6) { --bsp-cell-color: var(--bsp-up-color); }
    &:nth-child(7) { --bsp-cell-color: var(--bsp-down-color); }
    &:is(:nth-child(8), :nth-child(9), :nth-child(10)) { --bsp-cell-color: var(--bsp-text); }
    &:is(:nth-child(13), :nth-child(14)):not(:empty)::after {
      content: "d";
      margin-inline-start: 1px;
    }

    /* Ratio: the bar under the number, as on the cards */
    &[data-bsp-bar]::after {
      content: "";
      display: block;
      block-size: 3px;
      margin-block-start: 3px;
      border-radius: 2px;
      background: linear-gradient(to right, var(--bsp-up-color) calc(var(--bsp-up-share) * 100%), var(--bsp-status-ranked) 0);
    }

    /* "Nov 2025" in place of the site's "2025-11-03", which stays in the page */
    &[data-bsp-date] {
      position: relative;
      z-index: 1;
      cursor: pointer;
      font-size: 0;

      &::after {
        content: attr(data-bsp-date);
        font-size: .875rem;
      }
    }

    > .btn {
      position: relative;
      z-index: 1;
      display: inline-grid;
      place-items: center;
      inline-size: 2rem;
      block-size: 2rem;
      padding: 0;
      border-radius: 999px;
      font-size: .8125rem;
    }
  }
}
${mapperSortedColumn}
/* Widths: the site's are inline, hence !important. The name takes what is left */
@media (min-width: 768px) {
  ${SITE.mappers} th {
    &:nth-child(1) { inline-size: 46px !important; }
    &:nth-child(2) { inline-size: 44px !important; }
    &:is(:nth-child(4), :nth-child(9)) { inline-size: 58px !important; }
    &:is(:nth-child(5), :nth-child(13), :nth-child(14)) { inline-size: 60px !important; }
    &:is(:nth-child(6), :nth-child(7)) { inline-size: 84px !important; }
    &:nth-child(8) { inline-size: 76px !important; }
    &:nth-child(10) { inline-size: 66px !important; }
    &:is(:nth-child(11), :nth-child(12)) { inline-size: 80px !important; }
    &:nth-child(15) { inline-size: 52px !important; }
  }
}
/* No room for both the icons and the labels */
@media (max-width: 1399.98px) {
  ${SITE.mappers} th > i {
    display: none;
  }
}
@media (min-width: 1400px) {
  ${SITE.mappers} th {
    &:is(:nth-child(4), :nth-child(5), :nth-child(9), :nth-child(13), :nth-child(14)) { inline-size: 78px !important; }
    &:is(:nth-child(6), :nth-child(7), :nth-child(8)) { inline-size: 100px !important; }
    &:is(:nth-child(10), :nth-child(11), :nth-child(12)) { inline-size: 90px !important; }
  }
}
/* Ranked maps is the last column here */
@media (min-width: 768px) and (max-width: 991.98px) {
  ${SITE.mappers} td:nth-child(10) {
    border-start-end-radius: var(--bsp-row-radius);
    border-end-end-radius: var(--bsp-row-radius);
  }
}

/* Phones: who and when on the first line, the figures on the second; the headings become sort buttons */
@media (max-width: 767.98px) {
  ${SITE.mappers} {
    display: block;

    > tbody {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 6px;
    }
    > tbody > tr {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: .25rem .5rem;
      min-block-size: 78px;
      padding: .5rem .75rem;
      border-radius: var(--bsp-row-radius);
      background: var(--bsp-row-bg);
      transition: background-color .15s;
    }
    td {
      order: 2;
      block-size: auto;
      padding: 0;
      background: none;
      line-height: 1.2;

      &:nth-child(n + 4), &[data-bsp-date]::after {
        font-size: .8125rem;
      }
      &:is(:nth-child(1), :nth-child(2), :nth-child(3), :nth-child(12)) { order: 1; }
      &:nth-child(1) { flex: 0 0 2rem; text-align: start; }
      &:nth-child(2) { flex: 0 0 2.5rem; padding-block: 2px; }
      /* With the date's 4.5rem and the gaps, exactly one line */
      &:nth-child(3) { flex: 1 1 calc(100% - 2rem - 2.5rem - 4.5rem - 1.5rem); min-inline-size: 0; }
      &:nth-child(12) { display: block; flex: 0 0 4.5rem; font-size: 0; }

      &:nth-child(6):not(:empty)::before { content: "▲ "; content: "▲ " / ""; font-size: .6rem; }
      &:nth-child(7):not(:empty)::before { content: "▼ "; content: "▼ " / ""; font-size: .6rem; }
      &:is(:nth-child(9), :nth-child(10)):not(:empty)::after { color: var(--bsp-muted); font-weight: 400; }
      &:nth-child(9):not(:empty)::after { content: " maps"; }
      &:nth-child(10):not(:empty)::after { content: " ranked"; }
      &[data-bsp-bar]::after { margin-block-start: 2px; }
    }

    > thead {
      display: block;
      margin-block-end: 6px;
      background: var(--bs-body-bg, #222);

      > tr {
        display: flex;
        gap: .375rem;
        padding-block: 3px;
        overflow-x: auto;
        scrollbar-width: none;
      }
      /* The rows name their own figures, so without sorting there is nothing to show */
      &:not(:has([aria-sort])) { display: none; }
    }
    th {
      display: none;

      &[aria-sort]:is(:nth-child(6), :nth-child(7), :nth-child(8), :nth-child(9), :nth-child(10), :nth-child(12)) {
        display: flex;
        flex: none;
        align-items: center;
        inline-size: auto !important;
        padding-inline: .75rem 1.25rem;
        border: 1px solid var(--bsp-input-border);
        border-radius: 999px;
        background: var(--bsp-input-bg);

        &::before { inset-inline-end: .5rem; }
      }
      &:is([aria-sort="ascending"], [aria-sort="descending"]):nth-child(n) {
        border-color: var(--bsp-accent);
        background: var(--bsp-accent);
        color: var(--bsp-text);
      }
      > button.bsp-heading::after { border-radius: 999px; }
    }
  }
}

/* ---- Map page: #root becomes one grid; React's wrappers turn into display: contents ----
 * The hero holds the script's info (prepended), the site's header buttons,
 * cover, difficulty rows and description, and the script's panel; below it the
 * script's leaderboards (appended), then the site's reviews. */
${SITE.mapLayout} {
  position: relative; /* containing block for the play overlay */
  display: grid;
  grid-template-columns: var(--bsp-hero-pad) var(--bsp-map-cover-size) minmax(0, 1fr) var(--bsp-map-panel-size);
  /* Two independent columns. Left ("side"): the cover, the pills and tags, the link buttons, all in
     one area and stacked with margins (--bsp-badges-end is the pills' measured height), so a tall
     title can't push them apart. Right: info, difficulties, description, each in its own row. */
  grid-template-rows: var(--bsp-hero-pad) auto auto auto 1fr var(--bsp-hero-pad) auto;
  grid-template-areas:
    ".      .      .       panel"
    ".      side   info    panel"
    ".      side   picker  panel"
    ".      side   desc    panel"
    ".      side   more    panel"
    ".      .      .       panel"
    "boards boards boards  boards";
  align-items: start;
  /* Tab through it in visual order where supported (the boards are appended after the reviews) */
  reading-flow: grid-rows;

  > .card.colored,
  > .card.colored > .content,
  > .card.colored > .content > .mapinfo,
  > .row.mt-3,
  > .row.mt-3 > [class*="col-"] {
    display: contents;
  }

  /* The status strip becomes a pill; the info list's data is in the hero and panel;
     the tabs go, as the boards and reviews are all shown */
  > .card.colored > .color,
  > .row.mt-3 > .col-lg-4 > .list-group:not(.mapstats),
  > .row.mt-3 > .col-lg-8 > .nav-minimal {
    display: none;
  }

  > :is(.bsp-map-info, .bsp-map-badges, .bsp-map-panel, .bsp-desc-toggle),
  > .card.colored .mapinfo > :is(img.cover, .card-text),
  > .row.mt-3 > .col-lg-4 > .mapstats {
    position: relative;
    z-index: 1;
  }

  /* Backdrop: the cover again, enlarged, blurred and dimmed, behind the hero rows */
  > .bsp-map-backdrop {
    grid-area: 1 / 1 / 7 / -1;
    align-self: stretch;
    position: relative;
    overflow: clip;
    border-radius: var(--bsp-hero-radius);
    background: var(--bsp-panel-bg);

    &::before, &::after {
      content: "";
      position: absolute;
    }

    /* The image keeps the size of the collapsed hero (--bsp-backdrop-size, measured), so it doesn't
       move when "Show more" makes the hero taller: it fades out below that into the grey */
    &::before {
      inset: calc(var(--bsp-banner-blur) * -2) calc(var(--bsp-banner-blur) * -2) auto;
      block-size: calc(var(--bsp-backdrop-size, 100%) + var(--bsp-banner-blur) * 4);
      background: var(--bsp-cover, none) center / cover no-repeat;
      filter: blur(var(--bsp-banner-blur)) saturate(1.15);
    }
    &[style*="--bsp-backdrop-size"]::before {
      block-size: calc(var(--bsp-backdrop-size) + var(--bsp-backdrop-fade) + var(--bsp-banner-blur) * 2);
      mask-image: linear-gradient(to bottom, #000 calc(100% - var(--bsp-backdrop-fade)), transparent);
    }

    &::after {
      inset: 0;
      background: var(--bsp-hero-scrim);
    }
  }

  /* Cover, with the site's play overlay on top of it */
  > .card.colored .mapinfo > img.cover {
    grid-area: side;
    float: none;
    inline-size: 100%;
    block-size: auto;
    aspect-ratio: 1;
    margin: 0;
    border-radius: var(--bsp-card-radius);
    object-fit: cover;
    box-shadow: 0 8px 24px rgb(0 0 0 / .5);
  }

  > .card.colored .mapinfo > .audio-progress {
    grid-area: side;
    inset-block-start: 0;
    inset-inline-start: 0;
    z-index: 2;
    border-radius: var(--bsp-card-radius);
  }

  > .bsp-map-info {
    grid-area: info;
    margin-inline: var(--bsp-hero-gap);
  }

  > .bsp-map-badges {
    grid-area: side;
    display: flex;
    flex-direction: column;
    gap: .375rem;
    margin-block-start: calc(var(--bsp-map-cover-size) + 1rem);
  }

  /* Header: the name text is hidden (the hero has the title); its buttons stay, under the cover */
  > .card.colored > .content > .card-header {
    grid-area: side;
    position: relative;
    z-index: 3;
    margin: calc(var(--bsp-map-cover-size) + 1rem + var(--bsp-badges-end, 0px)) 0 0;
    padding: 0;
    border: 0;
    background: none;
    font-size: 0;

    > .link-buttons {
      margin: 0;
      font-size: 1rem;
    }
  }

  /* Difficulty rows become chips; the site's click handler still picks the leaderboard's difficulty.
     A grid: one column per difficulty (Easy → Expert+), one row per characteristic. Empty tracks
     take no space (no grid gap; the chips carry the spacing). */
  > .row.mt-3 > .col-lg-4 > .mapstats {
    grid-area: picker;
    display: grid;
    grid-template-columns: repeat(5, max-content) minmax(0, 1fr);
    justify-items: start;
    margin: 1rem var(--bsp-hero-gap) 0;
    border-radius: 0;
    reading-flow: grid-rows; /* Tab follows the visual order where supported */

    > .list-group-item {
      --bsp-c: var(--bsp-diff-expert);
      display: inline-flex;
      align-items: center;
      gap: .375rem;
      margin: 0 .375rem .375rem 0;
      padding: .25rem .75rem;
      border: 1px solid color-mix(in srgb, var(--bsp-c) 70%, transparent);
      border-radius: 999px;
      background: var(--bsp-chip-bg);
      font-size: .875rem;
      font-weight: 600;
      line-height: 1.5;
      white-space: nowrap;

      > img.mode {
        margin: 0;
      }

      > .stats {
        display: none;
      }

      &:not(.active):hover {
        background: color-mix(in srgb, var(--bsp-c) 35%, var(--bsp-chip-bg));
        text-decoration: none;
      }

      &.active {
        border-color: var(--bsp-text);
        background: var(--bsp-c);
        box-shadow: 0 0 0 2px color-mix(in srgb, var(--bsp-c) 45%, transparent);
      }

      &:focus-visible {
        outline: 2px solid var(--bsp-text);
        outline-offset: 2px;
      }

      &.stat-green { --bsp-c: var(--bsp-diff-easy); grid-column: 1; }
      &.stat-blue { --bsp-c: var(--bsp-diff-normal); grid-column: 2; }
      &.stat-hard { --bsp-c: var(--bsp-diff-hard); grid-column: 3; }
      &.stat-expert { --bsp-c: var(--bsp-diff-expert); grid-column: 4; }
      &.stat-purple { --bsp-c: var(--bsp-diff-expertPlus); grid-column: 5; }
    }
  }

  > .bsp-map-panel {
    grid-area: panel;
    align-self: stretch;
  }

  /* Description: in the hero, under the difficulties, clamped until "Show more" */
  > .card.colored .mapinfo > .card-text {
    grid-area: desc;
    margin: 1rem var(--bsp-hero-gap) 0;
  }
  &:not([data-bsp-desc-open]) > .card.colored .mapinfo > .card-text > p {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: var(--bsp-desc-lines);
    line-clamp: var(--bsp-desc-lines);
    overflow: hidden;
  }
  > .bsp-desc-toggle {
    grid-area: more;
    justify-self: start;
  }

  > .bsp-boards {
    grid-area: boards;
    margin-block-start: var(--bsp-hero-gap);
  }
}

/* Everything without an area (reviews, playlists) spans the page below */
:where(${SITE.mapLayout}) > *,
:where(${SITE.mapLayout}) > .row.mt-3 > .col-lg-8 > * {
  grid-column: 1 / -1;
}

/* One row per characteristic, in the site's characteristic order */
${chipRows}

/* Below 1200px the panel leaves the hero; below 576px everything stacks */
@media (max-width: 1199.98px) {
  ${SITE.mapLayout} {
    grid-template-columns: var(--bsp-hero-pad) var(--bsp-map-cover-size) minmax(0, 1fr) var(--bsp-hero-pad);
    grid-template-rows: var(--bsp-hero-pad) auto auto auto 1fr var(--bsp-hero-pad) auto auto;
    grid-template-areas:
      ".      .      .       ."
      ".      side   info    ."
      ".      side   picker  ."
      ".      side   desc    ."
      ".      side   more    ."
      ".      .      .       ."
      "panel  panel  panel   panel"
      "boards boards boards  boards";

    > .bsp-map-panel {
      margin-block-start: var(--bsp-hero-gap);
      border-radius: var(--bsp-hero-radius);
    }

    > .card.colored .mapinfo > .card-text {
      margin-inline-end: 0;
    }
  }
}

@media (max-width: 575.98px) {
  ${SITE.mapLayout} {
    --bsp-hero-pad: 1rem;
    grid-template-columns: var(--bsp-hero-pad) minmax(0, 1fr) var(--bsp-hero-pad);
    grid-template-rows: var(--bsp-hero-pad) auto auto auto auto auto auto auto var(--bsp-hero-pad) auto auto;
    grid-template-areas:
      ".      .       ."
      ".      cover   ."
      ".      badges  ."
      ".      actions ."
      ".      info    ."
      ".      picker  ."
      ".      desc    ."
      ".      more    ."
      ".      .       ."
      "panel  panel   panel"
      "boards boards  boards";

    > .bsp-map-backdrop {
      grid-area: 1 / 1 / 10 / -1;
    }

    > .card.colored .mapinfo > :is(img.cover, .audio-progress) {
      grid-area: cover;
    }

    > .card.colored .mapinfo > img.cover {
      inline-size: var(--bsp-map-cover-size);
    }

    > .bsp-map-badges {
      grid-area: badges;
      margin-block-start: 1rem;
    }

    > .card.colored > .content > .card-header {
      grid-area: actions;
      margin-block-start: 1rem;
    }

    > :is(.bsp-map-info, .bsp-desc-toggle, .row.mt-3 > .col-lg-4 > .mapstats),
    > .card.colored .mapinfo > .card-text {
      margin-inline: 0;
    }

    > :is(.bsp-map-badges, .card.colored > .content > .card-header) {
      max-inline-size: var(--bsp-map-cover-size);
    }

    > .bsp-map-info {
      margin-block-start: 1rem;
    }
  }
}

/* While the map is being edited the site's layout is back; hide the script's nodes */
${SITE.mapEditing} > .bsp-map-node {
  display: none;
}

/* Link buttons: round icon buttons under the cover, four to a row. The site folds them into a ⋮
   menu below 992px, and its toggle does nothing at 992px and up, so the toggle goes. */
${SITE.mapLayout} > .card.colored > .content > .card-header .link-buttons {
  .thin-dd {
    display: block;
    margin: 0;
  }

  /* The site's "!" (copy !bsr) button goes too: the hero's !bsr chip does the same */
  .thin-dd > a.dd,
  .thin-dd .dropdown-divider,
  .thin-dd .dd-text,
  .thin-dd > div a:has(> i.fa-exclamation) {
    display: none;
  }

  .thin-dd > div {
    display: grid;
    grid-template-columns: repeat(4, var(--bsp-link-button-size));
    justify-content: space-between;
    gap: .5rem;
    position: static;
    inline-size: auto;
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
    transform: none;
  }

  .thin-dd > div a {
    display: inline-grid;
    place-items: center;
    inline-size: var(--bsp-link-button-size);
    block-size: var(--bsp-link-button-size);
    padding: 0;
    border-radius: 50%;
    background: var(--bsp-chip-bg);
    line-height: 1;

    &:hover {
      background: var(--bsp-control-hover);
    }

    &:focus-visible {
      outline: 2px solid var(--bsp-text);
      outline-offset: 2px;
    }
  }
}

/* Hero text */
.bsp-map-info {
  display: flex;
  flex-direction: column;
  gap: .375rem;
  min-inline-size: 0;
  text-shadow: var(--bsp-text-shadow);

  p {
    margin: 0;
  }
}

.bsp-map-pills {
  display: flex;
  flex-wrap: wrap;
  flex-wrap: balance;
  gap: .375rem;
  text-shadow: none;
}

.bsp-status {
  --bsp-s: var(--bsp-status-ai);
  border-color: var(--bsp-s);
  background: color-mix(in srgb, var(--bsp-s) 22%, rgb(0 0 0 / .4));
  display: inline-flex;
  align-items: center;
  gap: .3rem;
  /* The same size as the tag pills under it */
  padding: .2rem .7rem;
  color: var(--bsp-text);
  letter-spacing: normal;

  &[data-status="ranked"] { --bsp-s: var(--bsp-status-ranked); }
  &[data-status="qualified"] { --bsp-s: var(--bsp-status-qualified); }
  &[data-status="curated"] { --bsp-s: var(--bsp-status-curated); }
  &[data-status="verified"] { --bsp-s: var(--bsp-status-verified); }
}

.bsp-map-title {
  margin: 0;
  font-size: clamp(1.6rem, 1.1rem + 1.4vw, 2.4rem);
  font-weight: 700;
  line-height: 1.15;
  overflow-wrap: anywhere;
  text-wrap: balance;
}

.bsp-map-subtitle {
  color: var(--bsp-muted);
  font-size: .6em;
  font-weight: 600;
}

.bsp-map-artist {
  font-size: 1.2rem;
  font-weight: 600;
}

.bsp-map-name {
  color: var(--bsp-muted);
  font-size: .8125rem;
}

.bsp-map-mappers {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 .3em;
  margin-block-start: .375rem !important;
}

.bsp-map-mapper {
  display: inline-flex;
  align-items: center;
}

.bsp-map-avatar {
  inline-size: 32px;
  block-size: 32px;
  margin-inline-end: .4rem;
  border-radius: 50%;
  object-fit: cover;
  box-shadow: 0 0 0 2px rgb(255 255 255 / .2);
}

.bsp-map-user {
  color: var(--bsp-text);
  font-weight: 700;
}

/* Big collabs: overlapping avatars, then the names, then the "& N others" toggle for the full list */
.bsp-map-stack {
  display: inline-flex;
  align-items: center;
  margin-inline-end: .25rem;

  > * + * {
    margin-inline-start: -10px;
  }

  .bsp-map-avatar {
    display: block;
    margin: 0;
    box-shadow: 0 0 0 2px var(--bsp-profile-card-bg);
  }
}

.bsp-map-stack-more {
  display: inline-grid;
  place-items: center;
  min-inline-size: 32px;
  block-size: 32px;
  padding-inline: .3rem;
  border-radius: 16px;
  background: var(--bsp-panel-bg);
  box-shadow: 0 0 0 2px var(--bsp-profile-card-bg);
  color: var(--bsp-text);
  font-size: .75rem;
  font-weight: 700;
  text-shadow: none;
}

.bsp-map-crew-toggle {
  display: inline-flex;
  align-items: center;
  gap: .3em;
  padding: 0;
  border: 0;
  background: none;
  color: var(--bsp-text);
  font: inherit;
  font-weight: 700;
  text-shadow: inherit;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }

  > i {
    font-size: .75em;
    transition: transform .15s;
  }

  &[aria-expanded="true"] > i {
    transform: rotate(180deg);
  }
}

.bsp-map-credits {
  display: flex;
  flex-direction: column;
  gap: .5rem;
}

.bsp-map-crew {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
  gap: .375rem .75rem;
  max-block-size: 15rem;
  margin: 0;
  padding: .625rem .75rem;
  overflow-y: auto;
  list-style: none;
  border-radius: var(--bsp-field-radius);
  background: rgb(0 0 0 / .45);
  scrollbar-width: thin;
  scrollbar-color: var(--bsp-scrollbar-thumb) transparent;
  font-size: .875rem;

  &[hidden] {
    display: none;
  }

  li {
    display: flex;
    align-items: center;
    gap: .4rem;
    min-inline-size: 0;
  }

  .bsp-map-avatar {
    inline-size: 24px;
    block-size: 24px;
    margin: 0;
    flex: none;
  }

  .bsp-map-user {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.bsp-map-dates {
  color: var(--bsp-muted);
  font-size: .8125rem;

  a {
    color: var(--bsp-text);
  }

  time {
    color: var(--bsp-text);
  }
}

.bsp-muted {
  color: var(--bsp-muted);
}

.bsp-map-chips {
  display: flex;
  flex-wrap: wrap;
  gap: .375rem;
  margin-block-start: .5rem;
  text-shadow: none;
}

.bsp-chip {
  display: inline-flex;
  align-items: center;
  gap: .4rem;
  padding: .25rem .7rem;
  border: 1px solid rgb(255 255 255 / .12);
  border-radius: 999px;
  background: var(--bsp-chip-bg);
  color: var(--bsp-text);
  font: inherit;
  font-size: .8125rem;
  font-variant-numeric: tabular-nums;

  > i {
    color: var(--bsp-muted);
  }
}

.bsp-chip-button {
  cursor: pointer;

  &:hover {
    background: var(--bsp-control-hover);
  }

  &:focus-visible {
    outline: 2px solid var(--bsp-text);
    outline-offset: 2px;
  }
}

/* Selected difficulty panel */
.bsp-map-panel {
  display: flex;
  flex-direction: column;
  gap: 1rem;
  padding: 1.25rem;
  border-start-end-radius: var(--bsp-hero-radius);
  border-end-end-radius: var(--bsp-hero-radius);
  background: var(--bsp-glass-bg);
  -webkit-backdrop-filter: var(--bsp-header-blur);
  backdrop-filter: var(--bsp-header-blur);

  h2, p {
    margin: 0;
  }
}

.bsp-panel-head {
  display: flex;
  flex-direction: column;
  gap: .375rem;
}

.bsp-panel-diff {
  display: flex;
  align-items: center;
  gap: .5rem;
  font-size: 1.25rem;
  font-weight: 700;

  .bsp-swatch {
    inline-size: .75rem;
    block-size: .75rem;
  }

  .bsp-muted {
    font-size: .875rem;
    font-weight: 600;
  }
}

/* A custom difficulty label takes the difficulty's place; long ones wrap */
.bsp-panel-label {
  min-inline-size: 0;
  overflow-wrap: anywhere;
}

.bsp-panel-stars {
  display: flex;
  flex-wrap: wrap;
  gap: .375rem;
}

.bsp-star {
  padding: .125rem .5rem;
  border-radius: 999px;
  background: color-mix(in srgb, var(--bsp-star-color) 18%, transparent);
  color: var(--bsp-star-color);
  font-size: .8125rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.bsp-meters {
  display: grid;
  gap: .5rem;
  margin: 0;
}

.bsp-meter {
  display: grid;
  grid-template-columns: 4.75rem minmax(0, 1fr) 4.5rem;
  align-items: center;
  gap: .75rem;
  font-size: .8125rem;

  dt {
    color: var(--bsp-muted);
    font-weight: 600;
  }

  dd {
    margin: 0;
  }
}

.bsp-meter-bar {
  block-size: 6px;
  overflow: clip;
  border-radius: 3px;
  background: rgb(255 255 255 / .12);

  > span {
    display: block;
    block-size: 100%;
    inline-size: calc(var(--bsp-fill, 0) * 100%);
    border-radius: inherit;
    background: var(--bsp-text);
    /* Colour-coded by how full it is: green (low) through yellow and orange to red (the top of the scale) */
    background: oklch(.76 .16 calc(145 - var(--bsp-fill, 0) * 120));
  }
}

.bsp-meter-value {
  font-weight: 700;
  text-align: end;
  font-variant-numeric: tabular-nums;
}

/* Two rows of three: Notes / Bombs / Walls, Length / JD / RT */
.bsp-panel-tiles {
  grid-template-columns: repeat(3, minmax(0, 1fr));

  .bsp-tile {
    padding: .5rem .625rem;
  }

  abbr[title] {
    text-decoration: underline dotted;
    text-underline-offset: 2px;
    cursor: help;
  }

  dd {
    font-size: 1.05rem;
  }
}

.bsp-panel-parity {
  font-size: .8125rem;
}

.bsp-panel-extras {
  display: flex;
  flex-wrap: wrap;
  gap: .375rem;
}

/* Description (in the hero) */
${SITE.mapLayout} > .card.colored .mapinfo > .card-text {
  text-shadow: var(--bsp-text-shadow);

  &::before {
    content: "Description";
    display: block;
    margin-block-end: .5rem;
    color: var(--bsp-muted);
    font-size: .6875rem;
    font-weight: 600;
    letter-spacing: .05em;
    text-transform: uppercase;
  }

  > p {
    margin: 0;
    line-height: 1.55;
  }

  &:has(> p.text-break:empty) {
    display: none;
  }
}

${SITE.mapLayout} > .bsp-desc-toggle {
  margin: .375rem var(--bsp-hero-gap) 0;
}

/* Tags: hero pills tinted by tag type, each a tag search */
.bsp-map-tags {
  display: flex;
  flex-wrap: wrap;
  flex-wrap: balance;
  gap: .375rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.bsp-map-tag {
  --bsp-c: #444;
  display: inline-block;
  padding: .2rem .7rem;
  border: 1px solid color-mix(in srgb, var(--bsp-c) 60%, transparent);
  border-radius: 999px;
  background: color-mix(in srgb, var(--bsp-c) 22%, var(--bsp-chip-bg));
  color: color-mix(in srgb, var(--bsp-c) 30%, #fff);
  font-size: .75rem;
  font-weight: 600;
  text-decoration: none;

  &:hover {
    background: color-mix(in srgb, var(--bsp-c) 40%, var(--bsp-chip-bg));
    color: var(--bsp-text);
    text-decoration: none;
  }

  &:focus-visible {
    outline: 2px solid var(--bsp-text);
    outline-offset: 2px;
  }
}

/* "!bsr key" copy chip, with its status bubble (the live region, outside the button) */
.bsp-copy {
  position: relative;
  display: inline-flex;

  code {
    color: inherit;
    font-size: .8125rem;
  }
}
.bsp-copy-tip {
  position: absolute;
  inset-block-end: calc(100% + .375rem);
  inset-inline-start: 50%;
  translate: -50% 0;
  padding: .125rem .5rem;
  border-radius: .375rem;
  background: var(--bsp-text);
  color: var(--bsp-pill-text-dark);
  font-size: .75rem;
  font-weight: 600;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;

  &:not(:empty) {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: no-preference) {
  .bsp-copy-tip {
    transition: opacity .15s;
  }
}

/* The site's relative times: "Aug 18, 2026 (3 months ago)" */
time[data-bsp-date]::before {
  content: attr(data-bsp-date) " (";
}
time[data-bsp-date]::after {
  content: ")";
}

/* Leaderboards side by side, then the reviews */
.bsp-boards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--bsp-hero-gap);
}
.bsp-board-title {
  display: flex;
  align-items: center;
  gap: .5rem;
  margin-block: 0 .625rem;
  font-size: 1rem;
  font-weight: 700;

  a {
    color: inherit;
  }
}
.bsp-board-status td {
  padding-block: 1.25rem;
  color: var(--bsp-muted);
  text-align: center;
}
${SITE.mapLayout} > .row.mt-3 > .col-lg-8 > .reviews {
  margin-block-start: var(--bsp-hero-gap);
  scroll-margin-block-start: calc(var(--bsp-nav-block-size, 56px) + var(--bsp-content-gap));

  &::before {
    content: "Reviews";
    display: block;
    margin-block-end: .625rem;
    font-size: 1rem;
    font-weight: 700;
  }
}

/* ---- New review form: the site's card, sentiment buttons, comment box and counter ----
 * Only class and state hooks React already sets are used: btn-<colour> marks the chosen
 * sentiment, btn-outline-<colour> the others; badge-danger marks a nearly full comment. */
.reviews > .card:has(> .card-body > .s-pick) {
  margin-block-end: 1rem !important; /* .mb-2 is !important */
  border: 1px solid var(--bsp-header-border);
  border-radius: var(--bsp-hero-radius);
  background: var(--bsp-profile-card-bg);

  > .card-body {
    display: flex;
    flex-direction: column;
    gap: .75rem;
    padding: var(--bsp-filter-pad);
  }

  /* "Comment (required)" with its info button and guidance popup */
  p.my-2 {
    position: relative;
    display: flex;
    align-items: center;
    gap: .375rem;
    margin: .25rem 0 0 !important; /* .my-2 is !important */
    color: var(--bsp-label-color);
    font-size: .75rem;
    font-weight: 600;
    letter-spacing: .05em;
    text-transform: uppercase;

    > .fa-button {
      margin: 0 !important; /* .ms-1 is !important */
      color: var(--bsp-label-color);
      font-size: .875rem;

      &:hover {
        color: var(--bsp-text);
      }

      &:focus-visible {
        outline: 2px solid var(--bsp-text);
        outline-offset: 2px;
        border-radius: 50%;
      }
    }

    > .tooltip {
      position: absolute;
      inset-block-start: calc(100% + .375rem);
      inset-inline-start: 0;
      opacity: 1;
      text-transform: none;
      letter-spacing: normal;
    }
    > .tooltip > .tooltip-arrow {
      display: none;
    }
    > .tooltip > .tooltip-inner {
      max-inline-size: 26rem;
      padding: .625rem .875rem;
      border: 1px solid var(--bsp-input-border);
      border-radius: 10px;
      background: var(--bsp-header-bg-solid);
      box-shadow: 0 8px 24px rgb(0 0 0 / .5);
      color: var(--bsp-text);
      font-size: .8125rem;
      font-weight: 400;
      line-height: 1.5;
      text-align: start;

      a {
        color: var(--bsp-accent-edge);
      }
    }
  }

  /* Comment box: dark, rounded, grows by hand only */
  textarea.form-control {
    min-block-size: 8rem;
    padding: .75rem 1rem 1.75rem;
  }

  /* Character counter, inside the box's bottom corner (left of the resize grip). The negative top
     margin lifts it into the box (the .75rem gap, .5rem inset, its 1rem line); the bottom margin
     gives the inset back, so the button row still starts a full gap below the box. */
  #count_message {
    align-self: flex-end;
    float: none;
    margin: -2.25rem 1.5rem .5rem 0;
  }

  /* Leave Review */
  .card-body > .d-flex {
    margin: 0 !important; /* .mt-1 is !important */

    > .btn {
      padding: .5rem 1.5rem;
      border-radius: 999px;
      font-weight: 600;
    }
  }
}

/* Sentiment picker (new review and editing one): three pill buttons with a radio-style dot */
.reviews .s-pick {
  display: flex;
  flex-wrap: wrap;
  gap: .5rem;

  > .btn {
    --bsp-c: var(--bsp-up-color);
    display: inline-flex;
    align-items: center;
    gap: .5rem;
    padding: .4rem .95rem;
    border: 1px solid color-mix(in srgb, var(--bsp-c) 45%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--bsp-c) 8%, transparent);
    color: color-mix(in srgb, var(--bsp-c) 55%, #fff);
    font-size: .875rem;
    font-weight: 600;
    box-shadow: none;

    &::before {
      content: "";
      flex: none;
      inline-size: .75rem;
      block-size: .75rem;
      border: 2px solid currentColor;
      border-radius: 50%;
    }

    &:hover {
      background: color-mix(in srgb, var(--bsp-c) 18%, transparent);
      color: var(--bsp-text);
    }

    &:focus-visible {
      outline: 2px solid var(--bsp-text);
      outline-offset: 2px;
    }
  }
  > .btn:is(.btn-warning, .btn-outline-warning) { --bsp-c: var(--bsp-status-ranked); }
  > .btn:is(.btn-danger-light, .btn-outline-danger-light) { --bsp-c: var(--bsp-down-color); }

  /* The chosen one: filled, with a filled dot */
  > .btn:is(.btn-success, .btn-warning, .btn-danger-light) {
    border-color: var(--bsp-c);
    background: color-mix(in srgb, var(--bsp-c) 28%, transparent);
    color: var(--bsp-text);

    &::before {
      border-color: var(--bsp-c);
      background: radial-gradient(circle, var(--bsp-c) 45%, transparent 50%);
    }
  }
}

@media (forced-colors: active) {
  .reviews .s-pick > .btn:is(.btn-success, .btn-warning, .btn-danger-light) {
    forced-color-adjust: none;
    background: Highlight;
    color: HighlightText;
  }
}

/* ---- Review list: each review a card, sentiment as a tinted badge, replies as a thread ----
 * Heights stay close to the site's (its infinite scroll estimates 116px a row). */
.reviews .review-card {
  margin-block-end: .625rem;
  overflow: visible;

  &.loading {
    min-block-size: 6rem;
    border: 0;
    border-radius: 12px;
    background: var(--bsp-profile-card-bg);
  }

  > .main {
    gap: .875rem;
    padding: 1rem 1.25rem;
    border: 1px solid var(--bsp-header-border);
    border-radius: 12px;
    background: var(--bsp-profile-card-bg);

    &.border-secondary {
      border-color: var(--bsp-accent-edge) !important; /* .border-secondary is !important */
    }
  }

  /* Sentiment (heart, broken heart, outlined heart) in a tinted circle */
  .main > i.sentiment {
    display: grid;
    place-items: center;
    flex: none;
    inline-size: 2.25rem;
    block-size: 2.25rem;
    margin: 0 !important; /* .me-2 is !important */
    padding: 0;
    border-radius: 50%;
    background: color-mix(in srgb, currentColor 16%, transparent);
    font-size: 1rem !important; /* .fs-4 is !important */
  }
  .main > i.sentiment.text-success { color: var(--bsp-up-color) !important; }
  .main > i.sentiment.text-danger { color: var(--bsp-down-color) !important; }
  .main > i.sentiment.text-warning { color: var(--bsp-status-ranked) !important; }

  /* Reviewer: avatar, name, date */
  .review-header {
    gap: .625rem;
    margin-block-end: .375rem;
    min-block-size: 2.25rem;
  }
  .owner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0 .3em;
    min-inline-size: 0;
    color: var(--bsp-muted);
    font-size: .8125rem;

    img {
      inline-size: 1.75rem;
      block-size: 1.75rem;
      margin: 0 .25rem 0 0;
      object-fit: cover;
      box-shadow: 0 0 0 2px rgb(255 255 255 / .12);
    }

    > a:first-of-type {
      color: var(--bsp-text);
      font-size: .9375rem;
      font-weight: 700;
    }

    time {
      font-size: .8125rem;
    }
  }

  .review-header > .badge-success {
    padding: .2rem .7rem;
    border: 1px solid var(--bsp-status-curated);
    border-radius: 999px;
    background: color-mix(in srgb, var(--bsp-status-curated) 22%, transparent);
    color: var(--bsp-text);
    font-size: .75rem;
    font-weight: 600;
  }

  /* Flag / edit / delete / feature: round icon buttons */
  .options {
    gap: .25rem;
    padding: 0;
    background: none;

    a {
      display: inline-grid;
      place-items: center;
      inline-size: 2rem;
      block-size: 2rem;
      padding: 0;
      border-radius: 50%;
      background: var(--bsp-chip-bg);

      &:hover {
        background: var(--bsp-control-hover);
      }

      &:focus-visible {
        outline: 2px solid var(--bsp-text);
        outline-offset: 2px;
      }
    }
  }
  /* Keyboard users still reach a reply's options (the site shows them on hover only) */
  .replies .reply:focus-within .options {
    opacity: revert;
  }

  .review-body {
    line-height: 1.6;
    overflow-wrap: anywhere;

    > .mt-2:first-child,
    > p:first-child {
      margin-block-start: 0 !important; /* .mt-2 is !important */
    }
  }

  /* Replies: a thread line, each reply under its author */
  .replies {
    margin-block-start: .75rem;
    padding-inline-start: 1rem;
    border-inline-start: 2px solid var(--bsp-input-border);

    .reply {
      padding-block: .375rem .5rem;
    }
    .reply .content {
      margin-inline-start: 2.05rem; /* under the name, past the avatar */
    }
  }
  /* Each review is its own card, so the site's divider between them goes */
  &:not(:last-child, .loading) .replies::after {
    display: none;
  }

  /* Reply box */
  .reply-input {
    gap: .5rem;
    margin-block-start: .75rem;

    textarea {
      border: 1px solid var(--bsp-input-border);
      border-radius: 10px;
      background: var(--bsp-input-bg);
      color: var(--bsp-text);
      color-scheme: dark;
    }
    textarea:not(:focus) {
      border-color: var(--bsp-header-border);
      background: transparent;
    }
    textarea:focus {
      border-color: var(--bsp-accent-edge);
      background: var(--bsp-input-bg);
      color: var(--bsp-text);
    }
    .btn {
      border-radius: 999px;
      font-weight: 600;
    }
  }

  .review-body .s-pick {
    margin-block-end: .5rem;
  }
}
@media (max-width: 991.98px) {
  .bsp-boards {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* Leaderboard */
${SITE.mapLayout} .scores {
  overflow: clip;
  border-radius: var(--bsp-hero-radius);
  background: var(--bsp-profile-card-bg);

  table {
    margin: 0;
    font-variant-numeric: tabular-nums;
  }

  :is(th, td) {
    padding-block: .625rem;
    border-color: var(--bsp-header-border);
  }

  thead th {
    color: var(--bsp-muted);
    font-size: .6875rem;
    font-weight: 600;
    letter-spacing: .05em;
    text-transform: uppercase;
  }

  /* Rows have six cells; the header's seventh is the scrollbar's width, so the columns line up */
  thead th:nth-child(7) {
    inline-size: var(--bsp-scrollbar, 17px);
    padding-inline: 0;
  }

  /* The player name takes the free space; long ones get an ellipsis (full name on hover) */
  :is(th, td):nth-child(2) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  tbody tr:hover > * {
    --bs-table-accent-bg: var(--bsp-control-hover);
  }
}

`;
  }

  function injectStyles(css) {
    if (typeof GM_addStyle === 'function') {
      GM_addStyle(css);
    } else {
      document.head.append(h('style', {}, css));
    }
  }

  /* ------------------------------------------------------------------ *
   * Start-up
   * ------------------------------------------------------------------ */
  function init() {
    injectStyles(buildStyles());

    const nav = document.querySelector(SITE.nav);
    if (nav) {
      nav.append(buildFilterBar());
      const wide = matchMedia('(min-width: 992px)'); // Bootstrap's navbar-expand-lg breakpoint
      placeSearch(wide.matches);
      wide.addEventListener('change', (event) => placeSearch(event.matches));
      installSearchShortcut();
      new ResizeObserver(([entry]) => {
        const size = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.offsetHeight;
        document.documentElement.style.setProperty('--bsp-nav-block-size', `${size}px`);
      }).observe(nav);
    }

    installFilterChipKeys();
    installMapperDateClicks();
    installFilterWindowDismissal();
    sync();
    globalThis.navigation?.addEventListener?.('currententrychange', sync);
    addEventListener('popstate', sync);
    observePage();
  }

  init();
})();
