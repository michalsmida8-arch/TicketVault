// "Zalistování" — prepared listings for unsold tickets (1.17).
// Rule: Premier League → StubHub via SalesPro, everything else → Viagogo via
// inv.viagogo. TicketVault finds the event on the marketplace, shows the market
// price, and pre-fills the listing form inside the embedded panel. The USER
// reviews and clicks Save/Uložit — this module never submits a listing.
// After the save, a hook inside the panel reports the new listing id back and the
// ticket becomes status=listed with externalIds.{stubhub,viagogo}ListingId.
// Also: a comparison of Viagogo's own event list with the inventory.
// Relies on app.js globals: state, $, switchView, ensureMarketplaceLoaded, toast,
// escapeHtml, formatMoney, refreshDb, openListModal; icons.js: icon, fmtDateCz.
(function () {
  const DAY = 86400000;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const PANEL = { Stubhub: 'salespro', Viagogo: 'invviagogo' };
  const PLATFORM_LABEL = { Stubhub: 'StubHub', Viagogo: 'Viagogo', Seatiks: 'Seatiks', SyncSeats: 'SyncSeats' };
  // Seatiks (1.20): listed straight through the Seller API (no panel form), one listing → ~20 marketplaces.
  const ST_TYPES = [['Mobile Link/PKPASS', 'Odkaz / Wallet (SeatLabs)'], ['External Transfer', 'Převod v aplikaci klubu'], ['E-ticket', 'E-ticket (PDF)'], ['Mobile Screenshot', 'Screenshot'], ['Paper', 'Papírové']];
  // SyncSeats (1.23): Seller API too, 17 marketplaces; always saved as a DRAFT, Michal publishes in SyncSeats.
  const SS_TYPES = [['mobile', 'Odkaz / Wallet / QR (SeatLabs)'], ['mobile_transfer', 'Převod v aplikaci klubu'], ['eticket', 'E-ticket (PDF)']];
  const SH_TYPES = [['EXT_MOBILE', 'Mobilní převod'], ['MOBILE', 'Mobilní'], ['PAPER', 'Poštou'], ['SEASON_CARD', 'Sezónní karta']];
  const VG_TYPES = [['TicketMasterMobile', 'Mobile Ticket Transfer'], ['ETicket', 'E-Tickets (PDF)'], ['ETicketUrl', 'Mobile Tickets (odkaz)']];
  const ui = { filter: 'all', search: {}, busy: {}, compare: null, wired: false };

  const isWeb = () => document.documentElement.classList.contains('web-mode');
  const st = t => String(t.status || 'available').trim().toLowerCase();
  const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const isoDay = d => d.toLocaleDateString('sv-SE');
  function dayOf(iso) { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; }
  function daysTo(iso) { const d = dayOf(iso); if (!d) return null; const t = new Date(); t.setHours(0, 0, 0, 0); return Math.round((d - t) / DAY); }
  const shift = (iso, n) => isoDay(new Date(dayOf(iso).getTime() + n * DAY));
  const usDate = iso => { const [y, m, d] = iso.split('-'); return `${m}/${d}/${y}`; };

  // ---------- which marketplace ----------------------------------------------------
  // Premier League = the ticket's event matches a PL fixture (both teams, ±1 day) or
  // the name says so. Fixtures come from the same backend feed as the PL page.
  const TEAM_ALIASES = { 'manchester united': ['man utd', 'man united', 'manchester united'], 'manchester city': ['man city', 'manchester city'],
    'wolverhampton wanderers': ['wolves', 'wolverhampton'], 'tottenham hotspur': ['tottenham', 'spurs'], 'brighton hove albion': ['brighton'],
    'west ham united': ['west ham'], 'aston villa': ['aston villa', 'villa'], 'crystal palace': ['crystal palace', 'palace'],
    'nottingham forest': ['nottingham forest', 'forest'], 'newcastle united': ['newcastle'], 'leeds united': ['leeds'], 'afc bournemouth': ['bournemouth'] };
  function teamKeys(team) {
    const n = norm(team).replace(/\b(fc|afc)\b/g, '').replace(/\s+/g, ' ').trim();
    for (const [k, v] of Object.entries(TEAM_ALIASES)) if (n === k || norm(k).includes(n) || n.includes(k)) return v;
    return [n.split(' ')[0]];
  }
  const hasTeam = (name, team) => teamKeys(team).some(k => (' ' + name + ' ').includes(' ' + k + ' '));
  let plLoading = null;
  function loadPL() {
    if (state.pl && state.pl.loaded) return Promise.resolve();
    if (!plLoading && window.api && window.api.fetchPLFixtures) {
      plLoading = window.api.fetchPLFixtures(false).then(d => {
        if (d && Array.isArray(d.fixtures)) {
          if (!state.pl) state.pl = { fixtures: [], teams: [], selectedTeams: [], round: '', search: '', loaded: false, loading: false, _wired: false };
          Object.assign(state.pl, { fixtures: d.fixtures, teams: d.teams || [], loaded: true });
        }
      }).catch(() => {});
    }
    return plLoading || Promise.resolve();
  }
  function plFixtureFor(t) {
    const fx = (state.pl && state.pl.fixtures) || [];
    const name = norm(t.eventName), d = dayOf(t.eventDate);
    return fx.find(f => {
      // A team pair meets at one ground once a season, so a few days' tolerance is
      // safe and survives TV re-scheduling (e.g. 17. 10. moved to 19. 10.).
      const fd = dayOf(String(f.date || f.start || '').slice(0, 10));
      if (d && fd && Math.abs(fd - d) > 5 * DAY) return false;
      return hasTeam(name, f.home) && hasTeam(name, f.away);
    }) || null;
  }
  function isPremierLeague(t) {
    if (/premier league/i.test((t.eventName || '') + ' ' + (t.notes || ''))) return true;
    return (t.category === 'football' || !t.category) && !!plFixtureFor(t);
  }
  const defaultPlatform = t => isPremierLeague(t) ? 'Stubhub' : 'Viagogo';
  // The rule decides unless the user picked a marketplace by hand for this ticket.
  const platformOf = t => (t.listing && t.listing.platformManual && t.listing.platform) || defaultPlatform(t);

  function candidates() {
    const all = (state.db && state.db.tickets) || [];
    return all.filter(t => st(t) === 'available' && (daysTo(t.eventDate) ?? 0) >= 0)
      .sort((a, b) => String(a.eventDate || '9').localeCompare(String(b.eventDate || '9')));
  }
  const waiting = () => ((state.db && state.db.tickets) || []).filter(t => st(t) === 'available' && t.listing && t.listing.status === 'prefilled');

  // ---------- talking to the embedded panels ---------------------------------------
  async function panel(name) {
    if (isWeb()) throw new Error('Zalistování funguje jen v desktopové aplikaci.');
    if (typeof ensureMarketplaceLoaded === 'function') ensureMarketplaceLoaded(name);
    const wv = document.getElementById('webview-' + name);
    if (!wv) throw new Error('Panel ' + name + ' nenalezen');
    for (let i = 0; i < 60; i++) {
      try { if (wv.getURL() && !wv.isLoading()) return wv; } catch (_) { /* not attached yet */ }
      await sleep(500);
    }
    throw new Error('Panel ' + name + ' se nenačetl');
  }
  async function inPanel(name, fn, arg) {
    const wv = await panel(name);
    return wv.executeJavaScript(`(${fn.toString()})(${JSON.stringify(arg === undefined ? null : arg)})`, true);
  }

  // Page functions — serialized and run INSIDE the marketplace page. Keep them
  // self-contained (no closures over this module).
  async function pageStubhubSearch(q) {
    const tok = localStorage.token;
    if (!tok) return { error: 'login' };
    const url = '/api/poslite/search/suggestion?searchTerm=' + encodeURIComponent(q.term) + '&entityList=event&startDate=' + q.from + '&endDate=' + q.to + '&eventRows=10';
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
    if (r.status === 401 || r.status === 403) return { error: 'login' };
    if (!r.ok) return { error: 'HTTP ' + r.status };
    const j = await r.json();
    return { events: (j.events || []).map(e => ({ id: String(e.id), name: e.name, date: e.eventDateTime, venue: e.venue && e.venue.name,
      city: e.venue && e.venue.address && e.venue.address.locality, minPrice: e.minPrice && e.minPrice.price, minListPrice: e.minListPrice && e.minListPrice.price,
      currency: e.minPrice && e.minPrice.currencySymbol, total: e.totalListings, raw: e })) };
  }
  function pageViagogoSearch(q) {
    if (!window.$ || !window.VGPage) return { error: 'login' };
    return new Promise(res => {
      $.post('/Listings/EventSearch', { SearchPhrase: q.term, DateFrom: q.from, DateTo: q.to })
        .done(d => res({ events: ((d && d.Events) || []).map(e => ({ id: e.EventLink, name: e.EventName, date: e.EventDateVal, venue: e.VenueName, city: e.VenueCity })) }))
        .fail(x => res({ error: x.status === 401 || x.status === 302 ? 'login' : 'HTTP ' + x.status }));
    });
  }
  // Competitor listings for one Viagogo event (the "Market data" dialog of inv.viagogo).
  // The dialog HTML carries them as `var marketGridData = [...]`.
  async function pageViagogoMarket(q) {
    const r = await fetch('/Listings/MarketDataV3', { method: 'POST', credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
      body: 'eventId=' + encodeURIComponent(q.eventId) + '&latestServerStamp=0' });
    if (!r.ok) return { error: 'HTTP ' + r.status };
    const html = await r.text();
    const m = html.match(/var marketGridData = (\[[\s\S]*?\]);\s*\n/);
    if (!m) return { error: /login|sign in/i.test(html) ? 'login' : 'bez dat o trhu' };
    const rows = JSON.parse(m[1]).filter(x => !x.IsOwned && x.WebsitePriceVal > 0);
    return { listings: rows.map(x => ({ section: String(x.Section || ''), row: String(x.Row || ''), qty: x.Quantity, price: x.WebsitePriceVal, cls: x.TicketClass || '' })) };
  }

  function pageViagogoEvents() {
    if (!window.$ || !window.VGPage) return { error: 'login' };
    return new Promise(res => {
      $.post(VGPage.writeUrl('/Listings/GetListingEvents'), {})
        .done(d => res({ events: ((d && d.Events) || []).map(e => ({ id: e.EventId, link: e.EventLink, name: e.EventName, date: (e.EventDateTimeDisplay || ''),
          ms: Number(String(e.EventDateTime || '').replace(/\D/g, '')) || null, venue: e.VenueName, city: e.VenueCity,
          available: e.AvailableTickets, sold: e.TicketsSoldToDate, pending: e.SoldTicketsYetToBeFulfilled })) }))
        .fail(x => res({ error: 'HTTP ' + x.status }));
    });
  }

  // Opens SalesPro's "Přidat nabídku" form for one event and fills it through the
  // Vue components (same path the UI takes). Never calls save.
  async function pageStubhubPrefill(p) {
    // MessageChannel ticks are not throttled in a hidden/minimised window, timers are.
    const sleep = ms => new Promise(res => { const end = Date.now() + ms, ch = new MessageChannel(); ch.port1.onmessage = () => (Date.now() >= end ? res() : ch.port2.postMessage(0)); ch.port2.postMessage(0); });
    const tag = vm => vm.$options.name || vm.$options._componentTag;
    const anyVm = [...document.querySelectorAll('*')].find(e => e.__vue__ && e.__vue__.$bus);
    if (!anyVm) return { error: 'SalesPro není načtené (přihlas se v panelu)' };
    const bus = anyVm.__vue__.$bus;
    if (!window.__tvHooked) {
      window.__tvHooked = true;
      bus.$on('listingCreated', (op, flag, listingId) => { if (window.__tvPending) window.__tvSaved = Object.assign({}, window.__tvPending, { listingId: String(listingId || '') }); });
    }
    window.__tvPending = { ticketId: p.ticketId, eventId: p.event.id };
    if (!/#\/inventory/.test(location.hash)) { location.hash = '#/inventory'; await sleep(1500); }
    const openDlg = () => [...document.querySelectorAll('.dialog--active')].find(x => /Přidat nabídku/.test(x.innerText) && x.querySelector('input'));
    const old = openDlg();
    if (old) { const c = [...old.querySelectorAll('button')].find(b => /Zrušit/.test(b.innerText)); if (c) c.click(); await sleep(800); }
    // EditListingDialog (child of the Inventory page) owns the add flow: switchToAddMode
    // shows it, bulkEventsSelected with one event = "addListing" mode → listingCreated(id).
    let ed = null;
    for (let i = 0; i < 20 && !ed; i++) {
      const inv = [...document.querySelectorAll('*')].filter(e => e.__vue__).map(e => { let v = e.__vue__; while (v && tag(v) !== 'Inventory') v = v.$parent; return v; }).find(Boolean);
      ed = inv && inv.$children.find(c => tag(c) === 'EditListingDialog');
      if (!ed) await sleep(300);
    }
    if (!ed) return { error: 'V SalesPro otevři stránku Nabídky' };
    ed.switchToAddMode();
    await sleep(300);
    ed.bulkEventsSelected([p.event.raw]);
    // The form mounts in stages (listing object → sections over XHR → combos initialise),
    // so collect the components fresh, fill, then verify against ed.listing and repeat.
    const collect = () => {
      const dlg = openDlg(), vms = {};
      if (dlg) dlg.querySelectorAll('*').forEach(e => { let el = e; while (el && !el.__vue__) el = el.parentElement; let vm = el && el.__vue__; while (vm) { const t = tag(vm); if (t && !vms[t]) vms[t] = vm; vm = vm.$parent; } });
      return vms;
    };
    let vms = {};
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      vms = collect();
      const sc = vms.SectionRowSeatCombo;
      if (sc && sc.sections && sc.sections.length && !sc.loadingSections && ed.listing && ed.listing.event && String(ed.listing.event.id) === String(p.event.id)) break;
    }
    if (!vms.SectionRowSeatCombo) return { error: 'Formulář SalesPro se neotevřel' };
    await sleep(600);
    const notes = [];
    const n = v => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const want = n(p.section), num = (want.match(/\d+[a-z]?/) || [])[0];
    const pickSection = sc => {
      const secs = sc.sections.filter(x => !x.isZone);
      let sec = secs.find(x => n(x.name) === want);
      if (!sec && num) {
        let hits = secs.filter(x => (n(x.name).match(/(\d+[a-z]?)$/) || [])[1] === num);
        // "126 Upper Tier" → "Shortside Upper 126", not "VIP Executive Box 126" (Arsenal v Ipswich, 29. 12.)
        const vip = /\b(vip|box|boxes|hospitality|lounge|club|suite|executive|diamond)\b/;
        if (hits.length > 1 && !vip.test(want)) hits = hits.filter(x => !vip.test(n(x.name)));
        if (hits.length > 1) { const tier = (want.match(/\b(upper|lower|middle|central)\b/g) || []); const t = hits.filter(x => tier.every(w => n(x.name).includes(w))); if (t.length) hits = t; }
        if (hits.length === 1) sec = hits[0];
      }
      return sec || null;
    };
    // Setting the same value twice does not fire Vue's watcher, so clear first.
    const put = async (vm, key, val) => { if (!vm) return; if (JSON.stringify(vm[key]) === JSON.stringify(val)) { vm[key] = null; await sleep(60); } vm[key] = val; await sleep(150); };
    let cur = p.currency, sec = null;
    // p.fx = TicketVault exchange rates (1 EUR = X units). Unknown rate → null (leave the field empty).
    const toCcy = (amount, from, to) => {
      const a = Number(amount);
      if (!a) return null;
      const fx = p.fx || {};
      const v = !from || from === to ? a : (fx[from] && fx[to] ? a / fx[from] * fx[to] : null);
      return v ? Math.round(v * 100) / 100 : null;
    };
    for (let round = 0; round < 3; round++) {
      vms = collect();
      const sc = vms.SectionRowSeatCombo, L = ed.listing || {};
      sec = pickSection(sc);
      if (L.quantity !== p.quantity) await put(sc, 'quantity', p.quantity);
      if (sec && L.section !== sec.name) await put(sc, 'section', sec);
      if (p.row && String(L.row || '') !== String(p.row)) await put(sc, 'row', String(p.row));
      if (p.lowSeat && String(L.lowSeat || '') !== String(p.lowSeat)) await put(sc, 'lowSeat', String(p.lowSeat));
      if (p.ticketType && L.ticketType !== p.ticketType) await put(vms.FulfillmentCombo, 'ticketType', p.ticketType);
      const sell = vms['PriceCombo-Sell-Face'];
      cur = (sell && sell.sellPrice && sell.sellPrice.currencySymbol) || cur;
      if (p.price && (!L.sellPrice || Number(L.sellPrice.price) !== Number(p.price))) await put(sell, 'sellPrice', { price: Number(p.price), currencySymbol: cur });
      // Purchase price per ticket from TicketVault → "Původní zaplacená částka" and "Nominální hodnota"
      // (facePrice, required for UK events), converted into the field's currency.
      const paid = toCcy(p.purchasePrice, p.purchaseCurrency, cur);
      if (paid && (!L.purchasePrice || !L.purchasePrice.price)) {
        await put(vms['PriceCombo-Purchase-Payout'], 'purchasePrice', { price: paid, currencySymbol: cur });
      }
      const faceCcy = (sell && sell.facePrice && sell.facePrice.currencySymbol) || cur;
      const face = toCcy(p.purchasePrice, p.purchaseCurrency, faceCcy);
      if (face && sell && !(sell.facePrice && Number(sell.facePrice.price))) {
        await put(sell, 'facePrice', { price: face, currencySymbol: faceCcy });
      }
      await sleep(900);
      const M = ed.listing || {};
      const okAll = M.quantity === p.quantity && (!sec || M.section === sec.name) && (!p.row || String(M.row) === String(p.row)) &&
        (!p.ticketType || M.ticketType === p.ticketType) && (!p.price || (M.sellPrice && Number(M.sellPrice.price) === Number(p.price)));
      if (okAll) break;
    }
    if (!sec && p.section) notes.push('sekci „' + p.section + '“ vyber ručně');
    const L = ed.listing || {};
    if (L.quantity !== p.quantity) notes.push('zkontroluj počet');
    return { ok: true, notes, section: L.section, payout: L.payoutPrice && L.payoutPrice.price, currency: cur };
  }

  // Opens inv.viagogo's New Listing modal at the chosen ticket type and fills it.
  // Never clicks Save; a wrapper around VGPage.post reports the id once the user saves.
  async function pageViagogoPrefill(p) {
    const sleep = ms => new Promise(res => { const end = Date.now() + ms, ch = new MessageChannel(); ch.port1.onmessage = () => (Date.now() >= end ? res() : ch.port2.postMessage(0)); ch.port2.postMessage(0); });
    if (!window.$ || !window.VGPage || !$.modal) return { error: 'inv.viagogo není načtené (přihlas se v panelu)' };
    if (!window.__tvHooked) {
      window.__tvHooked = true;
      const orig = VGPage.post;
      VGPage.post = function (url, data, cb, type) {
        if (/savelisting$/i.test(String(url)) && typeof cb === 'function') {
          const wrapped = function (B) {
            try {
              if (B && B.Success && !B.RequiresConfirmation && window.__tvPending) {
                const u = B.Updates && B.Updates.ListingUpdates && B.Updates.ListingUpdates[0];
                window.__tvSaved = Object.assign({}, window.__tvPending, { listingId: String((u && u.Id) || '') });
              }
            } catch (_) { /* never break the page */ }
            return cb.apply(this, arguments);
          };
          return orig.call(this, url, data, wrapped, type);
        }
        return orig.apply(this, arguments);
      };
    }
    window.__tvPending = { ticketId: p.ticketId, eventId: p.event.id };
    // inv.viagogo keeps earlier modal contents in the DOM (hidden, same element ids), so
    // drop old listing forms first or the fill below could land in a stale hidden copy.
    try { $.modal.hide(); } catch (_) {}
    document.querySelectorAll('.js-modal-size').forEach(m => { if (m.querySelector('#Listing_WebsitePrice') || /session has expired/i.test(m.innerText)) m.remove(); });
    await sleep(300);
    $.modal.post('/Listings/NewListing', { eventlink: p.event.id, ticketType: p.ticketType || 'TicketMasterMobile', pcid: '' });
    let price = null;
    for (let i = 0; i < 60; i++) {
      price = [...document.querySelectorAll('#Listing_WebsitePrice')].find(e => e.offsetParent);
      if (price) break;
      if ([...document.querySelectorAll('.js-modal-size')].some(m => m.offsetParent && /session has expired|sign in again/i.test(m.innerText))) {
        return { error: 'inv.viagogo chce znovu přihlásit — přihlas se v panelu inv.viagogo a zkus to znovu' };
      }
      await sleep(250);
    }
    if (!price) return { error: 'Formulář Viagogo se neotevřel (zkus znovu, případně obnov panel inv.viagogo)' };
    await sleep(400);
    const notes = [];
    const set = (sel, v) => { if (v !== undefined && v !== null && v !== '') $(sel).val(String(v)).trigger('input').trigger('change').trigger('keyup'); };
    set('#Listing_AvailableTickets', p.quantity);
    set('#Listing_SplitType', p.quantity > 1 ? 'AvoidOne' : 'Any');
    const secSel = [...document.querySelectorAll('select[id="Listing.Section"]')].find(e => e.offsetParent) || document.getElementById('Listing.Section');
    if (p.section && secSel) {
      // Keep dots: Viagogo sections are "13.1", "3.2", "42A"…
      const n = v => String(v || '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').replace(/\.(?!\d)/g, ' ').trim();
      const opts = [...secSel.options].map(o => o.value).filter(v => v && !/choose/i.test(v));
      const want = n(p.section);
      const key = String(p.sectionKey || '').toLowerCase();
      const num = key || (want.match(/\d+(?:\.\d+)?[a-z]?/) || [])[0];
      let hit = opts.find(v => n(v) === want) || (key && opts.find(v => n(v) === key));
      if (!hit && num) { const h = opts.filter(v => n(v) === num || (n(v).match(/(\d+(?:\.\d+)?[a-z]?)$/) || [])[1] === num); if (h.length === 1) hit = h[0]; }
      if (hit) { $(secSel).val(hit).trigger('change'); await sleep(300); } else notes.push('sekci „' + p.section + '“ vyber ručně');
    } else if (p.section) {
      set('#Listing_Section', p.section);
    }
    if (p.row) {
      const rowSel = document.getElementById('Listing.Row');
      if (rowSel && rowSel.offsetParent && [...rowSel.options].some(o => o.value === String(p.row))) $(rowSel).val(String(p.row)).trigger('change');
      else set('#Listing_Row', p.row);
    }
    set('#Listing_SeatFrom', p.seatFrom); set('#Listing_SeatTo', p.seatTo);
    if (p.currency) set('#Listing_CurrencyCode', p.currency);
    if (p.price) { set('#Listing_WebsitePrice', Number(p.price).toFixed(2)); $('#Listing_WebsitePrice').trigger('blur'); }
    await sleep(1500);
    return { ok: true, notes, proceeds: $('#Listing_Proceeds').val(), currency: $('#Listing_CurrencyCode').val() };
  }

  // ---- save as INACTIVE (only on Michal's explicit "zalistuj za doporučenou cenu") ----
  // Both functions refuse to save unless the form verifiably says "not published".
  async function pageViagogoSaveInactive() {
    const sleep = ms => new Promise(res => { const end = Date.now() + ms, ch = new MessageChannel(); ch.port1.onmessage = () => (Date.now() >= end ? res() : ch.port2.postMessage(0)); ch.port2.postMessage(0); });
    const vis = e => !!(e && e.offsetParent);
    const price = [...document.querySelectorAll('#Listing_WebsitePrice')].find(vis);
    if (!price) return { error: 'Formulář Viagogo nenalezen' };
    const form = $(price).closest('form');
    const cb = form.find('#IsPublishToViagogo')[0];
    if (cb && cb.checked) { cb.click(); await sleep(200); }
    if (cb && cb.checked) { cb.checked = false; $(cb).trigger('change'); await sleep(200); }
    if (form.serializeArray().some(x => x.name === 'Listing.IsPublishToViagogo' && x.value === 'true')) return { error: 'Nepodařilo se vypnout Publish — neukládám' };
    window.__tvSaved = null;
    const btn = form.find('#btnSaveDetails').filter(':visible')[0] || [...document.querySelectorAll('#btnSaveDetails')].find(vis);
    if (!btn) return { error: 'Tlačítko Save nenalezeno' };
    btn.click();
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (window.__tvSaved) { const s = window.__tvSaved; window.__tvSaved = null; window.__tvPending = null; return { ok: true, listingId: s.listingId }; }
      const errs = form.find('.field-validation-error:visible, .input-validation-error:visible').map((_, e) => (e.innerText || e.name || '').trim()).get().filter(Boolean);
      if (errs.length && i > 2) return { error: 'Viagogo nepřijal formulář: ' + errs.slice(0, 3).join('; ') };
      const other = [...document.querySelectorAll('.js-modal-size')].find(m => vis(m) && !m.querySelector('#Listing_WebsitePrice'));
      if (other && i > 1) return { error: 'Viagogo chce potvrzení: ' + other.innerText.replace(/\s+/g, ' ').slice(0, 160) };
    }
    return { error: 'Uložení na Viagogu se nepotvrdilo' };
  }
  async function pageStubhubSaveInactive() {
    const sleep = ms => new Promise(res => { const end = Date.now() + ms, ch = new MessageChannel(); ch.port1.onmessage = () => (Date.now() >= end ? res() : ch.port2.postMessage(0)); ch.port2.postMessage(0); });
    const tag = vm => vm.$options.name || vm.$options._componentTag;
    const dlg = [...document.querySelectorAll('.dialog--active')].find(x => /Přidat nabídku/.test(x.innerText) && x.querySelector('input'));
    if (!dlg) return { error: 'Formulář SalesPro nenalezen' };
    const vms = {};
    dlg.querySelectorAll('*').forEach(e => { let el = e; while (el && !el.__vue__) el = el.parentElement; let vm = el && el.__vue__; while (vm) { const t = tag(vm); if (t && !vms[t]) vms[t] = vm; vm = vm.$parent; } });
    const form = vms.ListingDetailForm, ed = vms.EditListingDialog;
    if (!form || !ed || !ed.listing) return { error: 'Formulář SalesPro nenalezen' };
    ed.listing.publish = false;
    await sleep(400);
    // The "Publikovat" checkbox must show unticked before anything is saved.
    const label = [...dlg.querySelectorAll('*')].find(e => e.children.length === 0 && /^\s*Publikovat\s*$/.test(e.textContent || ''));
    const box = label && label.closest('.input-group, .checkbox, label, div');
    const boxText = box ? (box.closest('.input-group') || box).innerText : '';
    if (ed.listing.publish !== false || /\bcheck_box\b(?!_outline)/.test(boxText)) return { error: 'Nepodařilo se vypnout „Publikovat“ — neukládám' };
    window.__tvSaved = null; window.__tvSaveError = null;
    form.$bus.$once('listingDetailOperationFailed', code => { window.__tvSaveError = String(code || 'chyba'); });
    form.submitForm();
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (window.__tvSaved) { const s = window.__tvSaved; window.__tvSaved = null; window.__tvPending = null; return { ok: true, listingId: s.listingId }; }
      if (window.__tvSaveError) return { error: 'SalesPro odmítl uložení (' + window.__tvSaveError + ')' };
      const bad = [...dlg.querySelectorAll('.input-group--error')].map(e => e.innerText.split('\n')[0].trim()).filter(Boolean);
      if (bad.length && i > 2) return { error: 'SalesPro: vyplň ' + bad.slice(0, 3).join(', ') };
    }
    return { error: 'Uložení v SalesPro se nepotvrdilo' };
  }

  function pageTakeSaved() { const s = window.__tvSaved || null; if (s) { window.__tvSaved = null; window.__tvPending = null; } return s; }

  // ---------- event matching ---------------------------------------------------------
  // Search phrases from most to least specific. "England Croatia" finds the match
  // where "England" alone drowns in every event held in England.
  function searchTerms(t) {
    const name = String(t.eventName || '').replace(/\s+[-–|(].*$/, '').trim();
    const parts = name.split(/\s+(?:vs\.?|v|x|-)\s+/i).map(s => s.trim()).filter(Boolean);
    const out = [];
    if (parts.length > 1) {
      const strip = s => s.replace(/\b(FC|AFC|CF)\b/g, '').replace(/\s+/g, ' ').trim();
      out.push(strip(parts[0]) + ' ' + strip(parts[1]), strip(parts[0]));
    }
    // Concerts: the act before the tour name ("Backstreet Boys: Into The Millennium"),
    // then each act of a double bill ("Calin & Viktor Sheen").
    const act = name.split(/\s*[:–|,]\s*/)[0].replace(/\s+(?:world\s+)?tour\b.*$/i, '').trim();
    if (act) out.push(act, ...act.split(/\s+(?:&|x|feat\.?|ft\.?|and)\s+/i).map(s => s.trim()));
    out.push(name.split(/\s+/).slice(0, 3).join(' '));
    return [...new Set(out.filter(Boolean))];
  }
  const isFootball = t => t.category === 'football' || / (vs?\.?|x) /i.test(' ' + (t.eventName || '') + ' ');
  const nameWords = t => [...new Set(norm(t.eventName).split(' ').filter(w => w.length > 2 && !['the', 'and', 'vs', 'fc'].includes(w)))];
  function nameHits(t, ev) { const b = norm(ev.name); return nameWords(t).filter(w => b.includes(w)).length; }
  function score(t, ev) {
    let sc = 0;
    const d = dayOf(t.eventDate), ed = dayOf(String(ev.date || '').slice(0, 10));
    // Football gets moved for TV a few days either way, so near dates still count.
    if (d && ed) { const diff = Math.abs(ed - d) / DAY; sc += diff === 0 ? 10 : diff <= 1 ? 6 : diff <= 4 ? 2 : -10; }
    sc += 2 * nameHits(t, ev);
    if (t.venue && ev.venue && norm(ev.venue).includes(norm(t.venue).split(' ')[0])) sc += 2;
    return sc;
  }
  async function findEvent(t, platform) {
    const date = String(t.eventDate || '').slice(0, 10);
    const today = isoDay(new Date());
    const from = date ? shift(date, -4) : today, to = date ? shift(date, 5) : shift(today, 365);
    const seen = new Map();
    let term = '';
    for (term of searchTerms(t)) {
      const res = platform === 'Seatiks'
        ? await seatiksSearch({ term, from, to })
        : platform === 'SyncSeats'
        ? await syncseatsSearch({ term, from, to })
        : platform === 'Stubhub'
        ? await inPanel('salespro', pageStubhubSearch, { term, from, to })
        : await inPanel('invviagogo', pageViagogoSearch, { term, from: usDate(from), to: usDate(to) });
      if (!res || res.error) return { error: res && res.error === 'login' ? `Přihlas se v panelu ${PLATFORM_LABEL[platform]}` : (res && res.error) || 'bez odpovědi', term };
      (res.events || []).forEach(e => { if (!seen.has(e.id)) seen.set(e.id, { ...e, score: score(t, e) }); });
      const top = [...seen.values()].sort((x, y) => y.score - x.score)[0];
      if (top && top.score >= 14) break;
    }
    const events = [...seen.values()].sort((x, y) => y.score - x.score);
    // A same-day event sharing one word ("Made in England") is not a match: ask for
    // two name words unless the ticket's name only has one.
    const top = events[0];
    // Same day + one shared word is enough when nothing else that day shares a word
    // (team names in another language: "Schachtar Donezk" vs "Shakhtar Donetsk").
    const sameDay = e => dayOf(t.eventDate) && dayOf(String(e.date || '').slice(0, 10)) && +dayOf(t.eventDate) === +dayOf(String(e.date).slice(0, 10));
    const soleSameDay = top && sameDay(top) && nameHits(t, top) >= 1 && events.filter(e => sameDay(e) && nameHits(t, e) >= 1).length === 1;
    // Only football moves for TV: anything else must be the same day (Calin & Viktor Sheen
    // plays 4. and 5. 12. — the 5. 12. tickets must never land on the 4. 12. event).
    const dayOk = top && (isFootball(t) || sameDay(top));
    const best = dayOk && top.score >= 10 && (nameHits(t, top) >= Math.min(2, nameWords(t).length) || soleSameDay) ? top : null;
    return { events, best, term };
  }

  // ---------- SyncSeats (Seller API through our server) ---------------------------------------
  async function syncseatsSearch(q) {
    if (!window.__syncseats) return { error: 'SyncSeats není v téhle verzi aplikace' };
    try {
      const evs = await window.__syncseats.call('GET', `/events?q=${encodeURIComponent(q.term)}&from=${q.from}&to=${q.to}`);
      return { events: (evs || []).map(e => ({ id: String(e.id), name: e.name, date: e.date, venue: e.venue, city: e.city })) };
    } catch (e) { return { error: /klíč/i.test(e.message) ? 'Nastav SyncSeats API klíč (Nastavení → SyncSeats)' : e.message }; }
  }
  function syncseatsType(t) {
    const st = seatiksTransfer(t);
    return st === 'E-ticket' ? 'eticket' : st === 'Mobile Link/PKPASS' ? 'mobile' : 'mobile_transfer';
  }
  // Draft on SyncSeats: section only (no row, no seats), face value and cost from the purchase. Never published here.
  async function syncseatsList(t, opts = {}) {
    const row = document.querySelector(`.lst-row[data-id="${t.id}"]`);
    let L = t.listing || {};
    const price = opts.price || parseFloat(row && row.querySelector('.lst-price') ? row.querySelector('.lst-price').value : L.price);
    const type = (row && row.querySelector('.lst-type') && row.querySelector('.lst-type').value) || L.ticketType || syncseatsType(t);
    if (!price || price <= 0) { if (opts.auto) return { error: 'bez ceny' }; toast('Zadej cenu za kus', 'error'); return; }
    ui.busy[t.id] = 'prefill'; render();
    try {
      if (!L.eventId || L.platform !== 'SyncSeats') { await lookup(t, 'SyncSeats', true); L = ((state.db.tickets || []).find(x => x.id === t.id) || t).listing || {}; }
      if (!L.eventId) throw new Error('akci na SyncSeats jsem jednoznačně nenašel — vyber ji ze seznamu');
      const cost = toEur(t.purchasePrice, t.currency);
      const r = await window.__syncseats.call('POST', '/list', { ticketId: t.id, eventId: L.eventId, eventName: L.eventName, quantity: Number(t.quantity) || 1,
        price, currency: 'EUR', faceValue: cost, cost, ticketType: type });
      if (typeof refreshDb === 'function') await refreshDb();
      if (opts.auto) return { ok: true, test: r.test };
      toast(r.test ? `SyncSeats SANDBOX: koncept vytvořen (${r.marketplaces} tržišť) — skutečná vstupenka beze změny`
        : `${t.eventName}: koncept na SyncSeats uložen (${r.marketplaces} tržišť) — zveřejni ho v SyncSeats`, 'success', 8000);
    } catch (e) {
      if (opts.auto) return { error: e.message };
      toast('SyncSeats: ' + e.message, 'error', 8000);
    } finally { delete ui.busy[t.id]; render(); }
  }

  // ---------- Seatiks (Seller API through our server) -----------------------------------------
  async function seatiksSearch(q) {
    if (!window.__seatiks) return { error: 'Seatiks není v téhle verzi aplikace' };
    try {
      const evs = await window.__seatiks.call('GET', `/events?q=${encodeURIComponent(q.term)}&from=${q.from}T00:00:00Z&to=${q.to}T23:59:59Z`);
      return { events: (evs || []).map(e => ({ id: String(e.id), name: e.name, date: e.date, venue: e.venue, city: e.city, currency: e.currency })) };
    } catch (e) { return { error: /klíč/i.test(e.message) ? 'Nastav Seatiks API klíč (Nastavení → Seatiks)' : e.message }; }
  }
  const stSections = new Map(); // Seatiks event id -> sections[]
  async function seatiksSections(eventId) {
    if (!stSections.has(eventId)) stSections.set(eventId, (await window.__seatiks.call('GET', '/events/' + encodeURIComponent(eventId))).sections || []);
    return stSections.get(eventId);
  }
  // The ticket's section in the event's catalog: exact name, else the one section whose number matches.
  function pickSeatiksSection(t, sections) {
    const want = norm(t.section);
    let hit = sections.find(s => norm(s.name) === want);
    const num = (sectionKey(t.section) || '').replace(/^0+(?=\d)/, '');
    if (!hit && num) {
      const same = sections.filter(s => (sectionKey(s.name) || '').replace(/^0+(?=\d)/, '') === num);
      if (same.length === 1) hit = same[0];
    }
    return hit || null;
  }
  async function seatiksPrepare(t, eventId) {
    const secs = await seatiksSections(eventId).catch(() => []);
    const hit = pickSeatiksSection(t, secs);
    return hit ? { stSection: hit.key, stSectionName: hit.name || hit.key } : { stSection: '', stSectionName: '' };
  }
  // Delivery as Michal does it: PDFs on the ticket → e-ticket; English clubs → SeatLabs link/wallet; else the club app transfer.
  function seatiksTransfer(t) {
    if ((t.attachments && t.attachments.length) || (t.files && t.files.length)) return 'E-ticket';
    return isPremierLeague(t) || /arsenal|chelsea|liverpool|tottenham|spurs|man(chester)? (city|utd|united)|fulham|newcastle|everton|aston villa|brentford/i.test(t.eventName || '') ? 'Mobile Link/PKPASS' : 'External Transfer';
  }
  function toEur(amount, from) {
    const a = Number(amount);
    if (!a) return null;
    if (!from || from === 'EUR') return Math.round(a * 100) / 100;
    const fx = typeof getExchangeRates === 'function' ? getExchangeRates() : {};
    return fx[from] ? Math.round(a / fx[from] * 100) / 100 : null;
  }
  async function seatiksList(t, opts = {}) {
    const row = document.querySelector(`.lst-row[data-id="${t.id}"]`);
    let L = t.listing || {};
    const price = opts.price || parseFloat(row && row.querySelector('.lst-price') ? row.querySelector('.lst-price').value : L.price);
    const transfer = (row && row.querySelector('.lst-type') && row.querySelector('.lst-type').value) || L.ticketType || seatiksTransfer(t);
    if (!price || price <= 0) { if (opts.auto) return { error: 'bez ceny' }; toast('Zadej cenu za kus', 'error'); return; }
    ui.busy[t.id] = 'prefill'; render();
    try {
      if (!L.eventId || L.platform !== 'Seatiks') { await lookup(t, 'Seatiks', true); L = ((state.db.tickets || []).find(x => x.id === t.id) || t).listing || {}; }
      if (!L.eventId) throw new Error('akci na Seatiks jsem jednoznačně nenašel — vyber ji ze seznamu');
      if (!L.stSection) throw new Error('vyber sekci z katalogu Seatiks');
      const r = await window.__seatiks.call('POST', '/list', { ticketId: t.id, eventId: L.eventId, eventName: L.eventName, section: L.stSection, sectionName: L.stSectionName,
        quantity: Number(t.quantity) || 1, price, currency: 'EUR', faceValue: toEur(t.purchasePrice, t.currency), faceCurrency: 'EUR', transferMethod: transfer });
      if (typeof refreshDb === 'function') await refreshDb();
      const msg = r.pending ? `${t.eventName}: odesláno na Seatiks, čeká na schválení jejich týmem` : `${t.eventName}: zalistováno na Seatiks (všechna tržiště)`;
      if (opts.auto) return { ok: true, pending: r.pending };
      toast(msg, 'success', 7000);
    } catch (e) {
      if (opts.auto) return { error: e.message };
      toast('Seatiks: ' + e.message, 'error', 8000);
    } finally { delete ui.busy[t.id]; render(); }
  }
  // Without a live API key (Seatiks grants it after the first sales) the rows go to the clipboard in the
  // format of Seatiks' own import template (Inventory → Creation → pick the event → Bulk import → paste).
  let stLive = null; // null = not known yet, false = sandbox/no key → clipboard mode, true = live API
  function refreshSeatiksMode() {
    if (!window.__seatiks || stLive !== null) return;
    stLive = false;
    window.__seatiks.status().then(s => { stLive = !!(s && s.configured && !s.error && s.mode === 'live'); render(); }).catch(() => {});
  }
  const ST_COLUMNS = ['Section', 'Row', 'Quantity', 'Price', 'Currency', 'First Seat', 'Ticket Type', 'Split Type', 'Face Value', 'Face Value Currency',
    'Fan Allocation', 'Benefits', 'Restrictions', 'Features', 'Internal Note', 'Hide Seats', 'Max Display Quantity'];
  const csvCell = v => `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
  const sameEvent = (a, b) => a.eventDate === b.eventDate && norm(a.eventName) === norm(b.eventName);
  function seatiksRow(t) {
    const row = document.querySelector(`.lst-row[data-id="${t.id}"]`);
    const L = t.listing || {};
    const price = parseFloat(row && row.querySelector('.lst-price') ? row.querySelector('.lst-price').value : L.price) || '';
    const type = (row && row.querySelector('.lst-type') && row.querySelector('.lst-type').value) || L.ticketType || seatiksTransfer(t);
    const qty = Number(t.quantity) || 1;
    const first = (String(t.seat || '').match(/\d+/g) || []).map(Number);
    return { price, type, cells: [t.section || '', t.row || '', qty, price, 'EUR', first.length ? Math.min(...first) : '', type,
      qty > 1 ? 'Avoid leaving one' : 'Any split', toEur(t.purchasePrice, t.currency) || '', 'EUR', '', '', '', '', `TicketVault ${t.id}`, 'yes', ''] };
  }
  async function seatiksCopy(t) {
    const group = candidates().filter(x => platformOf(x) === 'Seatiks' && sameEvent(x, t));
    const rows = group.map(x => ({ t: x, ...seatiksRow(x) }));
    const noPrice = rows.filter(r => !r.price);
    if (noPrice.length) { toast(`Zadej cenu u ${noPrice.length === 1 ? 'vstupenky' : noPrice.length + ' vstupenek'} na tuto akci`, 'error', 6000); return; }
    const text = '﻿' + [ST_COLUMNS, ...rows.map(r => r.cells)].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
    try { await navigator.clipboard.writeText(text); }
    catch (_) { toast('Schránka nejde zapsat — klikni do okna aplikace a zkus to znovu', 'error', 6000); return; }
    for (const r of rows) await patchTicket(r.t, { listing: { platform: 'Seatiks', price: r.price, ticketType: r.type, currency: 'EUR', status: 'prefilled', prefilledAt: new Date().toISOString() } });
    render();
    // Straight to Seatiks: the Creation page with this event searched, plus a guide that stays on screen.
    // Seatiks matches a contiguous piece of the name ("Tottenham Hotspur vs Coventry City"), so football
    // searches the away side ("Coventry City"), anything else the act.
    const sidesOf = String(t.eventName || '').replace(/\s+[-–|(].*$/, '').split(/\s+(?:vs\.?|v|x|-)\s+/i).map(s => s.replace(/\b(FC|AFC|CF)\b/g, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    const q = (sidesOf.length > 1 ? sidesOf[1] : searchTerms(t)[0]) || t.eventName || '';
    stGuide(`${rows.length} ${rows.length === 1 ? 'řádek' : rows.length < 5 ? 'řádky' : 'řádků'} pro „${t.eventName}“ ${t.eventDate ? '(' + fmtDateCz(t.eventDate) + ')' : ''} je ve schránce`);
    try {
      switchView('seatiks');
      const wv = await panel('seatiks');
      wv.loadURL('https://seatiks.com/inventory/creation?q=' + encodeURIComponent(q));
    } catch (_) { /* panel not available — the guide still says what to do */ }
  }
  // Guide shown above the Seatiks panel until closed.
  function stGuide(head) {
    const view = document.getElementById('view-seatiks');
    if (!view) { toast(head + ' — Seatiks → Creation → akce → Continue → Bulk import → Ctrl+V → Analyze → Add → doklad → Submit for approval.', 'success', 15000); return; }
    let box = document.getElementById('stGuide');
    if (!box) {
      box = document.createElement('div');
      box.id = 'stGuide';
      box.className = 'st-guide';
      view.insertBefore(box, view.querySelector('.mkt-webview-wrap'));
      box.addEventListener('click', e => { if (e.target.closest('[data-st-close]')) box.remove(); });
    }
    box.innerHTML = `<b>${escapeHtml(head)}.</b> Zaškrtni akci → <b>Continue</b> → <b>Bulk import</b> → klikni do „Or paste your rows“ → <b>Ctrl+V</b> → <b>Analyze</b> → <b>Add listing</b> →
      přilož <b>doklad o nákupu</b> → <b>Submit for approval</b>. Pak v Zalistování dej <b>„Uloženo ručně…“</b>. <button class="btn btn-sm" data-st-close>Zavřít</button>`;
  }
  async function seatiksListAll(list) {
    const done = [], failed = [];
    for (const t of list) {
      const r = await seatiksList(t, { auto: true });
      if (r && r.ok) done.push(`${t.eventName} · ${Number(t.quantity) || 1} ks · ${(t.listing || {}).price} €/ks${r.pending ? ' (čeká na schválení)' : ''}`);
      else failed.push(`${t.eventName}: ${(r && r.error) || 'nepovedlo se'}`);
    }
    ui.autoResult = { done, failed, at: new Date(), seatiks: true };
    render();
    toast(`Seatiks: zalistováno ${done.length}${failed.length ? `, nepovedlo se ${failed.length}` : ''}`, failed.length ? 'info' : 'success', 9000);
  }

  // ---------- persistence ---------------------------------------------------------------
  async function patchTicket(t, patch) {
    const fresh = (state.db.tickets || []).find(x => x.id === t.id) || t;
    const next = { ...fresh, ...patch };
    if (patch.listing) next.listing = { ...(fresh.listing || {}), ...patch.listing, updatedAt: new Date().toISOString() };
    await window.api.upsertTicket(next);
    Object.assign(fresh, next);
    return next;
  }

  // Section as Viagogo writes it: "Sektor D – Block 13.1 Home-Area" -> "13.1", "Unterrang MERKUR 9" -> "9".
  function sectionKey(s) {
    const str = String(s || '');
    const b = str.match(/block\s+([0-9]+(?:\.[0-9]+)?[a-z]?)/i);
    if (b) return b[1].toLowerCase();
    const n = str.match(/\b([a-z]?\d+(?:\.\d+)?[a-z]?)\b/i);
    return n ? n[1].toLowerCase() : '';
  }
  // Cheapest competitor listing on Viagogo, overall and in the ticket's own section.
  async function viagogoMarket(t, eventLink) {
    const id = String(eventLink || '').match(/(\d+)\s*$/);
    if (!id) return null;
    const r = await inPanel('invviagogo', pageViagogoMarket, { eventId: id[1] });
    if (!r || r.error) return null;
    const all = r.listings || [];
    const min = arr => arr.length ? Math.min(...arr.map(x => x.price)) : null;
    const key = sectionKey(t.section);
    const inSec = key ? all.filter(x => x.section.toLowerCase() === key) : [];
    return { price: min(all), total: all.length, tickets: all.reduce((s, x) => s + (Number(x.qty) || 0), 0),
      section: key, sectionPrice: min(inSec), sectionCount: inSec.length, currency: 'EUR', at: new Date().toISOString() };
  }

  async function lookup(t, platform, quiet) {
    ui.busy[t.id] = 'search'; render();
    try {
      // Market price always comes from StubHub (SalesPro search returns min prices);
      // for Viagogo listings we also need the Viagogo event link.
      const sh = await findEvent(t, 'Stubhub').catch(e => ({ error: e.message }));
      const vg = platform === 'Viagogo' ? await findEvent(t, 'Viagogo').catch(e => ({ error: e.message })) : null;
      const stR = platform === 'Seatiks' ? await findEvent(t, 'Seatiks').catch(e => ({ error: e.message })) : null;
      const ssR = platform === 'SyncSeats' ? await findEvent(t, 'SyncSeats').catch(e => ({ error: e.message })) : null;
      ui.search[t.id] = { sh, vg, st: stR, ss: ssR };
      const target = platform === 'Stubhub' ? sh : platform === 'Seatiks' ? stR : platform === 'SyncSeats' ? ssR : vg;
      const listing = { platform };
      if (sh && sh.best) listing.market = { price: sh.best.minPrice, listPrice: sh.best.minListPrice, currency: sh.best.currency, total: sh.best.total, at: new Date().toISOString(), eventName: sh.best.name };
      if (target && target.best) { listing.eventId = target.best.id; listing.eventName = target.best.name; listing.eventDate = target.best.date; }
      if (platform === 'Viagogo' && listing.eventId) listing.vgMarket = await viagogoMarket(t, listing.eventId).catch(() => null);
      if (platform === 'Seatiks' && listing.eventId) Object.assign(listing, await seatiksPrepare(t, listing.eventId));
      await patchTicket(t, { listing });
      // Real sale prices (Tikey) — optional: a missing Tikey login must not spoil the lookup.
      if (window.__tikey) await window.__tikey.refresh((state.db.tickets || []).find(x => x.id === t.id) || t).catch(() => null);
      if (!quiet && target && target.error) toast(target.error, 'error', 5000);
      else if (!quiet && target && !target.best) toast(`Akci na ${PLATFORM_LABEL[platform]} jsem jednoznačně nenašel — vyber ji ze seznamu`, 'info', 5000);
    } catch (e) {
      if (!quiet) toast('Hledání selhalo: ' + e.message, 'error', 5000);
    } finally {
      delete ui.busy[t.id]; render();
    }
  }

  // Home team as fans say it: "Tottenham Hotspur v Coventry City" -> "Tottenham",
  // but "Manchester United", "West Ham", "Crystal Palace" keep both words.
  function homeTeamShort(t) {
    const parts = String(t.eventName || '').split(/\s+(?:vs\.?|v\.?|x|–|-)\s+/i);
    if (parts.length < 2) return '';
    const words = parts[0].replace(/\b(FC|AFC|CF|SC)\b\.?/gi, ' ').replace(/\s+/g, ' ').trim().split(' ');
    const twoWord = /^(manchester|west|aston|crystal|nottingham|sheffield|queens|wolverhampton|leicester|newcastle|leeds|norwich|stoke|swansea|cardiff|hull|real|atletico|inter|ac|as|bayer|borussia|eintracht|rb|vfb|fc|paris|sporting|red)$/i;
    return (twoWord.test(words[0]) && words[1] ? words.slice(0, 2) : words.slice(0, 1)).join(' ');
  }

  function seatRange(seat) {
    const nums = String(seat || '').match(/\d+/g);
    if (!nums) return {};
    const v = nums.map(Number);
    return { lowSeat: Math.min(...v), seatFrom: Math.min(...v), seatTo: Math.max(...v) };
  }

  // opts.price: use this price instead of the row's input; opts.auto: called from
  // autoList — no success toast, no save watcher, returns { ok } / { error }.
  async function prefill(t, opts = {}) {
    const L = t.listing || {};
    const platform = platformOf(t);
    if (platform === 'Seatiks') return seatiksList(t, opts);
    if (platform === 'SyncSeats') return syncseatsList(t, opts);
    const row = document.querySelector(`.lst-row[data-id="${t.id}"]`);
    const price = opts.price || parseFloat(row && row.querySelector('.lst-price') ? row.querySelector('.lst-price').value : L.price);
    const ticketType = (row && row.querySelector('.lst-type') && row.querySelector('.lst-type').value) || L.ticketType;
    if (!price || price <= 0) { if (opts.auto) return { error: 'bez ceny' }; toast('Zadej cenu za kus', 'error'); row && row.querySelector('.lst-price') && row.querySelector('.lst-price').focus(); return; }
    let ev = null;
    const found = ui.search[t.id] && (platform === 'Stubhub' ? ui.search[t.id].sh : ui.search[t.id].vg);
    if (found && found.events) ev = found.events.find(e => e.id === L.eventId) || null;
    if (!ev) {
      ui.busy[t.id] = 'search'; render();
      const r = await findEvent(t, platform).catch(e => ({ error: e.message }));
      delete ui.busy[t.id];
      ui.search[t.id] = { ...(ui.search[t.id] || {}), [platform === 'Stubhub' ? 'sh' : 'vg']: r };
      if (r.error) { render(); if (opts.auto) return { error: r.error }; toast(r.error, 'error', 5000); return; }
      ev = (r.events || []).find(e => e.id === L.eventId) || r.best;
      if (!ev) { render(); if (opts.auto) return { error: 'akce nenalezena jednoznačně' }; toast('Vyber akci ze seznamu (nenašel jsem jednoznačnou shodu)', 'info', 5000); return; }
    }
    ui.busy[t.id] = 'prefill'; render();
    // StubHub convention (Michal): Row = home team's name, seat numbers stay empty,
    // only the section is real.
    // Viagogo: section only, row and seats stay empty (Michal, 5. 10. 2026).
    const seats = {};
    const rowText = platform === 'Stubhub' ? (homeTeamShort(t) || t.row || '') : '';
    const currency = (L.market && L.market.currency) || L.currency || t.currency || 'EUR';
    const payload = { ticketId: t.id, event: ev, quantity: Number(t.quantity) || 1, section: t.section || '', sectionKey: sectionKey(t.section), row: rowText, ...seats,
      price, currency: platform === 'Viagogo' ? (L.currency || 'EUR') : currency, ticketType,
      purchasePrice: t.purchasePrice, purchaseCurrency: t.currency,
      fx: Object.fromEntries(Object.entries(typeof getExchangeRates === 'function' ? getExchangeRates() : {}).filter(([, v]) => typeof v === 'number')) };
    try {
      // One form per panel: an older pre-fill on the same marketplace is now abandoned.
      for (const o of waiting()) if (o.id !== t.id && platformOf(o) === platform) await patchTicket(o, { listing: { status: 'draft' } });
      await patchTicket(t, { listing: { platform, price, ticketType, eventId: ev.id, eventName: ev.name, currency: payload.currency, status: 'prefilling' } });
      // Show the panel FIRST: Chromium throttles timers in hidden webviews to about
      // one per minute, which would stall the step-by-step filling.
      switchView(PANEL[platform]);
      await sleep(400);
      // The New Listing modal lives on inv.viagogo's Listings page; after an app restart
      // the panel sits on the Dashboard, so open Listings first.
      if (platform === 'Viagogo') {
        const wv = await panel('invviagogo');
        if (!/inv\.viagogo\.com\/Listings/i.test(wv.getURL())) {
          wv.loadURL('https://inv.viagogo.com/Listings');
          await sleep(800);
          await panel('invviagogo');
          for (let i = 0; i < 20; i++) {
            if (await wv.executeJavaScript('!!(window.$ && $.modal && window.VGPage)').catch(() => false)) break;
            await sleep(500);
          }
        }
      }
      const res = await inPanel(PANEL[platform], platform === 'Stubhub' ? pageStubhubPrefill : pageViagogoPrefill, payload);
      if (!res || res.error) { await patchTicket(t, { listing: { status: 'draft' } }); if (opts.auto) return { error: (res && res.error) || 'předvyplnění selhalo' }; switchView('listing'); toast((res && res.error) || 'Předvyplnění selhalo', 'error', 6000); return; }
      await patchTicket(t, { listing: { status: 'prefilled', prefilledAt: new Date().toISOString() } });
      if (opts.auto) return { ok: true, res };
      const extra = res.notes && res.notes.length ? ' Pozor: ' + res.notes.join(', ') + '.' : '';
      const net = res.payout || res.proceeds;
      toast(`Formulář ${PLATFORM_LABEL[platform]} je předvyplněný${net ? ` (výplata ${net} ${res.currency || ''})` : ''}. Zkontroluj ho a ulož sám.${extra}`, 'success', 9000);
      startWatch();
    } catch (e) {
      if (opts.auto) return { error: e.message };
      switchView('listing');
      toast('Předvyplnění selhalo: ' + e.message, 'error', 6000);
    } finally {
      delete ui.busy[t.id]; render();
    }
  }

  // Recommended price: Viagogo = cheapest competitor in the ticket's own section, else
  // cheapest on the event; StubHub = cheapest list price on SalesPro.
  function recommendedPrice(t) {
    const L = t.listing || {};
    if (platformOf(t) === 'Viagogo') { const v = L.vgMarket; return v ? (v.sectionPrice || v.price || null) : null; }
    const m = L.market; return m ? (m.listPrice || m.price || null) : null;
  }

  // "Zalistuj za doporučenou cenu" (Michal's standing agreement): save each listing
  // UNPUBLISHED at 2× the recommended price; he reviews prices and publishes himself.
  async function autoList(list) {
    const done = [], failed = [];
    for (const t of list) {
      if (platformOf(t) === 'Seatiks') { failed.push(`${t.eventName}: Seatiks se zalistovává tlačítkem „Zalistovat na Seatiks“`); continue; }
      const rec = recommendedPrice(t);
      if (!rec) { failed.push(`${t.eventName}: chybí doporučená cena (dej Najít)`); continue; }
      const price = Math.round(rec * 2);
      if (platformOf(t) === 'SyncSeats') { // a SyncSeats draft is the agreed "inactive" listing
        const r = await syncseatsList(t, { price, auto: true });
        if (!r || r.error) failed.push(`${t.eventName}: ${(r && r.error) || 'SyncSeats selhal'}`);
        else done.push(`${t.eventName} · ${Number(t.quantity) || 1} ks · ${price} €/ks (SyncSeats koncept${r.test ? ', sandbox' : ''})`);
        continue;
      }
      const pre = await prefill(t, { price, auto: true });
      if (!pre || pre.error) { failed.push(`${t.eventName}: ${(pre && pre.error) || 'předvyplnění selhalo'}`); continue; }
      const platform = platformOf(t);
      const r = await inPanel(PANEL[platform], platform === 'Stubhub' ? pageStubhubSaveInactive : pageViagogoSaveInactive).catch(e => ({ error: e.message }));
      if (!r || r.error) { failed.push(`${t.eventName}: ${(r && r.error) || 'uložení selhalo'}`); await patchTicket(t, { listing: { status: 'draft' } }); continue; }
      await markListed(t, r.listingId, true, { inactive: true, price });
      done.push(`${t.eventName} · ${Number(t.quantity) || 1} ks · ${price} €/ks (${PLATFORM_LABEL[platform]})`);
      await sleep(800);
    }
    ui.autoResult = { done, failed, at: new Date() };
    switchView('listing');
    render();
    toast(`Neaktivně zalistováno: ${done.length}${failed.length ? `, nepovedlo se: ${failed.length}` : ''}. Ceny jsou 2× doporučené — zkontroluj je a zveřejni.`, failed.length ? 'info' : 'success', 12000);
  }

  // ---------- after the user saves: pick up the listing id ---------------------------
  let watchTimer = null;
  function startWatch() {
    if (watchTimer) return;
    watchTimer = setInterval(checkSaved, 3000);
  }
  async function checkSaved() {
    const pend = waiting();
    if (!pend.length) { clearInterval(watchTimer); watchTimer = null; return; }
    for (const name of new Set(pend.map(t => PANEL[platformOf(t)]).filter(Boolean))) {
      let saved = null;
      try { saved = await inPanel(name, pageTakeSaved); } catch (_) { continue; }
      if (!saved || !saved.ticketId) continue;
      const t = (state.db.tickets || []).find(x => x.id === saved.ticketId);
      if (t) await markListed(t, saved.listingId, true);
    }
  }
  async function markListed(t, listingId, auto, extra = {}) {
    const platform = platformOf(t);
    // Seatiks by hand: their short id; seatiksListingId stays reserved for the API's listing uuid.
    const key = platform === 'Stubhub' ? 'stubhubListingId' : platform === 'Seatiks' ? 'seatiksManualId' : platform === 'SyncSeats' ? 'syncseatsListingId' : 'viagogoListingId';
    const externalIds = { ...(t.externalIds || {}) };
    if (listingId) externalIds[key] = String(listingId);
    await patchTicket(t, { status: 'listed', platform, externalIds, listing: { status: 'listed', listingId: listingId || '', listedAt: new Date().toISOString(),
      ...(extra.inactive ? { inactive: true, price: extra.price } : {}) } });
    await refreshDb();
    if (extra.inactive) return;
    toast(`${t.eventName}: zalistováno na ${PLATFORM_LABEL[platform]}${listingId ? ' (ID ' + listingId + ')' : ''}`, 'success', 6000);
    if (auto && state.currentView !== 'listing') return;
    render();
  }

  // ---------- comparison with Viagogo ----------------------------------------------
  async function compareViagogo() {
    ui.compare = { loading: true }; render();
    try {
      const res = await inPanel('invviagogo', pageViagogoEvents);
      if (!res || res.error) throw new Error(res && res.error === 'login' ? 'Přihlas se v panelu inv.viagogo' : (res && res.error) || 'bez odpovědi');
      const tickets = state.db.tickets || [];
      const onVg = t => /viagogo/i.test(t.platform || '');
      const rows = [];
      for (const e of res.events) {
        const day = e.ms ? isoDay(new Date(e.ms)) : '';
        if (day && daysTo(day) < 0) continue;
        const mine = tickets.filter(t => String(t.eventDate || '').slice(0, 10) === day && score(t, { name: e.name, date: day, venue: e.venue }) >= 12);
        const qty = arr => arr.reduce((s, t) => s + (Number(t.quantity) || 1), 0);
        const listed = qty(mine.filter(t => st(t) === 'listed' && onVg(t)));
        const toDeliver = qty(mine.filter(t => st(t) === 'sold' && onVg(t)));
        const issues = [];
        if (!mine.length) {
          const near = day && tickets.find(t => nameHits(t, e) >= Math.min(2, nameWords(t).length) && dayOf(t.eventDate) && Math.abs(dayOf(t.eventDate) - dayOf(day)) <= 7 * DAY);
          issues.push(near ? `v inventáři je s datem ${fmtDateCz(near.eventDate)} — oprav termín` : 'akce v inventáři chybí');
        }
        else if (!mine.some(onVg)) issues.push('v inventáři je akce bez platformy Viagogo');
        if (e.available !== listed) issues.push(`nabízeno ${e.available}, v inventáři zalistováno ${listed}`);
        if (e.pending !== toDeliver) issues.push(`k doručení ${e.pending}, v inventáři prodáno nedoručeno ${toDeliver}`);
        rows.push({ e, day, issues });
      }
      ui.compare = { rows, at: new Date() };
    } catch (e) {
      ui.compare = { error: e.message };
    }
    render();
  }

  // ---------- rendering ---------------------------------------------------------------
  const money = (n, c) => (n || n === 0) && typeof formatMoney === 'function' ? formatMoney(n, c || 'EUR') : (n ? n + ' ' + (c || '') : '—');
  function typeOptions(platform, cur, t) {
    const list = platform === 'Stubhub' ? SH_TYPES : platform === 'Seatiks' ? ST_TYPES : platform === 'SyncSeats' ? SS_TYPES : VG_TYPES;
    if (platform === 'Seatiks' && !cur && t) cur = seatiksTransfer(t);
    if (platform === 'SyncSeats' && !cur && t) cur = syncseatsType(t);
    return list.map(([v, l]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${l}</option>`).join('');
  }
  const searchOf = (t, platform) => { const s = ui.search[t.id]; return s && (platform === 'Stubhub' ? s.sh : platform === 'Seatiks' ? s.st : platform === 'SyncSeats' ? s.ss : s.vg); };
  function seatiksSectionPicker(t) {
    const L = t.listing || {};
    if (!L.eventId || L.platform !== 'Seatiks') return '';
    const secs = stSections.get(L.eventId);
    if (!secs) return L.stSection ? `<div class="lst-ev">${icon('check', 13)} Sekce ${escapeHtml(L.stSectionName || L.stSection)}</div>` : '';
    return `<select class="lst-st-section" data-id="${t.id}">${L.stSection ? '' : '<option value="">— vyber sekci —</option>'}${secs.map(s =>
      `<option value="${escapeHtml(s.key)}"${s.key === L.stSection ? ' selected' : ''}>${escapeHtml(s.name || s.key)}${s.category ? ' · ' + escapeHtml(s.category) : ''}</option>`).join('')}</select>`;
  }
  function eventPicker(t, platform) {
    const r = searchOf(t, platform);
    const L = t.listing || {};
    if (r && r.error) return `<div class="lst-ev lst-warn">${icon('alert', 13)} ${escapeHtml(r.error)}</div>`;
    if (r && r.events && r.events.length) {
      const opts = r.events.slice(0, 8).map(e => `<option value="${escapeHtml(e.id)}"${e.id === L.eventId ? ' selected' : ''}>${escapeHtml(e.name)} · ${escapeHtml(String(e.date || '').slice(0, 10))}${e.city ? ' · ' + escapeHtml(e.city) : ''}</option>`).join('');
      return `<select class="lst-ev-select" data-id="${t.id}">${L.eventId ? '' : '<option value="">— vyber akci —</option>'}${opts}</select>`;
    }
    if (r && r.events) return `<div class="lst-ev lst-warn">${icon('alert', 13)} Nenalezeno („${escapeHtml(r.term || '')}“)</div>`;
    if (L.eventName && L.platform === platform) return `<div class="lst-ev">${icon('check', 13)} ${escapeHtml(L.eventName)}</div>`;
    return `<div class="lst-ev lst-muted">akce zatím nehledána</div>`;
  }
  function rowHtml(t) {
    const platform = platformOf(t), L = t.listing || {}, busy = ui.busy[t.id];
    const auto = !(t.listing && t.listing.platformManual) ?' <span class="lst-auto" title="Podle pravidla: Premier League → StubHub, ostatní → Viagogo">auto</span>' : '';
    const d = daysTo(t.eventDate);
    const m = L.market;
    const vg = platform === 'Viagogo' && L.vgMarket ? L.vgMarket : null;
    const hint = vg ? (vg.sectionPrice || vg.price) : (m && m.price);
    const cur = platform === 'Seatiks' || platform === 'SyncSeats' ? 'EUR' : platform === 'Viagogo' ? (L.currency || 'EUR') : ((m && m.currency) || L.currency || t.currency || 'EUR');
    const status = L.status !== 'prefilled' ? '' : platform === 'SyncSeats' ? '<span class="lst-pill wait">koncept na SyncSeats — zveřejni</span>' : '<span class="lst-pill wait">čeká na uložení</span>';
    return `<div class="lst-row" data-id="${t.id}">
      <div class="lst-main">
        <div class="lst-name">${escapeHtml(t.eventName || '—')} ${status}</div>
        <div class="lst-sub">${t.eventDate ? fmtDateCz(t.eventDate) : 'bez data'}${d != null ? ` · za ${d} d` : ''}${t.venue ? ' · ' + escapeHtml(t.venue) : ''}</div>
        <div class="lst-sub">${[t.section && 'Sekce ' + escapeHtml(t.section), t.row && 'řada ' + escapeHtml(t.row), t.seat && 'místa ' + escapeHtml(t.seat)].filter(Boolean).join(', ') || 'bez sekce'} · <strong>${Number(t.quantity) || 1} ks</strong> · nákup ${money(t.purchasePrice, t.currency)}/ks</div>
      </div>
      <div class="lst-target">
        <select class="lst-platform" data-id="${t.id}">
          <option value="Stubhub"${platform === 'Stubhub' ? ' selected' : ''}>StubHub (SalesPro)</option>
          <option value="Viagogo"${platform === 'Viagogo' ? ' selected' : ''}>Viagogo</option>
          <option value="Seatiks"${platform === 'Seatiks' ? ' selected' : ''}>Seatiks (~20 tržišť)</option>
          <option value="SyncSeats"${platform === 'SyncSeats' ? ' selected' : ''}>SyncSeats (17 tržišť, koncept)</option>
        </select>${auto}
        ${platform === 'Seatiks' && !stLive
          ? `<div class="lst-ev lst-muted">Bez API: akci vybereš v Seatiks (Creation), sekci ověří jejich import</div>`
          : eventPicker(t, platform) + (platform === 'Seatiks' ? seatiksSectionPicker(t) : '')}
      </div>
      <div class="lst-market">
        ${vg ? `
        <div class="lst-market-label">Viagogo od</div>
        <div class="lst-market-val">${vg.price ? money(vg.price, vg.currency) : '—'}</div>
        <div class="lst-sub">${vg.total} nabídek${vg.section ? ` · sekce ${escapeHtml(vg.section)}: ${vg.sectionPrice ? 'od ' + money(vg.sectionPrice, vg.currency) + ` (${vg.sectionCount})` : 'nikdo'}` : ''}</div>
        ${m && m.price ? `<div class="lst-sub">StubHub od ${money(m.price, m.currency)}</div>` : ''}` : `
        <div class="lst-market-label">StubHub od</div>
        <div class="lst-market-val">${m && m.price ? money(m.price, m.currency) : '—'}</div>
        ${m && m.total ? `<div class="lst-sub">${m.total} nabídek</div>` : ''}`}
        ${window.__tikey ? window.__tikey.listingHtml(t) : ''}
        <button class="btn btn-sm lst-lookup" data-id="${t.id}" ${busy ? 'disabled' : ''}>${busy === 'search' ? 'Hledám…' : icon('search', 13) + ' Najít'}</button>
      </div>
      <div class="lst-form">
        <label class="lst-field"><span>Cena/ks (${escapeHtml(cur)})</span><input class="lst-price" type="number" min="0" step="0.01" value="${L.price || ''}" placeholder="${hint ? Math.round(hint) : ''}"></label>
        <label class="lst-field"><span>${platform === 'Seatiks' || platform === 'SyncSeats' ? 'Doručení' : 'Typ vstupenky'}</span><select class="lst-type">${typeOptions(platform, L.platform === platform ? L.ticketType : '', t)}</select></label>
      </div>
      <div class="lst-actions">
        ${platform === 'Seatiks' && !stLive
          ? `<button class="btn btn-primary btn-sm lst-st-copy" data-id="${t.id}" title="Zkopíruje řádky všech Seatiks vstupenek na tuto akci ve formátu Seatiks importu (Creation → Bulk import → vložit)">Kopírovat pro Seatiks</button>`
          : `<button class="btn btn-primary btn-sm lst-go" data-id="${t.id}" ${busy ? 'disabled' : ''}>${busy === 'prefill' ? (platform === 'Seatiks' || platform === 'SyncSeats' ? 'Ukládám…' : 'Vyplňuji…') : (platform === 'Seatiks' ? 'Zalistovat na Seatiks' : platform === 'SyncSeats' ? 'Koncept na SyncSeats' : 'Předvyplnit na ' + PLATFORM_LABEL[platform])}</button>`}
        ${L.status === 'prefilled' ? `<button class="btn btn-sm lst-done" data-id="${t.id}" title="Pokud se ID nenačetlo samo, zadej ho ručně">Uloženo ručně…</button>` : ''}
      </div>
    </div>`;
  }
  function autoResultHtml() {
    const r = ui.autoResult;
    if (!r) return '';
    if (r.seatiks) return `<div class="lst-compare">
      <div class="lst-compare-head">${icon('layers', 15)} Seatiks: zalistováno ${r.done.length}${r.failed.length ? `, nepovedlo se ${r.failed.length}` : ''}</div>
      ${r.done.map(x => `<div class="lst-cmp-row"><span class="lst-cmp-ev">${escapeHtml(x)}</span><span></span><span class="lst-cmp-issue">${icon('check', 13)} odesláno</span></div>`).join('')}
      ${r.failed.map(x => `<div class="lst-cmp-row bad"><span class="lst-cmp-ev">${escapeHtml(x)}</span><span></span><span class="lst-cmp-issue">${icon('alert', 13)} nezalistováno</span></div>`).join('')}
    </div>`;
    return `<div class="lst-compare">
      <div class="lst-compare-head">${icon('zap', 15)} Neaktivně zalistováno ${r.done.length}${r.failed.length ? `, nepovedlo se ${r.failed.length}` : ''} — ceny jsou 2× doporučené, zkontroluj je a zveřejni na tržišti</div>
      ${r.done.map(x => `<div class="lst-cmp-row"><span class="lst-cmp-ev">${escapeHtml(x)}</span><span></span><span class="lst-cmp-issue">${icon('check', 13)} uloženo, nezveřejněno</span></div>`).join('')}
      ${r.failed.map(x => `<div class="lst-cmp-row bad"><span class="lst-cmp-ev">${escapeHtml(x)}</span><span></span><span class="lst-cmp-issue">${icon('alert', 13)} nezalistováno</span></div>`).join('')}
    </div>`;
  }
  function compareHtml() {
    const c = ui.compare;
    if (!c) return '';
    if (c.loading) return `<div class="lst-compare"><div class="lst-muted">Načítám inzeráty z inv.viagogo…</div></div>`;
    if (c.error) return `<div class="lst-compare"><div class="lst-warn">${icon('alert', 14)} ${escapeHtml(c.error)}</div></div>`;
    const bad = c.rows.filter(r => r.issues.length);
    return `<div class="lst-compare">
      <div class="lst-compare-head">${icon('layers', 15)} Porovnání s Viagogem · ${c.rows.length} akcí, ${bad.length ? `<strong class="lst-bad">${bad.length} s rozdílem</strong>` : 'vše sedí'}</div>
      ${c.rows.map(r => `<div class="lst-cmp-row${r.issues.length ? ' bad' : ''}">
        <span class="lst-cmp-ev">${escapeHtml(r.e.name)} <span class="lst-muted">· ${r.day ? fmtDateCz(r.day) : ''} · ${escapeHtml(r.e.city || '')}</span></span>
        <span class="lst-cmp-num">nabízeno ${r.e.available} · prodáno ${r.e.sold} · k doručení ${r.e.pending}</span>
        <span class="lst-cmp-issue">${r.issues.length ? icon('alert', 13) + ' ' + escapeHtml(r.issues.join('; ')) : icon('check', 13) + ' sedí'}</span>
      </div>`).join('')}
    </div>`;
  }

  function render() {
    const box = document.getElementById('listingBody');
    if (!box) return;
    updateBadge();
    if (state.currentView !== 'listing') return;
    if (isWeb()) { box.innerHTML = '<div class="pl-empty">Zalistování předvyplňuje formuláře v panelech SalesPro a inv.viagogo — funguje jen v desktopové aplikaci.</div>'; return; }
    refreshSeatiksMode();
    const list = candidates();
    const f = ui.filter;
    const shown = list.filter(t => f === 'all' || platformOf(t) === f);
    const counts = { all: list.length, Stubhub: list.filter(t => platformOf(t) === 'Stubhub').length, Viagogo: list.filter(t => platformOf(t) === 'Viagogo').length,
      Seatiks: list.filter(t => platformOf(t) === 'Seatiks').length, SyncSeats: list.filter(t => platformOf(t) === 'SyncSeats').length };
    const chip = (k, l) => `<button class="lst-chip${f === k ? ' active' : ''}" data-filter="${k}">${l} <span>${counts[k]}</span></button>`;
    box.innerHTML = `
      <div class="lst-toolbar">
        <div class="lst-chips">${chip('all', 'Vše')}${chip('Stubhub', 'StubHub')}${chip('Viagogo', 'Viagogo')}${chip('Seatiks', 'Seatiks')}${counts.SyncSeats ? chip('SyncSeats', 'SyncSeats') : ''}</div>
        <div class="lst-tools">
          ${stLive ? `<button class="btn btn-sm" id="lstSeatiksAll" title="Zalistuje přes Seatiks API všechny vstupenky s platformou Seatiks, které mají cenu (akce a sekce se dohledají samy)">${icon('layers', 13)} Zalistovat na Seatiks (${counts.Seatiks})</button>` : ''}
          <button class="btn btn-sm" id="lstLookupAll">${icon('refresh', 13)} Načíst tržní ceny</button>
          <button class="btn btn-sm" id="lstTikey" title="Skutečné prodeje z Tikey (StubHub / Viagogo) ke všem neprodaným vstupenkám — přihlas se jednou v panelu Tikey">${icon('trend', 13)} Reálné prodeje (Tikey)</button>
          <button class="btn btn-sm" id="lstCompare">${icon('layers', 13)} Porovnat s Viagogem</button>
          <button class="btn btn-sm" id="lstAutoList" title="Uloží inzeráty jako NEAKTIVNÍ za 2× doporučenou cenu (vše v aktuálním filtru); zveřejníš je sám">${icon('zap', 13)} Zalistovat neaktivně (2× doporučená)</button>
        </div>
      </div>
      ${autoResultHtml()}
      ${compareHtml()}
      ${shown.length ? `<div class="lst-list">${shown.map(rowHtml).join('')}</div>`
        : `<div class="pl-empty">${list.length ? 'V tomhle filtru nic není.' : 'Všechny budoucí vstupenky jsou zalistované nebo prodané.'}</div>`}
      <p class="lst-footnote">StubHub a Viagogo: formulář se jen předvyplní — <strong>Uložit</strong> v panelu tržiště klikáš ty. Po uložení si TicketVault sám přečte ID inzerátu a vstupenku přepne na Zalistováno.
        <strong>Seatiks</strong> zalistuje rovnou přes API na ~20 tržišť (řada a místa skryté, nominální hodnota z nákupní ceny); prodeje ze Seatiks se zapíšou samy.
        <strong>SyncSeats</strong> uloží inzerát jako koncept (sekce, řada a místa, 17 tržišť) — zveřejníš ho v SyncSeats, nebo řekneš Claudovi „ano“; prodeje se zapíšou samy.</p>`;
  }

  function updateBadge() {
    const b = document.getElementById('navListingBadge');
    if (!b) return;
    const n = candidates().length;
    b.textContent = n; b.style.display = n ? '' : 'none';
  }

  function wire() {
    if (ui.wired) return;
    const box = document.getElementById('listingBody');
    if (!box) return;
    ui.wired = true;
    const T = id => (state.db.tickets || []).find(t => t.id === id);
    box.addEventListener('click', async e => {
      const chipEl = e.target.closest('.lst-chip');
      if (chipEl) { ui.filter = chipEl.dataset.filter; render(); return; }
      if (e.target.closest('#lstCompare')) { compareViagogo(); return; }
      if (e.target.closest('#lstTikey')) { if (window.__tikey) window.__tikey.refreshAll({ force: true }); return; }
      if (e.target.closest('#lstSeatiksAll')) {
        const st = candidates().filter(t => platformOf(t) === 'Seatiks');
        const ready = st.filter(t => (t.listing || {}).price > 0);
        if (!st.length) { toast('Žádná vstupenka nemá platformu Seatiks — přepni ji v řádku (výběr platformy)', 'info', 6000); return; }
        if (!ready.length) { toast('Zadej u vstupenek cenu za kus', 'error'); return; }
        const s = window.__seatiks ? await window.__seatiks.status().catch(() => null) : null;
        if (!s || !s.configured || s.error) { toast('Nejdřív nastav Seatiks API klíč (Nastavení → Seatiks)', 'error', 7000); return; }
        const where = s.mode === 'live' ? 'OSTŘE na tržiště' : 'do TESTOVACÍHO sandboxu (nic se nezveřejní)';
        if (!confirm(`Zalistovat ${ready.length} vstupenek na Seatiks ${where}?` + (st.length > ready.length ? `\n${st.length - ready.length} nemá cenu — přeskočí se.` : ''))) return;
        seatiksListAll(ready);
        return;
      }
      if (e.target.closest('#lstAutoList')) {
        const list = candidates().filter(t => ui.filter === 'all' || platformOf(t) === ui.filter);
        const ready = list.filter(t => recommendedPrice(t));
        if (!list.length) return;
        const skipped = list.length - ready.length;
        if (!confirm(`Uložit ${ready.length} inzerátů jako NEAKTIVNÍ za 2× doporučenou cenu?` + (skipped ? `\n${skipped} nemá doporučenou cenu — přeskočí se.` : '') + '\nNic se nezveřejní.')) return;
        autoList(ready);
        return;
      }
      if (e.target.closest('#lstLookupAll')) {
        const list = candidates().filter(t => ui.filter === 'all' || platformOf(t) === ui.filter);
        for (const t of list) await lookup(t, platformOf(t), true);
        toast('Tržní ceny načtené', 'success');
        return;
      }
      const btn = e.target.closest('button[data-id]');
      if (!btn) return;
      const t = T(btn.dataset.id);
      if (!t) return;
      if (btn.classList.contains('lst-st-copy')) seatiksCopy(t);
      else if (btn.classList.contains('lst-lookup')) { if (!(platformOf(t) === 'Seatiks' && !stLive)) lookup(t, platformOf(t)); }
      else if (btn.classList.contains('lst-go')) prefill(t);
      else if (btn.classList.contains('lst-done')) {
        const id = prompt(`ID inzerátu na ${PLATFORM_LABEL[platformOf(t)]} (nech prázdné, pokud ho nemáš):`, '');
        if (id !== null) markListed(t, id.trim(), false);
      }
    });
    box.addEventListener('change', async e => {
      const t = T(e.target.dataset.id || (e.target.closest('.lst-row') || {}).dataset?.id);
      if (!t) return;
      if (e.target.classList.contains('lst-platform')) {
        await patchTicket(t, { listing: { platform: e.target.value, platformManual: e.target.value !== defaultPlatform(t), eventId: '', eventName: '', ticketType: '', stSection: '', stSectionName: '' } });
        render();
        const stOffline = e.target.value === 'Seatiks' && !stLive; // no live API: nothing to look up (sandbox events are fictional)
        if (!stOffline && (!ui.search[t.id] || (e.target.value === 'Viagogo' && !ui.search[t.id].vg) || (e.target.value === 'Seatiks' && !ui.search[t.id].st) || (e.target.value === 'SyncSeats' && !ui.search[t.id].ss))) lookup(t, e.target.value, true);
      } else if (e.target.classList.contains('lst-st-section')) {
        const opt = e.target.selectedOptions[0];
        await patchTicket(t, { listing: { stSection: e.target.value, stSectionName: opt ? opt.textContent.split(' · ')[0] : '' } });
        render();
      } else if (e.target.classList.contains('lst-ev-select')) {
        const r = searchOf(t, platformOf(t));
        const ev = r && r.events.find(x => x.id === e.target.value);
        const patch = { eventId: e.target.value, eventName: ev ? ev.name : '' };
        if (ev && platformOf(t) === 'Seatiks') Object.assign(patch, await seatiksPrepare(t, ev.id));
        if (ev && platformOf(t) === 'Stubhub' && ev.minPrice) patch.market = { price: ev.minPrice, listPrice: ev.minListPrice, currency: ev.currency, total: ev.total, at: new Date().toISOString(), eventName: ev.name };
        if (ev && platformOf(t) === 'Viagogo') patch.vgMarket = await viagogoMarket(t, ev.id).catch(() => null);
        await patchTicket(t, { listing: patch });
        render();
      } else if (e.target.classList.contains('lst-price')) {
        await patchTicket(t, { listing: { price: parseFloat(e.target.value) || null } });
      } else if (e.target.classList.contains('lst-type')) {
        await patchTicket(t, { listing: { ticketType: e.target.value } });
      }
    });
  }

  window.renderListingPage = async function () {
    wire();
    render();
    await loadPL();
    render();
    if (waiting().length) startWatch();
  };
  window.updateListingBadge = function () { try { updateBadge(); } catch (_) { /* db not ready */ } };
  // Exposed for tests / console debugging.
  window.__listing = { isPremierLeague, platformOf, searchTerms, score, teamKeys, recommendedPrice, autoList, candidates, loadPL, isFootball };
})();
