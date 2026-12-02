'use strict';
// New purchases in TicketVault → SyncSeats inventory (Michal, 2. 12. 2026): every purchase except
// Premier League matches (those are sold through StubHub). Bookkeeping only — nothing is listed or
// priced here; Michal lists from SyncSeats or from Zalistování. Runs in the SyncSeats 5-minute poll.
const store = require('./store');

const SINCE = '2026-12-02T00:00:00Z';          // only purchases created from the day this was switched on
const PL_ICS = 'https://ics.ecal.com/ecal-sub/6a3519364773ef0002bc3f9b/English%20Premier%20League.ics';
const PL_TTL = 12 * 3600000;
const DAY = 86400000;

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
// Same club, different spellings (ICS feed, ticket shops, marketplaces).
const ALIASES = [['manchester united', 'man utd', 'man united'], ['manchester city', 'man city'], ['tottenham hotspur', 'tottenham', 'spurs'],
  ['wolverhampton wanderers', 'wolves', 'wolverhampton'], ['brighton and hove albion', 'brighton'], ['west ham united', 'west ham'],
  ['nottingham forest', 'nottm forest', 'forest'], ['newcastle united', 'newcastle'], ['leeds united', 'leeds'], ['afc bournemouth', 'bournemouth'],
  ['crystal palace', 'palace'], ['aston villa', 'villa'], ['sheffield united', 'sheffield utd'], ['leicester city', 'leicester'], ['ipswich town', 'ipswich']];
function teamKeys(team) {
  const n = norm(team).replace(/\b(fc|afc)\b/g, '').replace(/\s+/g, ' ').trim();
  const g = ALIASES.find(a => a.some(x => x === n || n.includes(x) || x.includes(n)));
  return g || [n.split(' ')[0]];
}
const hasTeam = (name, team) => teamKeys(team).some(k => (' ' + name + ' ').includes(' ' + k + ' '));

function parseIcs(raw) {
  const out = [];
  let cur = null;
  for (const line of String(raw).replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n')) {
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT') {
      const s = String((cur && cur.SUMMARY) || '').replace(/^(?:Premier League|PL|EPL)\s*[:\-–]\s*/i, '').replace(/\s*[([][^)\]]*[)\]]\s*$/, '');
      const m = s.match(/^(.+?)\s+(?:v|vs|vs\.|versus|x|–|-)\s+(.+)$/i);
      const d = String((cur && cur.DTSTART) || '').match(/(\d{4})(\d{2})(\d{2})/);
      if (m && d) out.push({ home: m[1].trim(), away: m[2].trim(), date: `${d[1]}-${d[2]}-${d[3]}` });
      cur = null; continue;
    }
    if (!cur) continue;
    const i = line.indexOf(':');
    if (i > 0) { const k = line.slice(0, i).split(';')[0].toUpperCase(); if (k === 'SUMMARY' || k === 'DTSTART') cur[k] = line.slice(i + 1); }
  }
  return out;
}
let plCache = null;
async function plFixtures() {
  if (plCache && Date.now() - plCache.at < PL_TTL) return plCache.fixtures;
  const res = await fetch(PL_ICS, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('PL ICS ' + res.status);
  const fixtures = parseIcs(await res.text());
  if (!fixtures.length) throw new Error('PL ICS empty');
  plCache = { at: Date.now(), fixtures };
  return fixtures;
}
// Premier League = the name says so, or both teams of a PL fixture within a day (matches get moved for TV).
function isPremierLeague(t, fixtures) {
  if (/premier league/i.test(`${t.eventName || ''} ${t.notes || ''}`)) return true;
  const name = norm(t.eventName), d = Date.parse(String(t.eventDate || '').slice(0, 10));
  return fixtures.some(f => hasTeam(name, f.home) && hasTeam(name, f.away) && !(Math.abs(Date.parse(f.date) - d) > DAY));
}

function candidates(db) {
  return db.tickets.filter(t => {
    const e = t.externalIds || {};
    return String(t.created || '') >= SINCE && !e.syncseatsInventoryId && !e.syncseatsListingId
      && !['cancelled', 'deleted'].includes(String(t.status || '').toLowerCase()) && t.eventName && t.eventDate;
  });
}

function inventoryBody(t, eventRef) {
  const { seatList } = require('./ingest/sales');
  const qty = Number(t.quantity) || 1;
  const seats = seatList(t.seat) || [];
  const body = { event: eventRef, note: `TicketVault ${t.id}${t.account ? ' · účet ' + t.account : ''}`.slice(0, 5000) };
  if (seats.length === qty) body.seats = seats; else body.quantity = qty;
  if (t.section) body.section = String(t.section).slice(0, 100);
  if (t.row) body.row = String(t.row).slice(0, 50);
  const purchase = {};
  if (t.purchasePlatform) purchase.platform = String(t.purchasePlatform).slice(0, 100);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(t.purchaseDate || ''))) purchase.date = t.purchaseDate;
  // shortcut: only EUR/USD/GBP amounts are sent (SyncSeats takes no others); CZK purchases go without a cost.
  if (Number(t.purchasePrice) > 0 && ['EUR', 'USD', 'GBP'].includes(t.currency)) purchase.amount = { amount: (Math.round(t.purchasePrice * qty * 100) / 100).toFixed(2), currency: t.currency };
  if (Object.keys(purchase).length) body.purchase = purchase;
  return body;
}

// Catalog event when the search finds exactly one on that day sharing a name word; otherwise the event as text.
async function eventRefFor(t, searchEvents, user) {
  const day = String(t.eventDate).slice(0, 10);
  const words = norm(t.eventName).split(' ').filter(w => w.length > 2 && !['the', 'and', 'tour', 'live', 'world'].includes(w));
  const evs = await searchEvents(user, { q: words.slice(0, 3).join(' ') || t.eventName, from: day, to: day }).catch(() => []);
  const hits = evs.filter(e => String(e.date || '').slice(0, 10) === day && words.some(w => norm(e.name).includes(w)));
  if (hits.length === 1) return { id: hits[0].id };
  const ref = { name: String(t.eventName).slice(0, 300), starts_at_local: day + (/^\d{2}:\d{2}$/.test(t.eventTime || '') ? 'T' + t.eventTime : '') };
  if (t.venue) ref.venue = String(t.venue).slice(0, 300);
  return ref;
}

async function syncPurchases(user, key, api, searchEvents) {
  const list = candidates(store.loadBucket(user.dataKey));
  if (!list.length) return 0;
  const fixtures = await plFixtures();          // throws → nothing is sent this round (never push a PL match by mistake)
  let done = 0;
  for (const t of list) {
    if (isPremierLeague(t, fixtures)) {
      await store.updateBucket(user.dataKey, db => { const x = db.tickets.find(y => y.id === t.id); if (x) x.externalIds = { ...(x.externalIds || {}), syncseatsInventoryId: 'skip-pl' }; });
      continue;
    }
    const body = inventoryBody(t, await eventRefFor(t, searchEvents, user));
    const r = await api(key, 'POST', '/inventory', body, null, { 'Idempotency-Key': ('tv-inv-' + t.id).slice(0, 100) });
    await store.updateBucket(user.dataKey, db => {
      const x = db.tickets.find(y => y.id === t.id);
      if (!x) return;
      x.externalIds = { ...(x.externalIds || {}), syncseatsInventoryId: String(r.id) };
      x.updated = x._serverAt = new Date().toISOString();
    });
    done++;
  }
  return done;
}

module.exports = { syncPurchases, _isPremierLeague: isPremierLeague, _parseIcs: parseIcs, _inventoryBody: inventoryBody, _candidates: candidates };
