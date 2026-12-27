'use strict';
// Read-only snapshot for the morning-check agent (Claude scheduled task, Michal 14. 12. 2026):
// what is unlisted, what burns (event soon, unsold), what is sold but not delivered, what SyncSeats waits for.
// No AI, no writes — the agent turns this into a list for Michal to approve.
//   node src/cli.js agent-report            → JSON on stdout
const store = require('./store');

const DAY = 86400000;
const OPEN = new Set(['available', 'listed']);
const dayOf = t => String(t.eventDate || '').slice(0, 10);
const daysTo = (t, now) => Math.floor((Date.parse(dayOf(t)) - Date.parse(new Date(now).toISOString().slice(0, 10))) / DAY);
const brief = (t, now) => ({ id: t.id, event: t.eventName, date: dayOf(t), time: t.eventTime || null, days: daysTo(t, now),
  section: t.section || '', row: t.row || '', seat: t.seat || '', qty: Number(t.quantity) || 1, status: t.status,
  cost: t.purchasePrice, currency: t.currency, account: t.account || '',
  listing: t.listing ? { platform: t.listing.platform || null, status: t.listing.status || null, price: t.listing.price ?? null, currency: t.listing.currency || null } : null });

// How a sold ticket gets to the buyer (Michal 17. 12.): PDFs and club passes we can send; Ticketmaster
// transfers go through Silently (Transfer task, Michal fills the buyer in on the Silently page and confirms).
const SEATLABS_CLUB = /arsenal|manchester city|man city|manchester united|man utd|tottenham|spurs|chelsea|fulham|newcastle|bayern/i;
function deliveryMethod(t) {
  const plat = String(t.purchasePlatform || '');
  if ((t.files || []).some(f => /\.pdf$/i.test(f.name || ''))) return 'PDF z e-mailu';
  if (/ticketmaster/i.test(plat) && /crystal palace/i.test(t.eventName || '')) return 'SeatLabs z Wallet odkazu v e-mailu (Palace) – odkaz neotvírat';
  if (SEATLABS_CLUB.test(plat)) return 'SeatLabs (' + plat + ')';
  if (/ticketmaster/i.test(plat)) return 'Převod Ticketmaster přes Silently (účet ' + (t.account || '?') + ')';
  return 'ručně (' + (plat || 'neznámý zdroj') + ')';
}

// tickets: TicketVault tickets; ss: { listings: [...], sales: [...] } from the SyncSeats API (empty when no key).
function buildReport(tickets, ss, now = Date.now()) {
  const future = tickets.filter(t => dayOf(t) && daysTo(t, now) >= 0);
  const ssById = new Map((ss.listings || []).map(l => [String(l.id), l]));
  const out = { at: new Date(now).toISOString(), unlisted: [], burning: [], undelivered: [], syncseatsMismatch: [], syncseatsSales: [], syncseatsActions: [], newPurchases: [] };
  for (const t of future) {
    if (t.personal) continue;
    const b = brief(t, now);
    const ssId = (t.externalIds || {}).syncseatsListingId;
    if (t.status === 'available' && !(t.listing && t.listing.status === 'listed')) out.unlisted.push(b);
    if (OPEN.has(t.status) && b.days <= 3) out.burning.push(b);
    if (t.status === 'sold' && b.days <= 5) out.undelivered.push({ ...b, buyer: t.buyerName || '', buyerEmail: t.buyerEmail || '', platform: t.platform || '', draftAt: (t.delivery || {}).draftAt || null, method: deliveryMethod(t) });
    if (ssId && OPEN.has(t.status)) {
      const l = ssById.get(String(ssId));
      if (!l) out.syncseatsMismatch.push({ ...b, problem: 'listing na SyncSeats neexistuje (smazaný / akce skončila)' });
      else if (l.status === 'draft' && t.status === 'listed') out.syncseatsMismatch.push({ ...b, problem: 'v DB zalistováno, na SyncSeats jen koncept' });
    }
  }
  for (const s of ss.sales || []) out.syncseatsSales.push({ id: s.id, event: s.event && s.event.name, qty: s.quantity, section: s.section, row: s.row, seats: s.seats,
    marketplace: s.marketplace && s.marketplace.name, deliverBy: s.deliver_by, hoursLeft: s.deliver_by ? Math.round((Date.parse(s.deliver_by) - now) / 3600000) : null });
  for (const l of ss.listings || []) for (const m of l.marketplaces || []) {
    if (m.status === 'needs_action' && m.action) out.syncseatsActions.push({ listingId: l.id, event: l.event && l.event.name, section: l.section, marketplaceId: m.id,
      marketplace: m.name, kind: m.action.kind, options: (m.action.options || []).map(o => o.id) });
  }
  out.newPurchases = tickets.filter(t => Date.parse(t.created || 0) > now - DAY).map(t => brief(t, now));
  for (const k of ['unlisted', 'burning', 'undelivered']) out[k].sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

async function ssAll(key, path) {
  let rows = [], cursor = null;
  for (let i = 0; i < 20; i++) {
    const q = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
    const r = await fetch(`https://www.syncseats.com/api/v1${path}${path.includes('?') ? '&' : '?'}${q}`, { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`SyncSeats ${path} ${r.status}`);
    const d = await r.json();
    rows = rows.concat(d.data || []);
    cursor = d.next_cursor || (d.pagination && d.pagination.next_cursor);
    if (!cursor || !(d.data || []).length) break;
  }
  return rows;
}

async function run(username = 'msmida') {
  const u = store.loadUsers().find(x => x.username === username);
  if (!u) throw new Error('user not found: ' + username);
  const key = u.syncseatsKey;
  const ss = key && /^ssapi_live_/.test(key)
    ? { listings: await ssAll(key, '/listings'), sales: await ssAll(key, '/sales?status=awaiting_delivery') }
    : { listings: [], sales: [] };
  // list endpoint may omit marketplaces; fetch details only for live/queued listings
  for (const l of ss.listings) if (!l.marketplaces && /live|queued|partially/.test(l.status)) {
    const r = await fetch('https://www.syncseats.com/api/v1/listings/' + l.id, { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(20000) });
    if (r.ok) Object.assign(l, await r.json());
  }
  return buildReport(store.loadBucket(u.dataKey).tickets, ss);
}

module.exports = { buildReport, run, deliveryMethod };
