'use strict';
// SyncSeats (1.23) — one listing on 17 marketplaces (Viagogo, StubHub, Ticketmaster, …).
// Seller API: https://www.syncseats.com/api/v1 (Bearer ssapi_test_… sandbox / ssapi_live_…), spec at /api/v1/openapi.json.
// The key lives only here, on the user record (users.json, never sent back to the app).
//   - sales + payouts: polled every 5 minutes (GET /v1/sales) and fed through the normal sale ingest
//     (auto-apply by order / listing id or event+date, buyer, payout state). Plain HTTP, no AI tokens.
const store = require('./store');

const BASE = 'https://www.syncseats.com/api/v1';
const POLL_MINUTES = 5;

class SyncSeatsError extends Error {
  // 424, not 502: the Cloudflare tunnel swaps 502 bodies for its own HTML page, the app would see no reason.
  constructor(message, status = 424, code = null) { super(message); this.status = status; this.code = code; }
}

function keyOf(user) { return (user && user.syncseatsKey) || ''; }
const isTestKey = key => /^ssapi_test_/.test(key || '');
const hint = key => key ? key.slice(0, 11) + '…' + key.slice(-4) : '';

async function api(key, method, path, body, query, headers) {
  if (!key) throw new SyncSeatsError('SyncSeats API klíč není nastavený.', 400, 'no_key');
  const qs = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString() : '';
  let res;
  try {
    res = await fetch(BASE + path + qs, {
      method, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json', ...(headers || {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000)
    });
  } catch (e) { throw new SyncSeatsError('SyncSeats nedostupný: ' + e.message, 424, 'network'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = data.error || {};
    throw new SyncSeatsError(`SyncSeats ${res.status}: ${err.message || err.code || 'chyba'}`, res.status === 401 || res.status === 403 ? 400 : 424, err.code || null);
  }
  return data;
}

// ---- key management ------------------------------------------------------------------
async function status(user) {
  const key = keyOf(user);
  if (!key) return { configured: false };
  try {
    const me = await api(key, 'GET', '/me');
    return { configured: true, hint: hint(key), mode: me.mode, scopes: me.usable_scopes || me.scopes || [], syncedAt: user.syncseatsSyncedAt || null };
  } catch (e) { return { configured: true, hint: hint(key), error: e.message }; }
}
async function setKey(user, key) {
  key = String(key || '').trim();
  if (!key) {
    await store.updateUsers(us => { const u = us.find(x => x.id === user.id); delete u.syncseatsKey; delete u.syncseatsSyncedAt; });
    return { configured: false };
  }
  if (!/^ssapi_(test|live)_[A-Za-z0-9_-]{8,}$/.test(key)) throw new SyncSeatsError('Tohle nevypadá jako SyncSeats klíč (ssapi_test_… nebo ssapi_live_…).', 400);
  const me = await api(key, 'GET', '/me');
  await store.updateUsers(us => { const u = us.find(x => x.id === user.id); u.syncseatsKey = key; u.syncseatsMode = me.mode; });
  return { configured: true, hint: hint(key), mode: me.mode, scopes: me.usable_scopes || me.scopes || [] };
}

// ---- catalog ---------------------------------------------------------------------------
async function searchEvents(user, q) {
  const d = await api(keyOf(user), 'GET', '/events', null, { q: q.q, date_from: q.from, date_to: q.to, limit: 50 });
  return (d.data || []).filter(e => e.listable !== false).map(e => ({ id: e.id, name: e.name, date: e.starts_at_local, venue: e.venue, city: e.city, country: e.country }));
}

// ---- listing (always a draft: Michal publishes in SyncSeats himself) -----------------------
const TYPES = ['eticket', 'mobile', 'mobile_transfer'];
const SPLITS = ['any', 'no_singles', 'none', 'pairs'];
const money = (n, currency) => ({ amount: (Math.round(Number(n) * 100) / 100).toFixed(2), currency });

// AXS, Gametime, SeatGeek, … take sections of at most 18 characters: "Sektor C-Oberrang – Block 131" → "Block 131".
function shortSection(s) {
  s = String(s).trim();
  if (s.length <= 18) return s;
  const b = s.match(/\b(block|blok|sektor|section|sec)\s*([A-Za-z]?\d+(?:\.\d+)?[A-Za-z]?)/gi);
  return (b ? b[b.length - 1] : s).slice(0, 18);
}

// body: { ticketId, eventId, eventName, quantity, price, currency (EUR|USD), faceValue, cost, ticketType, split }
function draftBody(t, b) {
  const quantity = parseInt(b.quantity, 10), price = Number(b.price);
  if (!/^[a-f0-9]{24}$/.test(String(b.eventId || ''))) throw new SyncSeatsError('Chybí akce z katalogu SyncSeats.', 400);
  if (!(quantity > 0 && quantity <= 50) || !(price > 0)) throw new SyncSeatsError('Chybí počet nebo cena.', 400);
  const currency = b.currency === 'USD' ? 'USD' : 'EUR';
  // Seated like on the marketplaces themselves: real row + seats (Michal, 17. 11.). Without both the API
  // only knows standing tickets (`quantity`, row "GA"), so that stays the fallback.
  const seats = require('./ingest/sales').seatList(t.seat) || [];
  const seated = t.row && seats.length === quantity && seats.every(s => /^[A-Za-z0-9]{1,10}$/.test(s));
  const group = {
    ...(seated ? { row: String(t.row).trim().slice(0, 20), seats } : { quantity }), price_per_ticket: money(price, currency),
    ticket_type: TYPES.includes(b.ticketType) ? b.ticketType : 'mobile_transfer',
    split: SPLITS.includes(b.split) ? b.split : (quantity > 1 ? 'no_singles' : 'any'),
    reference: String(t.id).slice(0, 100), internal_note: `TicketVault ${t.id}`.slice(0, 500)
  };
  if (t.section) group.section = shortSection(t.section);
  if (Number(b.faceValue) > 0) group.face_value = money(b.faceValue, currency);
  if (Number(b.cost) > 0) group.cost_per_ticket = money(b.cost, currency);
  return { event_id: String(b.eventId), publish: false, listings: [group] };
}

async function listTicket(user, body) {
  const b = body || {};
  if (!b.ticketId) throw new SyncSeatsError('Chybí vstupenka.', 400);
  const t = store.loadBucket(user.dataKey).tickets.find(x => x.id === b.ticketId);
  if (!t) throw new SyncSeatsError('Vstupenka nenalezena.', 404);
  if ((t.externalIds || {}).syncseatsListingId) throw new SyncSeatsError('Vstupenka už na SyncSeats je.', 409);
  const req = draftBody(t, b);
  const key = keyOf(user);
  // Idempotency-Key per ticket + content: a retry returns the first draft, a changed price is a new request.
  const r = await api(key, 'POST', '/listings', req, null, { 'Idempotency-Key': 'tv-' + String(t.id).slice(0, 60) + '-' + require('crypto').createHash('sha1').update(JSON.stringify(req)).digest('hex').slice(0, 16) });
  const item = (r.listings || [])[0];
  if (!item) {
    const s = (r.skipped || [])[0] || {};
    throw new SyncSeatsError('SyncSeats inzerát odmítl: ' + (s.message || s.code || 'neznámá chyba'), 400, s.code || null);
  }
  const now = new Date().toISOString();
  const info = { listingId: item.id, status: item.status, eventId: req.event_id, eventName: b.eventName || (item.event && item.event.name) || null,
    section: item.section || null, quantity: item.quantity, price: item.price_per_ticket, marketplaces: (item.marketplaces || []).length, at: now };
  // Sandbox key: the draft lives only in SyncSeats' sandbox, the real ticket stays as it is.
  const test = isTestKey(key);
  const saved = await store.updateBucket(user.dataKey, d => {
    const x = d.tickets.find(y => y.id === t.id);
    if (!x) return null;
    if (test) x.listing = { ...(x.listing || {}), syncseatsTest: info };
    else {
      x.externalIds = { ...(x.externalIds || {}), syncseatsListingId: String(item.id) };
      x.listing = { ...(x.listing || {}), platform: 'SyncSeats', status: 'prefilled', inactive: true, price: Number(b.price), currency: req.listings[0].price_per_ticket.currency,
        listingId: String(item.id), prefilledAt: now, syncseats: info };
    }
    x.updated = x._serverAt = now;
    return x;
  });
  return { ok: true, test, status: item.status, listingId: item.id, marketplaces: info.marketplaces, ticket: saved };
}
// ---- publish: a draft made by listTicket → on sale (Jarvis 2, after Michal's yes to this listing) ----------
// POST /listings/{id}/publish; the 5-minute sync then marks the ticket "listed" (applyListingStates) – we run it right away.
async function publishTicket(user, body) {
  const b = body || {};
  if (!b.ticketId) throw new SyncSeatsError('Chybí vstupenka.', 400);
  const t = store.loadBucket(user.dataKey).tickets.find(x => x.id === b.ticketId);
  if (!t) throw new SyncSeatsError('Vstupenka nenalezena.', 404);
  const key = keyOf(user);
  const id = (t.externalIds || {}).syncseatsListingId || (isTestKey(key) && t.listing && t.listing.syncseatsTest && t.listing.syncseatsTest.listingId);
  if (!id) throw new SyncSeatsError('Vstupenka nemá koncept na SyncSeats – nejdřív ji zalistuj.', 409);
  const item = await api(key, 'POST', '/listings/' + encodeURIComponent(id) + '/publish', null, null, { 'Idempotency-Key': 'tv-pub-' + String(id).slice(0, 60) });
  await pollUser(user).catch(e => console.warn('[syncseats] po zveřejnění', e.message));
  return { ok: true, listingId: id, status: item && item.status, marketplaces: ((item && item.marketplaces) || []).map(m => ({ name: m.name, status: m.status })) };
}
// ---- delivery (one click in Jarvis / TicketVault, always started by Michal – never automatic) ----------
// body: { ticketId, files?: [names from ticket.files], transfer_links?: [url], wallet_links?: [{apple, google}],
//         buyer_note?, note?, method? = 'transfer_link' }. SyncSeats wants at least one file (ticket PDF or screenshot).
const NOT_A_TICKET = /rechnung|invoice|faktura|receipt|beleg|quittung|confirmation|bestätigung/i;
const MIME = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', pkpass: 'application/vnd.apple.pkpass' };
async function deliverTicket(user, body) {
  const b = body || {};
  if (!b.ticketId) throw new SyncSeatsError('Chybí vstupenka.', 400);
  const t = store.loadBucket(user.dataKey).tickets.find(x => x.id === b.ticketId);
  if (!t) throw new SyncSeatsError('Vstupenka nenalezena.', 404);
  const key = keyOf(user);
  if (!/^ssapi_live_/.test(key)) throw new SyncSeatsError('Doručení jde jen s ostrým klíčem SyncSeats.', 409);
  const ext = t.externalIds || {};
  const sales = ((await api(key, 'GET', '/sales', null, { status: 'awaiting_delivery', limit: 100 })).data || [])
    .filter(s => String(s.id) === String(ext.syncseatsOrderId || '') || (ext.syncseatsListingId && String(s.listing_id) === String(ext.syncseatsListingId)));
  if (sales.length !== 1) throw new SyncSeatsError(sales.length ? 'Ke vstupence sedí víc prodejů – doruč ručně v SyncSeats.' : 'Na SyncSeats není prodej čekající na doručení pro tuhle vstupenku.', 409);
  const sale = sales[0];
  const names = Array.isArray(b.files) ? b.files : [];
  const bad = names.filter(n => NOT_A_TICKET.test(n));
  if (bad.length) throw new SyncSeatsError('Tohle nejsou lístky: ' + bad.join(', '), 400);
  const files = names.map(n => {
    const f = (t.files || []).find(x => x.name === n);
    if (!f) throw new SyncSeatsError('Soubor u vstupenky není: ' + n, 404);
    const p = store.filePath(user.dataKey, f.inboxId, f.name);
    const type = MIME[String(n).split('.').pop().toLowerCase()];
    if (!type) throw new SyncSeatsError('Nepodporovaný typ souboru: ' + n, 400);
    return { name: n, type, buf: require('fs').readFileSync(p) };
  });
  // A screenshot made by the caller (e.g. Jarvis captures the SeatLabs link page) – SyncSeats wants a file with links too.
  for (const f of (Array.isArray(b.inline_files) ? b.inline_files : []).slice(0, 10)) {
    const type = MIME[String(f.name || '').split('.').pop().toLowerCase()];
    if (!type || !f.base64) throw new SyncSeatsError('Neplatný přiložený soubor: ' + (f.name || '?'), 400);
    if (NOT_A_TICKET.test(f.name)) throw new SyncSeatsError('Tohle nejsou lístky: ' + f.name, 400);
    files.push({ name: String(f.name), type, buf: Buffer.from(String(f.base64), 'base64') });
  }
  if (!files.length) throw new SyncSeatsError('SyncSeats chce aspoň jeden soubor (PDF lístku nebo snímek).', 400);
  const transfer = (b.transfer_links || []).filter(Boolean), wallet = (b.wallet_links || []).filter(w => w && (w.apple || w.google));
  const up = await api(key, 'POST', `/sales/${sale.id}/delivery/uploads`, { files: files.map(f => ({ content_type: f.type, size: f.buf.length })) }, null, { 'Idempotency-Key': `tv-up-${sale.id}-${files.length}` });
  for (let i = 0; i < (up.uploads || []).length; i++) {
    const x = up.uploads[i];
    const r = await fetch(x.upload_url, { method: x.method || 'PUT', headers: x.headers, body: files[i].buf, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new SyncSeatsError(`Nahrání souboru ${files[i].name} selhalo (${r.status}).`, 424);
  }
  const req = { method: b.method || 'transfer_link', upload_ids: (up.uploads || []).map(x => x.id),
    ...(transfer.length ? { transfer_links: transfer } : {}), ...(wallet.length ? { wallet_links: wallet } : {}),
    ...(b.buyer_note ? { buyer_note: String(b.buyer_note).slice(0, 300) } : {}), ...(b.note ? { note: String(b.note).slice(0, 500) } : {}) };
  const d = await api(key, 'POST', `/sales/${sale.id}/delivery`, req, null, { 'Idempotency-Key': `tv-del-${sale.id}-` + require('crypto').createHash('sha1').update(JSON.stringify(req)).digest('hex').slice(0, 12) });   // content in the key: a corrected retry is a new request
  const now = new Date().toISOString();
  await store.updateBucket(user.dataKey, db => {
    const x = db.tickets.find(y => y.id === t.id);
    if (!x) return null;
    x.status = 'delivered';
    // SeatLabs order ids go to delivery.links so the app never hands the same link to another buyer (usedOrderIds)
    const seatlabs = (Array.isArray(b.order_ids) ? b.order_ids : []).filter(Boolean).map(id => ({ orderId: String(id) }));
    x.delivery = { ...(x.delivery || {}), deliveredAt: now, via: 'SyncSeats API', saleId: String(sale.id), files: names, links: [...((x.delivery && x.delivery.links) || []), ...seatlabs], linkCount: transfer.length + wallet.length };
    x.updated = x._serverAt = now;
    return x;
  });
  return { ok: true, saleId: sale.id, status: d && d.status, marketplace: sale.marketplace && sale.marketplace.name };
}
// ---- sales -----------------------------------------------------------------------------
function stagesOf(sale) {
  if (sale.status === 'cancelled' || sale.status === 'failed') return ['cancelled'];
  const out = ['sold'];
  if (sale.status === 'delivered' || sale.delivered_at) out.push('delivered');
  if (sale.payout && sale.payout.status === 'paid') out.push('paid');
  return out;
}
const num = m => (m && m.amount != null ? Number(m.amount) : null);
function parsedFor(sale, stage) {
  const p = sale.payout || {};
  // payouts are sent in EUR; amount_eur is fixed once the marketplace paid, before that the USD figure
  const money = p.amount_eur || p.amount || null;
  const total = num(money);
  const r = sale.recipient || {};
  const ev = sale.event || {};
  return {
    success: true, kind: 'sale', platform: 'SyncSeats', saleStage: stage,
    event: ev.name || null, eventDate: ev.starts_at ? String(ev.starts_at).slice(0, 10) : null, venue: ev.venue || null,
    section: sale.section || null, row: sale.row || null, seat: (sale.seats || []).join(', ') || null,
    quantity: sale.quantity || null, pricePerTicket: total != null && sale.quantity ? +(total / sale.quantity).toFixed(2) : null,
    totalAmount: total, currency: money ? money.currency : null,
    orderId: String(sale.id), listingId: sale.listing_id || null, purchaseDate: String(sale.sold_at || '').slice(0, 10) || null,
    buyerName: r.name || null, buyerEmail: r.email || null, accountEmail: null, confidence: 1, parser: 'syncseats-api',
    notes: `SyncSeats${sale.marketplace && sale.marketplace.name ? ' via ' + sale.marketplace.name : ''} · obj. ${sale.id}${sale.deliver_by ? ' · doručit do ' + String(sale.deliver_by).slice(0, 16).replace('T', ' ') : ''}`,
    ticketNumbers: []
  };
}

let polling = false;
// Drafts Michal published in SyncSeats → the ticket becomes listed. listings: id → Listing from GET /listings/{id}.
const ON_SALE = ['live', 'partially_sold', 'queued', 'pending_event'];
function applyListingStates(db, listings, now = new Date().toISOString()) {
  let marked = 0;
  for (const t of db.tickets) {
    const l = listings[(t.externalIds || {}).syncseatsListingId];
    if (!l || String(t.status || 'available').toLowerCase() !== 'available' || !ON_SALE.includes(l.status)) continue;
    const price = l.price_per_ticket || {};
    t.status = 'listed';
    t.platform = 'SyncSeats';
    t.listing = { ...(t.listing || {}), platform: 'SyncSeats', status: 'listed', inactive: false, listingId: l.id, listedAt: now, syncedFrom: 'syncseats',
      syncseats: { ...((t.listing || {}).syncseats || {}), status: l.status, price } };
    t.updated = t._serverAt = now;
    marked++;
  }
  return marked;
}
async function syncListings(user, key) {
  if (isTestKey(key)) return 0; // sandbox drafts never touch real tickets
  const ids = store.loadBucket(user.dataKey).tickets
    .filter(t => String(t.status || 'available').toLowerCase() === 'available' && (t.externalIds || {}).syncseatsListingId)
    .map(t => t.externalIds.syncseatsListingId);
  if (!ids.length) return 0;
  const listings = {};
  for (const id of ids) listings[id] = await api(key, 'GET', '/listings/' + encodeURIComponent(id)).catch(() => null);
  let marked = 0;
  await store.updateBucket(user.dataKey, db => { marked = applyListingStates(db, listings); });
  return marked;
}

// Marketplaces waiting for a fan section / category (Michal 18. 12.: must not wait for the morning agent).
// fan_section by rule (away-sounding section → away, else home); category/seating by the cheap model; unsure = left alone.
const AWAY = /g(a|ä)st|away|guest|visitor|hostu|hoste/i;
function fanOption(section, options) {
  const away = AWAY.test(section);
  return options.find(o => (away ? /^away/i : /^home fans?$/i).test(o)) || options.find(o => (away ? /away|visitor/i : /home/i).test(o)) || null;
}
const choiceTried = new Map();   // listing|marketplace|kind -> time of an unsure answer (retry after 6 h)
async function autoChoices(user, key) {
  if (isTestKey(key)) return 0;
  const tickets = store.loadBucket(user.dataKey).tickets.filter(t => /^(available|listed)$/i.test(t.status || 'available') && (t.externalIds || {}).syncseatsListingId);
  let done = 0;
  for (const t of tickets) {
    const id = t.externalIds.syncseatsListingId;
    let l = await api(key, 'GET', '/listings/' + encodeURIComponent(id)).catch(() => null);
    for (const m of (l && l.marketplaces) || []) {
      if (m.status !== 'needs_action' || !m.action || !(m.action.options || []).length) continue;
      const k = `${id}|${m.id}|${m.action.kind}`;
      if (Date.now() - (choiceTried.get(k) || 0) < 6 * 3600000) continue;
      const options = m.action.options.map(o => o.id);
      const section = [t.section, l.section].filter(Boolean).join(' / ');
      const pick = m.action.kind === 'fan_section' ? fanOption(section, options)
        : await require('./ingest/llm').pickOption({ event: (l.event && l.event.name) || t.eventName, venue: (l.event && l.event.venue) || t.venue,
          section, row: t.row, kind: m.action.kind, marketplace: m.name, options }).catch(e => { console.warn('[syncseats] choice llm', e.message); return null; });
      if (!pick) { choiceTried.set(k, Date.now()); console.log(`[syncseats] choice ${m.name} ${m.action.kind} for ${t.eventName} ${section}: unsure, left for Michal`); continue; }
      l = await api(key, 'GET', '/listings/' + encodeURIComponent(id)).catch(() => l);
      const r = await api(key, 'POST', `/listings/${id}/marketplaces/${m.id}/choice`, { kind: m.action.kind, option_id: pick }, null, { 'If-Match': l.version })
        .catch(e => { console.warn('[syncseats] choice', e.message); return null; });
      if (r) require('./ingest/llm').rememberChoice({ venue: (l.event && l.event.venue) || t.venue || '', section, marketplace: m.name, kind: m.action.kind, option: pick, at: new Date().toISOString() });
      if (r) { done++; console.log(`[syncseats] choice ${m.name} ${m.action.kind} = ${pick} (${t.eventName}, ${section})`); }
    }
  }
  return done;
}

async function pollUser(user) {
  const key = keyOf(user);
  if (!key) return { skipped: true };
  const listed = await syncListings(user, key).catch(e => { console.warn('[syncseats] listings', e.message); return 0; });
  await autoChoices(user, key).catch(e => console.warn('[syncseats] choices', e.message));
  const purchases = isTestKey(key) ? 0 : await require('./syncseats-inventory').syncPurchases(user, key, api, searchEvents)
    .catch(e => { console.warn('[syncseats] inventory', e.message); return 0; });
  const { ingestSale } = require('./ingest/pipeline');
  const since = new Date(Date.now() - 60 * 86400000).toISOString();
  const sales = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const r = await api(key, 'GET', '/sales', null, { sold_since: since, limit: 100, cursor });
    sales.push(...(r.data || []));
    if (!r.has_more || !r.next_cursor) break;
    cursor = r.next_cursor;
  }
  const log = entry => store.appendIngestLog({ ...entry, at: new Date().toISOString(), mailbox: 'syncseats' });
  // Sandbox sales are simulated: only those on a listing some ticket carries are applied.
  const known = new Set(store.loadBucket(user.dataKey).tickets.map(t => (t.externalIds || {}).syncseatsListingId).filter(Boolean));
  const relevant = s => !isTestKey(key) || known.has(s.listing_id);
  let applied = 0;
  for (const sale of sales.filter(relevant).sort((a, b) => String(a.sold_at).localeCompare(String(b.sold_at)))) {
    for (const stage of stagesOf(sale)) {
      const parsed = parsedFor(sale, stage);
      const mail = { date: new Date(sale.sold_at || Date.now()), from: 'SyncSeats API', to: '', subject: `SyncSeats ${stage}: ${parsed.event || ''} · ${parsed.quantity || '?'} ks · obj. ${parsed.orderId}`, messageId: `syncseats-${sale.id}-${stage}` };
      const r = await ingestSale(mail, parsed, { owner: user, dataKey: user.dataKey, mailboxName: 'syncseats' }, null, log).catch(e => ({ error: e.message }));
      if (r && r.result === 'applied') applied++;
    }
  }
  await store.updateUsers(us => { const u = us.find(x => x.id === user.id); if (u) u.syncseatsSyncedAt = new Date().toISOString(); });
  return { sales: sales.length, applied, listed, purchases };
}
async function pollAll() {
  if (polling) return;
  polling = true;
  try {
    for (const u of store.loadUsers().filter(x => x.syncseatsKey)) {
      try { await pollUser(u); } catch (e) { console.warn('[syncseats]', u.username, e.message); }
    }
  } finally { polling = false; }
}
function startPoller() {
  setTimeout(pollAll, 30000);
  setInterval(pollAll, POLL_MINUTES * 60000);
}

module.exports = { status, setKey, searchEvents, listTicket, publishTicket, deliverTicket, pollUser, startPoller, keyOf, isTestKey, SyncSeatsError, _stagesOf: stagesOf, _parsedFor: parsedFor, _draftBody: draftBody, _shortSection: shortSection, _applyListingStates: applyListingStates, _fanOption: fanOption };
