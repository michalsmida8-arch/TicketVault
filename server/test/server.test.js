'use strict';
// End-to-end smoke test: boots the server on a temp data dir with a random port,
// registers, logs in, syncs a DB, upserts a ticket, pushes a mail through the
// webhook ingest with the LLM disabled (deterministic path only) and checks the
// inbox merge rule on PUT /db. Run: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}/api`;
let proc, token, dataDir;

async function api(method, p, body, auth = true) {
  const res = await fetch(BASE + p, {
    method, headers: { 'Content-Type': 'application/json', ...(auth && token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-test-'));
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, INVITE_CODE: 'inv', INGEST_ENABLED: 'false', LLM_ENABLED: 'false', ANTHROPIC_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  proc.stderr.on('data', d => process.stderr.write(d));
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/ping'); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server did not start');
});

after(() => { proc.kill(); try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ } });

test('ping has the fields the app checks', async () => {
  const r = await fetch(BASE + '/ping').then(x => x.json());
  assert.equal(r.ok, true);
  assert.equal(r.hasInviteCode, true);
  assert.equal(r.hasApiKey, true);
});

test('first registration becomes admin, second needs invite code', async () => {
  let r = await api('POST', '/auth/register', { username: 'michal', password: 'secret1' }, false);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.user.role, 'admin');
  assert.match(r.data.recoveryCode, /^\d{6}$/);
  assert.ok(r.data.token.split('.').length === 3);
  token = r.data.token;

  r = await api('POST', '/auth/register', { username: 'jan', password: 'secret2', inviteCode: 'wrong' }, false);
  assert.equal(r.status, 403);
  r = await api('POST', '/auth/register', { username: 'jan', password: 'secret2', inviteCode: 'inv' }, false);
  assert.equal(r.status, 200);
  assert.equal(r.data.user.role, 'user');
});

test('login + me', async () => {
  let r = await api('POST', '/auth/login', { username: 'michal', password: 'nope' }, false);
  assert.equal(r.status, 401);
  r = await api('POST', '/auth/login', { username: 'michal', password: 'secret1' }, false);
  assert.equal(r.status, 200);
  token = r.data.token;
  r = await api('GET', '/auth/me');
  assert.equal(r.data.user.username, 'michal');
});

test('db sync: GET, PUT, ticket upsert/delete', async () => {
  let r = await api('GET', '/db');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.tickets, []);
  const db = r.data;
  db.tickets.push({ id: 't_1', eventName: 'Arsenal v Chelsea', eventDate: '2026-10-10', quantity: 2, status: 'available' });
  r = await api('PUT', '/db', db);
  assert.equal(r.data.count, 1);
  r = await api('POST', '/ticket', { eventName: 'Coldplay', quantity: 1, status: 'available' });
  assert.ok(r.data.ticket.id.startsWith('t_'));
  r = await api('GET', '/db');
  assert.equal(r.data.tickets.length, 2);
  r = await api('POST', '/tickets/bulk-delete', { ids: [r.data.tickets[1].id] });
  r = await api('GET', '/db');
  assert.equal(r.data.tickets.length, 1);
});

test('webhook ingest: prefilter skips junk, deterministic PDF parser creates an item', async () => {
  let r = await api('POST', '/ingest/email', { from: 'news@shop.com', subject: 'Newsletter: last chance', text: 'buy now' });
  assert.equal(r.data.result, 'skipped');
  // With LLM disabled and no PDF, a plausible order mail is skipped but logged
  r = await api('POST', '/ingest/email', { from: 'tickets@stubhub.com', subject: 'Your listing sold', text: 'Order 123' });
  assert.equal(r.data.reason, 'llm-disabled');
});

test('PUT /db keeps inbox items created server-side after the client pulled', async () => {
  const store = loadStore();
  const users = store.loadUsers();
  const me = users.find(u => u.username === 'michal');
  // client pulls
  let r = await api('GET', '/db');
  const clientDb = r.data;
  // meanwhile the ingest adds an item
  await store.updateBucket(me.dataKey, db => { db.inbox.push({ id: 'in_new', state: 'pending_review', receivedAt: '2026-01-01T00:00:00.000Z', createdAt: new Date().toISOString(), parsed: { success: true } }); });
  // client pushes its stale copy
  r = await api('PUT', '/db', clientDb);
  r = await api('GET', '/db');
  assert.ok(r.data.inbox.some(i => i.id === 'in_new'), 'server-side inbox item survived the client PUT');
  // client resolves + clears it -> it stays gone
  const cleared = { ...r.data, inbox: [] };
  r = await api('PUT', '/db', cleared);
  r = await api('GET', '/db');
  assert.equal(r.data.inbox.length, 0);
});

test('RB Leipzig invoice parser', () => {
  const { parseLeipzigInvoice } = require('../src/ingest/parsers');
  const txt = `Invoice\nRB Leipzig - FC Bayern München / 14.03.2026 / 18:30\nOrder number: 987654\n12 Fanbereich Block\n2 - 14 Sitz 228.00 EUR 56.00 EUR\nTotal: 56.00 EUR`;
  const r = parseLeipzigInvoice(txt);
  assert.equal(r.event, 'RB Leipzig vs. FC Bayern München');
  assert.equal(r.eventDate, '2026-03-14');
  assert.equal(r.orderId, '987654');
  assert.equal(r.quantity, 2);
  assert.equal(r.pricePerTicket, 28);
  assert.equal(r.totalAmount, 56);
});

test('RB Leipzig invoice table by columns (German single match + English Mix and Match)', () => {
  const { parseLeipzigInvoice } = require('../src/ingest/parsers');
  const at = (x, y, str) => ({ x, y, str });
  // German: title above the header; flat text glues "1 10229766700893 2 13 28 – 29"
  const de = [at(42, 467, 'RB Leipzig - Manchester City / 04.11.2026 / 21:00 Uhr *'),
    at(42, 446, 'Pos'), at(69, 446, 'Ticketnummer'), at(159, 446, 'Rang'), at(231, 446, 'Reihe'), at(262, 446, 'Sitz'),
    at(303, 446, 'Ermäßigung'), at(372, 446, 'Menge'), at(435, 446, 'Einzelpreis'), at(505, 446, 'Gesamtpreis'),
    at(42, 434, '1'), at(69, 434, '10229766700893'), at(159, 434, '2'), at(231, 434, '13'), at(262, 434, '28 – 29'),
    at(303, 434, 'Vollzahler'), at(382, 434, '2'), at(430, 434, '116,00 EUR'), at(507, 434, '232,00 EUR'),
    at(42, 409, 'RBL-Ticket-APP')];
  const deText = 'Vorgangsnummer:9968620\nRB Leipzig - Manchester City / 04.11.2026 / 21:00 Uhr *\n11022976670089321328 – 29Vollzahler2116,00 EUR232,00 EUR\nTotal :232,00 EUR';
  let r = parseLeipzigInvoice(deText, de);
  assert.deepEqual([r.section, r.row, r.seat, r.quantity, r.pricePerTicket, r.totalAmount, r.orderId], ['Rang 2', '13', '28-29', 2, 116, 232, '9968620']);
  // English Mix and Match: titles below the header, two rows per position, block wrapped over lines
  const en = [at(42, 444, 'Pos'), at(69, 444, 'Ticket number'), at(159, 444, 'Block'), at(231, 444, 'Row'), at(262, 444, 'Seat'),
    at(303, 444, 'Tariff'), at(369, 444, 'Quantity'), at(440, 444, 'Unit price'), at(513, 444, 'Total price'),
    at(42, 430, 'RB Leipzig - Eintracht Frankfurt / 10.10.2026 / 15:30 Uhr *'),
    at(42, 416, '1'), at(159, 421, '12 Heim-'), at(159, 411, 'Fanbereich'), at(231, 421, '2'), at(231, 411, '3'),
    at(262, 421, '1 – 3'), at(262, 411, '1 – 3'), at(382, 416, '6'), at(435, 416, '35.00 EUR'), at(507, 416, '210.00 EUR'),
    at(42, 398, 'RB Leipzig - SV Elversberg 07 / 24.10.2026 / 15:30 Uhr *'), at(159, 389, '9 Gast')];
  r = parseLeipzigInvoice('Order number : 9744273\nRB Leipzig - Eintracht Frankfurt / 10.10.2026 / 15:30 Uhr *\nTotal :846.00 EUR', en);
  assert.deepEqual([r.section, r.row, r.seat, r.quantity, r.pricePerTicket, r.orderId], ['12 Heim-Fanbereich', '2, 3', '1-3', 6, 35, '9744273']);
});

test('admin user management + data sharing', async () => {
  let r = await api('GET', '/auth/users');
  assert.equal(r.data.users.length, 2);
  const jan = r.data.users.find(u => u.username === 'jan');
  assert.equal(jan.sharesBucketWithViewer, false);
  r = await api('POST', `/auth/users/${jan.id}/share-data`);
  r = await api('GET', '/auth/users');
  assert.equal(r.data.users.find(u => u.username === 'jan').sharesBucketWithViewer, true);
  r = await api('POST', '/auth/users', { username: 'petr', password: 'secret3', role: 'user', shareMyData: true });
  assert.equal(r.status, 200);
  r = await api('DELETE', `/auth/users/${r.data.user.id}`);
  assert.equal(r.status, 200);
});

function loadStore() {
  process.env.DATA_DIR = dataDir;
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/store')];
  return require('../src/store');
}

test('prefilter: drops account-creation and marketing, keeps orders', () => {
  const { prefilter } = require('../src/ingest/parsers');
  const drop = [
    ['info@info.ticketmaster.es', 'Tu código de autenticación'],
    ['info@info.ticketmaster.de', 'Dein Authentifizierungscode'],
    ['info@info.ticketmaster.de', 'Willkommen bei Ticketmaster!'],
    ['info@info.ticketmaster.es', '¡Bienvenido a Ticketmaster!'],
    ['info@info.ticketmaster.cz', 'Váš ověřovací kód'],
    ['info@info.ticketmaster.cz', 'Vítejte v Ticketmaster!'],
    ['news@email.ticketmaster.de', 'Hilary Duff, Cirque du Soleil ALIZÉ, Simply Red & mehr'],
    ['x@comms.tottenhamhotspur.com', 'Exclusive | 15% OFF EVERYTHING*'],
    ['x@mail.ovoarena.co.uk', 'Presales for Macklemore, James Marriott'],
    ['x@resend.dev', 'TicketVault — 9 položek k vyřešení'],
    ['x@quantumproxies.net', 'Confirm enabling 2FA — Quantum Proxies'],
    ['x@mail.pdc.tv', 'Winmau World Masters: Last Remaining Tickets']
  ];
  const keep = [
    ['orders@orders.stubhubinternational.com', 'Your tickets were delivered for order# 287914560 - England vs Spain'],
    ['x@tickets.rbleipzig.com', 'Für das Spiel von RB Leipzig sind Mobile Ticket(s) verfügbar'],
    ['x@service.mancity.com', '🎫 City v Brighton ticket information'],
    ['x@alza.cz', 'Děkujeme za objednávku #123'],
    ['x@ticketmaster.co.uk', 'Your Ticketmaster Order Confirmation'],
    ['x@viagogo.com', 'Your tickets have sold!']
  ];
  for (const [from, subject] of drop) assert.equal(prefilter({ from, subject }).pass, false, 'should drop: ' + subject);
  for (const [from, subject] of keep) assert.equal(prefilter({ from, subject }).pass, true, 'should keep: ' + subject);
});

test('marketplace mails are always sales, with stage and canonical platform', () => {
  const { toParsed } = require('../src/ingest/pipeline');
  const base = { relevant: true, event: 'England vs Spain', eventDate: '2026-09-26', quantity: 3, totalAmount: 303.6, currency: 'EUR', orderId: '287914560', listingId: '' , confidence: 0.9 };
  // Model mislabels a StubHub "delivered" notice as a delivery of a purchase
  let p = toParsed({ ...base, kind: 'delivery', platform: 'StubHub' },
    { from: 'orders@orders.stubhubinternational.com', subject: 'Your tickets were delivered for order# 287914560 - England vs Spain' });
  assert.equal(p.kind, 'sale');
  assert.equal(p.saleStage, 'delivered');
  assert.equal(p.platform, 'Stubhub');
  p = toParsed({ ...base, kind: 'purchase', platform: '' },
    { from: 'orders@orders.stubhubinternational.com', subject: 'You sold your ticket for Arsenal FC vs Chelsea FC Tickets' });
  assert.equal(p.kind, 'sale'); assert.equal(p.saleStage, 'sold'); assert.equal(p.platform, 'Stubhub');
  p = toParsed({ ...base, kind: 'sale', platform: 'stubhub.com' },
    { from: 'orders@orders.stubhubinternational.com', subject: 'Payment processed on #287914560' });
  assert.equal(p.saleStage, 'paid');
  // Refund from a marketplace is NOT forced into a sale
  p = toParsed({ ...base, kind: 'refund', platform: 'Stubhub' }, { from: 'orders@stubhub.com', subject: 'Your order was cancelled' });
  assert.equal(p.success, false);
  // A club purchase stays a purchase
  p = toParsed({ ...base, kind: 'purchase', platform: 'Chelsea FC' }, { from: 'tickets@chelseafc.com', subject: 'Order confirmation' });
  assert.equal(p.kind, 'purchase');
});

test('prefilter drops StubHub new-listing notices', () => {
  const { prefilter } = require('../src/ingest/parsers');
  assert.equal(prefilter({ from: 'orders@orders.stubhubinternational.com', subject: 'Your new listing on StubHub' }).pass, false);
  assert.equal(prefilter({ from: 'orders@orders.stubhubinternational.com', subject: 'You sold your ticket for Arsenal FC vs Chelsea FC' }).pass, true);
});

test('applySale: sold by event+date with split, then delivered and paid by order number', () => {
  const { applySale } = require('../src/ingest/sales');
  const db = { inbox: [], tickets: [
    { id: 't_a', eventName: 'Bayern Mnichov - Union Berlín', eventDate: '2026-09-18', quantity: 3, status: 'listed', platform: 'Stubhub', currency: 'EUR', externalIds: {} },
    { id: 't_b', eventName: 'Arsenal v Chelsea', eventDate: '2026-10-04', quantity: 2, status: 'available', currency: 'GBP', externalIds: {} }
  ] };
  const p = { kind: 'sale', saleStage: 'sold', platform: 'Stubhub', event: 'FC Bayern Munich vs 1. FC Union Berlin', eventDate: '2026-09-18',
    quantity: 1, totalAmount: 79.29, grossSubtotal: 90, currency: 'EUR', orderId: '288678456' };
  let r = applySale(db, p, '2026-09-10T10:00:00Z');
  assert.equal(r.applied, true, JSON.stringify(r));
  assert.equal(r.by, 'event+date');
  const sold = db.tickets.find(t => t.id === 't_a');
  assert.equal(sold.status, 'sold'); assert.equal(sold.quantity, 1); assert.equal(sold.salePrice, 79.29);
  assert.equal(sold.externalIds.stubhubOrderId, '288678456'); assert.equal(sold.saleDate, '2026-09-10');
  const rest = db.tickets.find(t => t.id === r.remainingId);
  assert.equal(rest.quantity, 2); assert.equal(rest.status, 'listed');
  // same "sold" mail again -> duplicate, nothing changes
  r = applySale(db, p, '2026-09-10T10:00:00Z');
  assert.equal(r.duplicate, true);
  // delivered
  r = applySale(db, { ...p, saleStage: 'delivered' }, '2026-09-12T08:00:00Z');
  assert.equal(r.action, 'delivered'); assert.equal(db.tickets.find(t => t.id === 't_a').status, 'delivered');
  // paid
  r = applySale(db, { ...p, saleStage: 'paid', totalAmount: 79.29 }, '2026-09-24T08:00:00Z');
  assert.equal(r.action, 'paid');
  const paid = db.tickets.find(t => t.id === 't_a');
  assert.equal(paid.paidOut, true); assert.equal(paid.paidOutDate, '2026-09-24'); assert.equal(paid.paidOutAmount, 79.29);
});

test('applySale: ambiguous or unknown event stays for manual review', () => {
  const { applySale } = require('../src/ingest/sales');
  const db = { inbox: [], tickets: [
    { id: 't1', eventName: 'Arsenal v Chelsea', eventDate: '2026-10-04', quantity: 2, status: 'available', section: 'A' },
    { id: 't2', eventName: 'Arsenal v Chelsea', eventDate: '2026-10-04', quantity: 2, status: 'available', section: 'B' }
  ] };
  let r = applySale(db, { saleStage: 'sold', platform: 'Stubhub', event: 'Arsenal FC vs Chelsea FC', eventDate: '2026-10-04', quantity: 2, totalAmount: 400 });
  assert.equal(r.applied, false); assert.equal(r.candidates.length, 2);
  // section breaks the tie
  r = applySale(db, { saleStage: 'sold', platform: 'Stubhub', event: 'Arsenal FC vs Chelsea FC', eventDate: '2026-10-04', quantity: 2, totalAmount: 400, section: 'B' });
  assert.equal(r.applied, true); assert.equal(r.ticketId, 't2');
  r = applySale(db, { saleStage: 'sold', platform: 'Stubhub', event: 'Coldplay', eventDate: '2026-11-01', quantity: 1, totalAmount: 100 });
  assert.equal(r.applied, false); assert.equal(r.reason, 'none');
});

test('stale app copy cannot undo a server-side sale (PUT /db and POST /ticket)', async () => {
  const store = loadStore();
  const me = store.loadUsers().find(u => u.username === 'michal');
  let r = await api('GET', '/db');
  const clientDb = r.data;                         // client copy before the sale
  const t = clientDb.tickets.find(x => x.id === 't_1');
  assert.ok(t, 'fixture ticket exists');
  await new Promise(res => setTimeout(res, 20));
  const now = new Date().toISOString();
  await store.updateBucket(me.dataKey, db => {
    const i = db.tickets.findIndex(x => x.id === 't_1');
    db.tickets[i] = { ...db.tickets[i], status: 'sold', salePrice: 150, updated: now, _serverAt: now };
  });
  // full push of the stale copy
  r = await api('PUT', '/db', clientDb);
  r = await api('GET', '/db');
  assert.equal(r.data.tickets.find(x => x.id === 't_1').status, 'sold');
  // single-ticket push of the stale copy with an unrelated edit
  r = await api('POST', '/ticket', { ...t, venue: 'Emirates' });
  r = await api('GET', '/db');
  const after = r.data.tickets.find(x => x.id === 't_1');
  assert.equal(after.status, 'sold'); assert.equal(after.salePrice, 150); assert.equal(after.venue, 'Emirates');
  // after a fresh pull the user CAN change the status deliberately
  r = await api('POST', '/ticket', { ...after, status: 'available' });
  r = await api('GET', '/db');
  assert.equal(r.data.tickets.find(x => x.id === 't_1').status, 'available');
});

test('delivered/paid mails match tickets sold by hand; cancellation reverts an auto split', () => {
  const { applySale } = require('../src/ingest/sales');
  const { saleStage } = require('../src/ingest/parsers');
  assert.equal(saleStage('You successfully confirmed transfer for order # 655268025'), 'delivered');
  assert.equal(saleStage('Your sale 655518574 has been cancelled'), 'cancelled');
  assert.equal(saleStage('Please send your tickets for sale # 655268025 immediately'), 'sold');

  // England v Spain: three rows delivered by hand, no Stubhub order numbers stored
  const db = { inbox: [], tickets: [
    { id: 't_e1', eventName: 'England v Spain', eventDate: '2026-09-26', quantity: 2, status: 'delivered', salePrice: 101.2, externalIds: { otherId: '4430397' } },
    { id: 't_e2', eventName: 'England v Spain', eventDate: '2026-09-26', quantity: 3, status: 'delivered', salePrice: 101.2, externalIds: { otherId: '4430397' } },
    { id: 't_e3', eventName: 'England v Spain', eventDate: '2026-09-26', quantity: 3, status: 'delivered', salePrice: 101.2, externalIds: { otherId: '4430397' } }
  ] };
  const base = { platform: 'Stubhub', event: 'England vs Spain - Nations League 2026-27', eventDate: '2026-09-26' };
  let r = applySale(db, { ...base, saleStage: 'delivered', quantity: 2, orderId: '287914078', totalAmount: 202.4 });
  assert.equal(r.action, 'already-delivered'); assert.equal(r.ticketId, 't_e1');
  r = applySale(db, { ...base, saleStage: 'delivered', quantity: 3, orderId: '287914303', totalAmount: 303.6 });
  r = applySale(db, { ...base, saleStage: 'delivered', quantity: 3, orderId: '287914560', totalAmount: 303.6 });
  const ids = db.tickets.map(t => t.externalIds.stubhubOrderId).sort();
  assert.deepEqual(ids, ['287914078', '287914303', '287914560'], 'each row got its own order number');
  // the same delivered mail again is a duplicate
  r = applySale(db, { ...base, saleStage: 'delivered', quantity: 2, orderId: '287914078' });
  assert.equal(r.duplicate, true);
  // payout for one of them now matches by order number
  r = applySale(db, { ...base, saleStage: 'paid', quantity: 3, orderId: '287914560', totalAmount: 303.6 }, '2026-10-01T09:00:00Z');
  assert.equal(r.action, 'paid');

  // A$AP Rocky: 4 listed, 1 sold automatically (split), then the sale is cancelled
  const db2 = { inbox: [], tickets: [{ id: 't_a', eventName: "A$AP ROCKY - DON'T BE DUMB WORLD TOUR", eventDate: '2026-10-11', quantity: 4, status: 'listed', platform: 'Viagogo', currency: 'EUR', externalIds: {} }] };
  const sale = { platform: 'Viagogo', event: 'A$AP Rocky', eventDate: '2026-10-11', quantity: 1, totalAmount: 105.48, currency: 'EUR', orderId: '655518574' };
  r = applySale(db2, { ...sale, saleStage: 'sold' });
  assert.equal(r.action, 'sold');
  db2.inbox.push({ id: 'in1', autoApplied: { action: 'sold', ticketId: r.ticketId, remainingId: r.remainingId } });
  assert.equal(db2.tickets.length, 2);
  r = applySale(db2, { ...sale, saleStage: 'cancelled' });
  assert.equal(r.action, 'cancelled-merged');
  assert.equal(db2.tickets.length, 1);
  assert.equal(db2.tickets[0].quantity, 4); assert.equal(db2.tickets[0].status, 'listed');
});

test('stale app copy cannot reopen an inbox item the server resolved', async () => {
  const store = loadStore();
  const me = store.loadUsers().find(u => u.username === 'michal');
  await store.updateBucket(me.dataKey, db => { db.inbox.push({ id: 'in_x', state: 'pending_review', createdAt: '2026-01-01T00:00:00Z', _serverAt: '2026-01-01T00:00:00Z', parsed: { success: true } }); });
  let r = await api('GET', '/db');
  const stale = r.data;
  const now = new Date().toISOString();
  await store.updateBucket(me.dataKey, db => { const i = db.inbox.find(x => x.id === 'in_x'); i.state = 'approved'; i._serverAt = now; });
  await api('PUT', '/db', stale);
  r = await api('GET', '/db');
  assert.equal(r.data.inbox.find(x => x.id === 'in_x').state, 'approved');
});

test('purchases: complete high-confidence order is added, duplicates are held back', () => {
  const { blocker, findDuplicates, buildTicket } = require('../src/ingest/purchases');
  const p = { success: true, kind: 'purchase', eventKind: 'purchase', platform: 'RB Leipzig', event: 'RB Leipzig v Manchester City',
    eventDate: '2026-11-04', quantity: 6, totalAmount: 336, currency: 'EUR', orderId: '9899575', confidence: 0.95, category: 'football' };
  assert.equal(blocker(p, 0.9), null);
  assert.equal(blocker({ ...p, confidence: 0.6 }, 0.9), 'low-confidence');
  assert.equal(blocker({ ...p, totalAmount: null }, 0.9), 'missing-price');
  assert.equal(blocker({ ...p, eventKind: 'delivery' }, 0.9), 'not-a-purchase');
  const t = buildTicket(p, { subject: 'Your booking confirmation 9899575' }, '2026-09-28T10:00:00Z');
  assert.equal(t.purchasePrice, 56); assert.equal(t.quantity, 6); assert.equal(t.status, 'available');
  assert.equal(t.category, 'football'); assert.equal(t.externalIds.otherId, '9899575'); assert.equal(t.purchaseDate, '2026-09-28');
  // certain duplicate: order number stored under any key
  let d = findDuplicates({ tickets: [{ id: 'x', eventName: 'Leipzig City', eventDate: '2026-11-04', externalIds: { otherId: '9899575' } }] }, p);
  assert.equal(d.certain.length, 1);
  // possible duplicate: same event split into rows 1 + 3 = 4 ks (A$AP Rocky case)
  const asap = { ...p, platform: 'High Priority Promotions', event: "A$AP ROCKY - DON'T BE DUMB WORLD TOUR", eventDate: '2026-10-11', quantity: 4, totalAmount: 346, orderId: 'HPP1' };
  d = findDuplicates({ tickets: [
    { id: 'a', eventName: "A$AP ROCKY - DON'T BE DUMB WORLD TOUR", eventDate: '2026-10-11', quantity: 1, purchasePrice: 86.5 },
    { id: 'b', eventName: "A$AP ROCKY - DON'T BE DUMB WORLD TOUR", eventDate: '2026-10-11', quantity: 3, purchasePrice: 86.5 }] }, asap);
  assert.equal(d.possible.length, 2);
  // another order for the same event (different order number or section) is not a duplicate
  const calin = { ...p, platform: 'Ticketportal', event: 'Calin & Viktor Sheen', eventDate: '2026-12-05', quantity: 4, totalAmount: 4080, orderId: '13642556', section: '414' };
  const have = { id: 'c', eventName: 'Calin & Viktor Sheen', eventDate: '2026-12-05', quantity: 4, purchasePrice: 2020, section: '114' };
  assert.equal(findDuplicates({ tickets: [{ ...have, externalIds: { otherId: '13642393' } }] }, calin).possible.length, 0);
  assert.equal(findDuplicates({ tickets: [have] }, calin).possible.length, 0);
  assert.equal(findDuplicates({ tickets: [{ ...have, section: '414 (4. poschodí)' }] }, calin).possible.length, 1);
});

test('deadline alerts pick undelivered sales and unlisted tickets near the event', () => {
  const store = loadStore();
  delete require.cache[require.resolve('../src/digest')];
  const { dueAlerts } = require('../src/digest');
  const me = store.loadUsers().find(u => u.username === 'michal');
  const now = new Date('2026-10-01T10:00:00');
  return store.updateBucket(me.dataKey, db => {
    db.tickets.push({ id: 'al1', eventName: 'Sold soon', eventDate: '2026-10-02', status: 'sold', quantity: 2 });
    db.tickets.push({ id: 'al2', eventName: 'Unlisted', eventDate: '2026-10-06', status: 'available', quantity: 1 });
    db.tickets.push({ id: 'al3', eventName: 'Far away', eventDate: '2026-12-01', status: 'sold', quantity: 1 });
  }).then(() => {
    const a = dueAlerts(me, now).map(x => x.key).sort();
    assert.ok(a.includes('deliver:al1')); assert.ok(a.includes('list:al2')); assert.ok(!a.some(k => k.endsWith('al3')));
  });
});

test('auth: /me renews tokens older than a day (remember login)', async () => {
  const jwt = require('jsonwebtoken');
  const secret = require('fs').readFileSync(require('path').join(dataDir, 'jwt-secret.txt'), 'utf8').trim();
  const store = loadStore();
  const me = store.loadUsers().find(u => u.username === 'michal');
  const old = jwt.sign({ sub: me.id, username: me.username, iat: Math.floor(Date.now() / 1000) - 3 * 86400 }, secret, { expiresIn: '90d' });
  let r = await fetch(BASE + '/auth/me', { headers: { Authorization: 'Bearer ' + old } }).then(x => x.json());
  assert.ok(r.token && r.token !== old, 'renewed token returned');
  r = await fetch(BASE + '/auth/me', { headers: { Authorization: 'Bearer ' + r.token } }).then(x => x.json());
  assert.equal(r.token, undefined, 'fresh token is not renewed again');
});

test('a ticket deleted on the server is not resurrected by a stale app copy', async () => {
  const store = loadStore();
  const { markDeleted } = require('../src/ingest/sales');
  const me = store.loadUsers().find(u => u.username === 'michal');
  await store.updateBucket(me.dataKey, db => { db.tickets.push({ id: 't_zombie', eventName: 'Zombie', updated: '2026-01-01T00:00:00Z' }); });
  let r = await api('GET', '/db');
  const stale = r.data;
  await store.updateBucket(me.dataKey, db => { db.tickets = db.tickets.filter(t => t.id !== 't_zombie'); markDeleted(db, 't_zombie'); });
  await api('PUT', '/db', stale);
  r = await api('GET', '/db');
  assert.ok(!r.data.tickets.some(t => t.id === 't_zombie'), 'not back after PUT');
  assert.ok(r.data._deletedTickets && r.data._deletedTickets.t_zombie, 'tombstone kept');
  await api('POST', '/ticket', stale.tickets.find(t => t.id === 't_zombie'));
  r = await api('GET', '/db');
  assert.ok(!r.data.tickets.some(t => t.id === 't_zombie'), 'not back after POST');
});

test('prefilter: Danish receipt and any PDF attachment go through', () => {
  const { prefilter } = require('../src/ingest/parsers');
  assert.equal(prefilter({ from: 'noreply@fordanmark.dbu.dk', subject: 'Din kvittering - DBU' }).pass, true);
  assert.equal(prefilter({ from: 'x@club.pt', subject: 'Os seus bilhetes' }).pass, true);
  assert.equal(prefilter({ from: 'x@x.pl', subject: 'Potwierdzenie zamówienia' }).pass, true);
  assert.equal(prefilter({ from: 'noreply@info-dbu.dk', subject: 'Info til din kampdag: Danmark - Portugal',
    attachments: [{ filename: 'tickets.pdf', contentType: 'application/pdf' }] }).pass, true);
  assert.equal(prefilter({ from: 'noreply@info-dbu.dk', subject: 'Storskærm i Fælledparken' }).pass, false);
});

test('delivery mails expose ticket numbers so separate transfers are not duplicates', () => {
  const { toParsed } = require('../src/ingest/pipeline');
  const text = 'Ticket-Details\nEvent Datum Ticketanzahl Ticketnummer RB Leipzig vs. PSV Eindhoven 13 Oct 2026\n21:00 2 38010778298, 38010779694\nBevor du dich';
  const p = toParsed({ relevant: true, kind: 'delivery', event: 'RB Leipzig vs. PSV Eindhoven', eventDate: '2026-10-13', quantity: 2 },
    { from: 'no-reply@tickets.rbleipzig.com', subject: 'Mobile Ticket(s) verfügbar', text });
  assert.deepEqual(p.ticketNumbers, ['38010778298', '38010779694']);
  assert.deepEqual(toParsed({ relevant: true, kind: 'purchase' }, { from: 'a@b.c', subject: 'x', text: 'Order 2026 total 45' }).ticketNumbers, []);
});

test('viagogo payout mail lists every order of the payment', () => {
  const { parseViagogoPayout } = require('../src/ingest/parsers');
  const text = 'Hello Michal,\nWe processed your payment on Friday, October 2, 2026.\nPayment reference # 67869485\nPayment IDOrder IDOrder DatePaymentTicket(s) YZO6786948563127843512-Dec-25 07:04\nPM€316.44\n2Czechia vs Croatia - Nations League6786948565526802526-Sep-26 12:27 PM€61.52\n2Payment:€377.96 \nIf you see a charge';
  const p = parseViagogoPayout({ from: '"viagogo" <automated@orders.viagogo.com>', subject: 'viagogo payment 67869485 - You have just been paid', text });
  assert.equal(p.paymentRef, '67869485');
  assert.equal(p.paidDate, '2026-10-02');
  assert.equal(p.total, 377.96);
  assert.deepEqual(p.orders.map(o => [o.orderId, o.saleDate, o.amount, o.quantity, o.event]),
    [['631278435', '2025-12-12', 316.44, 2, 'YZO'], ['655268025', '2026-09-26', 61.52, 2, 'Czechia vs Croatia - Nations League']]);
  assert.equal(parseViagogoPayout({ from: 'x@stubhub.com', subject: 'You have just been paid', text }), null);
});

test('login brute-force guard: 429 after repeated failures, per username and per client IP', async () => {
  const post = (username, ip) => fetch(BASE + '/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ username, password: 'wrong' }) });
  for (let i = 0; i < 8; i++) assert.equal((await post('ghost', '203.0.113.1')).status, 401);
  assert.equal((await post('ghost', '203.0.113.2')).status, 429);          // username locked from any IP
  for (let i = 0; i < 20; i++) await post('ghost' + i, '203.0.113.9');     // 20 failures from one IP…
  assert.equal((await post('someone', '203.0.113.9')).status, 429);       // …locks that IP
  assert.equal((await post('someone', '203.0.113.10')).status, 401);      // other IPs unaffected
});

test('delivery: buyer e-mail becomes a Gmail draft once, ticket is stamped', async () => {
  fs.writeFileSync(path.join(dataDir, 'mailboxes.json'), JSON.stringify([{ name: 'gmail-sales', email: 'sales@gmail.com', pass: 'x' }]));
  process.env.DELIVERY_MAILBOX = 'sales@gmail.com';
  const store = loadStore();
  delete require.cache[require.resolve('../src/delivery')];
  const delivery = require('../src/delivery');
  const db = store.loadBucket('k_delivery');
  db.tickets.push({ id: 't1', eventName: 'Manchester City vs PSG', status: 'sold', buyerName: 'manuel Neto', buyerEmail: 'buyer@example.com', updated: '2026-10-01T00:00:00.000Z' });
  store.saveBucket('k_delivery', db);
  const appended = [];
  delivery._setAppender(async (mb, raw) => { appended.push({ mb: mb.email, raw: raw.toString() }); return { folder: '[Gmail]/Drafts', uid: 7 }; });
  const user = { dataKey: 'k_delivery' };
  const body = { ticketIds: ['t1'], to: 'buyer@example.com', subject: 'Manchester City vs PSG – your ticket', text: 'Hi Manuel,\nTicket 1\niOS: https://mobile-pass.com/s/abc',
    links: [{ ticketId: 't1', ios: 'https://mobile-pass.com/s/abc', seat: '90' }] };
  const r = await delivery.saveDraft(user, body);
  assert.equal(r.ok, true);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].mb, 'sales@gmail.com');
  assert.match(appended[0].raw, /To: buyer@example.com/);
  assert.match(appended[0].raw, /From: .*<sales@gmail.com>/);
  const t = store.loadBucket('k_delivery').tickets[0];
  assert.equal(t.delivery.to, 'buyer@example.com');
  assert.equal(t.delivery.links.length, 1);
  assert.ok(t._serverAt >= t.delivery.draftAt);
  await assert.rejects(delivery.saveDraft(user, body), e => e.status === 409 && e.duplicate === true);
  assert.equal(appended.length, 1, 'no second draft');
  await assert.rejects(delivery.saveDraft(user, { ...body, to: 'not-an-email' }), e => e.status === 400);
  delivery._setAppender(null);
  delete process.env.DELIVERY_MAILBOX;
});

test('seatiks: listing from inventory, then a polled sale marks the ticket sold once and delivered later', async () => {
  const store = loadStore();
  for (const k of ['../src/seatiks', '../src/ingest/pipeline', '../src/ingest/sales']) delete require.cache[require.resolve(k)];
  const seatiks = require('../src/seatiks');
  store.saveUsers([...store.loadUsers(), { id: 'u_seat', username: 'seat', dataKey: 'k_seat', seatiksKey: 'stk_live_abcdefgh1234', seatiksMode: 'live' }]);
  const db = store.loadBucket('k_seat');
  db.tickets.push({ id: 't_seat1', eventName: 'RB Leipzig vs PSV Eindhoven', eventDate: '2026-10-13', section: 'Sektor D – Block 13.1', quantity: 4, status: 'available', purchasePrice: 100, currency: 'EUR', updated: '2026-10-01T00:00:00.000Z' });
  store.saveBucket('k_seat', db);
  let sale = { id: 'sale-uuid-1', short_id: 'S-1001', status: 'awaiting_delivery', listing_id: 'L-1', quantity: 4, section: '13.1', created_at: '2026-10-12T10:00:00Z',
    event: { name: 'RB Leipzig vs PSV Eindhoven', start_date: '2026-10-13T19:00:00Z' }, payout: { unit_amount: 90, total_amount: 360, currency: 'EUR' },
    buyers: [{ first_name: 'Anna', last_name: 'Novak', email: 'anna@example.com' }], is_paid: false, marketplace: 'Ticombo' };
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    calls.push(opts.method + ' ' + url);
    const json = body => ({ ok: true, status: 200, json: async () => body });
    if (/\/v1\/listings$/.test(url) && opts.method === 'POST') {
      const b = JSON.parse(opts.body).listings[0];
      assert.equal(b.hide_seats, true); assert.equal(b.section, '11:1301'); assert.match(b.idempotency_key, /^tv-t_seat\d$/);
      return json({ object: 'bulk_result', data: [{ index: 0, id: null, status: 'created', listing: { id: 'L-1', short_id: 'AB12' } }] });
    }
    if (/\/v1\/sales\?/.test(url)) return json({ object: 'list', data: [sale], has_more: false, next_cursor: null });
    if (/\/v1\/listings\?/.test(url)) return json({ object: 'list', data: [], has_more: false, next_cursor: null });
    return { ok: false, status: 404, json: async () => ({ error: { code: 'not_found', message: 'nope' } }) };
  };
  try {
    const user = store.loadUsers().find(u => u.id === 'u_seat');
    const r = await seatiks.listTicket(user, { ticketId: 't_seat1', eventId: '900000000001', section: '11:1301', quantity: 4, price: 120, currency: 'EUR', transferMethod: 'External Transfer' });
    assert.equal(r.status, 'created');
    let t = store.loadBucket('k_seat').tickets[0];
    assert.equal(t.status, 'listed');
    assert.equal(t.externalIds.seatiksListingId, 'L-1');
    await assert.rejects(seatiks.listTicket(user, { ticketId: 't_seat1', eventId: '900000000001', section: '11:1301', quantity: 4, price: 120 }), e => e.status === 409);

    await seatiks.pollUser(user);
    t = store.loadBucket('k_seat').tickets[0];
    assert.equal(t.status, 'sold');
    assert.equal(t.buyerName, 'Anna Novak');
    assert.equal(t.buyerEmail, 'anna@example.com');
    assert.equal(t.externalIds.seatiksOrderId, 'S-1001');
    await seatiks.pollUser(user);   // same sale again: no second inbox card, no change
    let b = store.loadBucket('k_seat');
    assert.equal(b.inbox.filter(i => i.parsed && i.parsed.orderId === 'S-1001').length, 1);

    sale = { ...sale, status: 'delivered', delivered_at: '2026-10-13T08:00:00Z' };
    await seatiks.pollUser(user);
    b = store.loadBucket('k_seat');
    assert.equal(b.tickets[0].status, 'delivered');
    assert.equal(b.inbox.filter(i => i.parsed && i.parsed.orderId === 'S-1001').length, 2);
    assert.ok(calls.every(c => /api\.seatiks\.com/.test(c)));

    // Sandbox key: the real ticket must stay available, only the trial is noted.
    store.saveUsers(store.loadUsers().map(u => u.id === 'u_seat' ? { ...u, seatiksMode: 'test' } : u));
    const b2 = store.loadBucket('k_seat');
    b2.tickets.push({ id: 't_seat2', eventName: 'RB Leipzig vs PSV Eindhoven', eventDate: '2026-10-13', section: '131', quantity: 2, status: 'available', updated: '2026-10-01T00:00:00.000Z' });
    store.saveBucket('k_seat', b2);
    const r2 = await seatiks.listTicket(store.loadUsers().find(u => u.id === 'u_seat'), { ticketId: 't_seat2', eventId: '900000000001', section: '11:1301', quantity: 2, price: 50 });
    assert.equal(r2.test, true);
    const t2 = store.loadBucket('k_seat').tickets.find(x => x.id === 't_seat2');
    assert.equal(t2.status, 'available');
    assert.ok(!(t2.externalIds || {}).seatiksListingId);
    assert.ok(t2.listing.seatiksTest);
  } finally { global.fetch = realFetch; }
});

test('Seatiks listing sync marks matching tickets listed and clears unpublished ones', () => {
  const { applyListings } = require('../src/seatiks');
  const db = { tickets: [
    { id: 'eng', eventName: 'England v Croatia', eventDate: '2026-11-12', section: '527', quantity: 8, status: 'available', platform: '' },
    { id: 'mci', eventName: 'RB Leipzig vs. Manchester City', eventDate: '2026-11-04', section: 'Rang 2', quantity: 2, status: 'available' },
    { id: 'old', eventName: 'Old Match', eventDate: '2026-11-20', quantity: 2, status: 'listed', platform: 'Seatiks',
      externalIds: { seatiksListingIds: ['gone'] }, listing: { platform: 'Seatiks', status: 'listed', syncedFrom: 'seatiks' } },
    { id: 'sold', eventName: 'England v Croatia', eventDate: '2026-11-12', quantity: 2, status: 'sold' }
  ] };
  const ev = { name: 'England vs Croatia', start_date: '2026-11-12T19:45:00Z' };
  const listings = [
    { id: 'u1', short_id: 'AB1234', mode: 'live', status: 'published', event: ev, section: { name: '527' }, quantity: 4, price: { amount: 120, currency: 'EUR' }, created_at: '2026-10-28T10:00:00Z' },
    { id: 'u2', short_id: 'CD5678', mode: 'live', status: 'published', event: ev, section: { name: '527' }, quantity: 4, price: { amount: 120, currency: 'EUR' } },
    { id: 'tst', mode: 'test', status: 'published', event: { name: 'RB Leipzig vs Manchester City', start_date: '2026-11-04T20:00:00Z' }, quantity: 2 }
  ];
  const r = applyListings(db, listings, '2026-10-28T12:00:00Z');
  const eng = db.tickets.find(t => t.id === 'eng');
  assert.equal(eng.status, 'listed');
  assert.equal(eng.platform, 'Seatiks');
  assert.deepEqual(eng.externalIds.seatiksListingIds, ['u1', 'u2']);
  assert.equal(eng.externalIds.seatiksListingId, 'u1');
  assert.equal(eng.listing.listingId, 'AB1234, CD5678');
  assert.equal(eng.listing.price, 120);
  assert.equal(eng._serverAt, '2026-10-28T12:00:00Z');
  assert.equal(db.tickets.find(t => t.id === 'mci').status, 'available');   // sandbox listing ignored
  assert.equal(db.tickets.find(t => t.id === 'old').status, 'available');   // its listing is gone
  assert.equal(db.tickets.find(t => t.id === 'sold').status, 'sold');       // sold rows untouched
  assert.deepEqual(r, { marked: 1, cleared: 1 });
  // second run with the same listings changes nothing
  assert.deepEqual(applyListings(db, listings, '2026-10-28T12:05:00Z'), { marked: 0, cleared: 0 });
  // a sale on that listing finds the ticket by the second listing id
  const { findOpenTicket } = require('../src/ingest/sales');
  assert.equal(findOpenTicket(db, { platform: 'Seatiks', listingId: 'u2', quantity: 2 }).match.id, 'eng');
});

test('partial sale splits seat numbers between the sold and the remaining row', () => {
  const { splitSeats } = require('../src/ingest/sales');
  assert.deepEqual(splitSeats('1, 2, 3, 4, 5, 6, 7, 8', '1-3', 3, 8), { sold: '1, 2, 3', rest: '4, 5, 6, 7, 8' });
  assert.deepEqual(splitSeats('334–341', '338, 339', 2, 8), { sold: '338, 339', rest: '334, 335, 336, 337, 340, 341' });
  assert.equal(splitSeats('1–3 v každé řadě', '1-3', 3, 6), null);   // not a plain list → untouched
  assert.equal(splitSeats('1, 2, 3, 4', '7-8', 2, 4), null);         // seats not on the ticket
  assert.equal(splitSeats('1, 2, 3, 4', null, 2, 4), null);
});

test('a sale e-mail sets the platform it sold on, even when the row was listed elsewhere', () => {
  const { applySale } = require('../src/ingest/sales');
  const db = { tickets: [{ id: 'elv', eventName: 'RB Leipzig vs. SV Elversberg 07', eventDate: '2026-10-24', quantity: 6, status: 'listed', platform: 'Seatiks', currency: 'EUR' }] };
  const r = applySale(db, { kind: 'sale', saleStage: 'sold', platform: 'Viagogo', event: 'RB Leipzig vs SV Elversberg', eventDate: '2026-10-24',
    quantity: 3, totalAmount: 92.28, currency: 'EUR', orderId: '657885894' }, new Date('2026-10-23T10:00:00Z'));
  assert.ok(r.applied, JSON.stringify(r));
  const sold = db.tickets.find(t => t.status === 'sold');
  assert.equal(sold.platform, 'Viagogo');
  assert.equal(sold.externalIds.viagogoOrderId, '657885894');
  assert.equal(db.tickets.find(t => t.status === 'listed').platform, 'Seatiks');   // the unsold rest stays listed on Seatiks
});

test('SyncSeats sale → parsed sale stages, payout in EUR, buyer and seats', () => {
  const { _stagesOf, _parsedFor } = require('../src/syncseats');
  const sale = { id: '1761470400000123', listing_id: 'a'.repeat(24), status: 'delivered', marketplace: { id: null, name: 'Viagogo' },
    event: { id: null, name: 'Czechia vs Spain', venue: 'epet ARENA', starts_at: '2026-11-12T19:45:00.000Z' }, section: 'A25', row: '1', seats: ['3', '4'],
    quantity: 2, payout: { amount: { amount: '300.00', currency: 'USD' }, amount_eur: { amount: '260.00', currency: 'EUR' }, status: 'paid' },
    sold_at: '2026-11-09T10:00:00.000Z', delivered_at: '2026-11-10T10:00:00.000Z', recipient: { name: 'Jan Novák', email: 'jan@example.com', phone: null } };
  assert.deepEqual(_stagesOf(sale), ['sold', 'delivered', 'paid']);
  assert.deepEqual(_stagesOf({ ...sale, status: 'cancelled' }), ['cancelled']);
  const p = _parsedFor(sale, 'sold');
  assert.deepEqual([p.platform, p.orderId, p.eventDate, p.seat, p.quantity, p.totalAmount, p.currency, p.pricePerTicket, p.buyerEmail],
    ['SyncSeats', '1761470400000123', '2026-11-12', '3, 4', 2, 260, 'EUR', 130, 'jan@example.com']);
  // before the marketplace paid there is only the USD figure
  assert.equal(_parsedFor({ ...sale, payout: { amount: { amount: '300.00', currency: 'USD' }, amount_eur: null, status: 'awaiting_marketplace' } }, 'sold').currency, 'USD');
});

test('SyncSeats draft body: seated row + seats, standing fallback, never published, money as strings', () => {
  const { _draftBody } = require('../src/syncseats');
  const t = { id: 'tk1', section: 'A25', row: '1', seat: '3, 4' };
  const b = _draftBody(t, { eventId: 'b'.repeat(24), quantity: 2, price: 140, faceValue: 45.5, cost: 70.123 });
  assert.equal(b.publish, false);
  const g = b.listings[0];
  assert.deepEqual([g.section, g.row, g.seats, g.quantity, g.price_per_ticket, g.face_value.amount, g.cost_per_ticket.amount, g.split, g.reference],
    ['A25', '1', ['3', '4'], undefined, { amount: '140.00', currency: 'EUR' }, '45.50', '70.12', 'no_singles', 'tk1']);
  assert.deepEqual(_draftBody({ ...t, seat: '20–21' }, { eventId: 'b'.repeat(24), quantity: 2, price: 1 }).listings[0].seats, ['20', '21']);
  // seats unknown or not matching the quantity → standing
  const g2 = _draftBody({ ...t, seat: '' }, { eventId: 'b'.repeat(24), quantity: 2, price: 1 }).listings[0];
  assert.deepEqual([g2.row, g2.seats, g2.quantity], [undefined, undefined, 2]);
  assert.throws(() => _draftBody(t, { eventId: 'x', quantity: 2, price: 1 }), /akce/);
  const { _shortSection } = require('../src/syncseats');
  assert.deepEqual(['Sektor C-Oberrang – Block 131', 'Sektor D – Block 13.1 Home-Area', 'A25', 'Lower Tier East Stand 108'].map(_shortSection), ['Block 131', 'Block 13.1', 'A25', 'Lower Tier East St']);
  assert.throws(() => _draftBody(t, { eventId: 'b'.repeat(24), quantity: 2, price: 0 }), /cena/);
});

test('SyncSeats: a draft published in SyncSeats marks the ticket listed, drafts and sold tickets stay', () => {
  const { _applyListingStates } = require('../src/syncseats');
  const db = { tickets: [
    { id: 'a', status: 'available', externalIds: { syncseatsListingId: 'L1' }, listing: { status: 'prefilled' } },
    { id: 'b', status: 'available', externalIds: { syncseatsListingId: 'L2' } },
    { id: 'c', status: 'sold', externalIds: { syncseatsListingId: 'L3' } }] };
  const n = _applyListingStates(db, { L1: { id: 'L1', status: 'live', price_per_ticket: { amount: '33.02', currency: 'USD' } }, L2: { id: 'L2', status: 'draft' }, L3: { id: 'L3', status: 'live' } }, 'now');
  assert.equal(n, 1);
  assert.deepEqual(db.tickets.map(t => t.status), ['listed', 'available', 'sold']);
  assert.deepEqual([db.tickets[0].platform, db.tickets[0].listing.status, db.tickets[0]._serverAt], ['SyncSeats', 'listed', 'now']);
});

test('sale matching: event day ignores the time, a TV-moved football match within 3 days still matches', () => {
  const { findOpenTicket } = require('../src/ingest/sales');
  const db = { tickets: [
    { id: 'stu', status: 'available', eventName: 'RB Leipzig vs. VfB Stuttgart', eventDate: '2027-01-12T18:30:00', quantity: 3 },
    { id: 'tot', status: 'listed', eventName: 'Tottenham Hotspur v Arsenal', eventDate: '2026-12-05', quantity: 2 },
    { id: 'tot2', status: 'listed', eventName: 'Tottenham Hotspur v Chelsea', eventDate: '2026-12-20', quantity: 2 }] };
  assert.equal(findOpenTicket(db, { event: 'RB Leipzig vs VfB Stuttgart', eventDate: '2027-01-12', quantity: 2 }).match.id, 'stu');
  assert.equal(findOpenTicket(db, { event: 'Tottenham Hotspur vs Arsenal FC', eventDate: '2026-12-06', quantity: 2 }).match.id, 'tot');
  assert.equal(findOpenTicket(db, { event: 'Arsenal vs Everton', eventDate: '2026-12-06', quantity: 2 }).match, null); // one shared word is not enough off-day
});

test('SyncSeats inventory sync: Premier League stays out, purchases map to inventory fields', () => {
  const { _isPremierLeague, _parseIcs, _inventoryBody, _candidates } = require('../src/syncseats-inventory');
  const fx = _parseIcs('BEGIN:VEVENT\r\nSUMMARY:Arsenal v Man City\r\nDTSTART:20261128T173000Z\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nSUMMARY:Crystal Palace v Manchester United\r\nDTSTART:20261212T150000Z\r\nEND:VEVENT\r\n');
  assert.equal(fx.length, 2);
  assert.equal(_isPremierLeague({ eventName: 'Arsenal FC vs Manchester City FC', eventDate: '2026-11-29' }, fx), true);   // moved a day
  assert.equal(_isPremierLeague({ eventName: 'Crystal Palace - Manchester United', eventDate: '2026-12-12' }, fx), true);
  assert.equal(_isPremierLeague({ eventName: 'Arsenal v Borussia Dortmund', eventDate: '2026-11-24' }, fx), false);         // UCL, not PL
  assert.equal(_isPremierLeague({ eventName: 'Backstreet Boys', eventDate: '2027-07-30' }, fx), false);
  const b = _inventoryBody({ id: 't1', quantity: 2, seat: '20–21', section: '218 Kern D', row: '10', purchasePrice: 121.75, currency: 'EUR', purchasePlatform: 'Ticketmaster', purchaseDate: '2026-12-01' }, { id: 'e'.repeat(24) });
  assert.deepEqual([b.seats, b.quantity, b.purchase.amount, b.purchase.date], [['20', '21'], undefined, { amount: '243.50', currency: 'EUR' }, '2026-12-01']);
  assert.equal(_inventoryBody({ id: 't2', quantity: 3, seat: '', purchasePrice: 1800, currency: 'CZK' }, { id: 'e'.repeat(24) }).purchase, undefined);
  const db = { tickets: [{ id: 'old', created: '2026-11-30T10:00:00Z', eventName: 'X', eventDate: '2027-01-01' },
    { id: 'new', created: '2026-12-02T10:00:00Z', eventName: 'Y', eventDate: '2027-01-01' },
    { id: 'listed', created: '2026-12-02T10:00:00Z', eventName: 'Z', eventDate: '2027-01-01', externalIds: { syncseatsListingId: 'l' } }] };
  assert.deepEqual(_candidates(db).map(t => t.id), ['new']);
});

test('agent report: unlisted, burning, undelivered, personal skipped, SyncSeats mismatch + choices', () => {
  const { buildReport } = require('../src/agent-report');
  const now = Date.parse('2026-12-14T10:00:00Z');
  const tickets = [
    { id: 'a', eventName: 'A', eventDate: '2026-12-16', status: 'available' },
    { id: 'p', eventName: 'P', eventDate: '2026-12-15', status: 'available', personal: true },
    { id: 's', eventName: 'S', eventDate: '2026-12-18', status: 'sold' },
    { id: 'l', eventName: 'L', eventDate: '2027-01-10', status: 'listed', externalIds: { syncseatsListingId: 'gone' } },
    { id: 'old', eventName: 'O', eventDate: '2026-12-01', status: 'available' }];
  const ss = { listings: [{ id: 'x', event: { name: 'X' }, section: 'B', marketplaces: [{ id: 'm', name: 'Ticombo', status: 'needs_action', action: { kind: 'fan_section', options: [{ id: 'Home Fans' }] } }] }], sales: [] };
  const r = buildReport(tickets, ss, now);
  assert.deepEqual(r.unlisted.map(t => t.id), ['a']);
  assert.deepEqual(r.burning.map(t => t.id), ['a']);
  assert.deepEqual(r.undelivered.map(t => t.id), ['s']);
  assert.deepEqual(r.syncseatsMismatch.map(t => t.id), ['l']);
  assert.equal(r.syncseatsActions[0].kind, 'fan_section');
});

test('delivery method: PDF, Palace wallet, SeatLabs club, Ticketmaster via Silently', () => {
  const { deliveryMethod } = require('../src/agent-report');
  assert.match(deliveryMethod({ purchasePlatform: 'Ticketmaster', files: [{ name: 'eTicket.pdf' }] }), /PDF/);
  assert.match(deliveryMethod({ purchasePlatform: 'Ticketmaster', eventName: 'Crystal Palace v Arsenal' }), /SeatLabs/);
  assert.match(deliveryMethod({ purchasePlatform: 'Manchester City' }), /SeatLabs/);
  assert.match(deliveryMethod({ purchasePlatform: 'Ticketmaster', eventName: 'Stray Kids', account: 'a@b.c' }), /Silently.*a@b\.c/);
});

test('SyncSeats fan section by rule: away-sounding section → away, else home', () => {
  const { _fanOption } = require('../src/syncseats');
  const opts = ['No Fan Restrictions', 'Crystal Palace FC', 'Arsenal FC', 'Away Fans', 'Home Fans', 'Neutral Fans'];
  assert.equal(_fanOption('AW-W', opts), 'Home Fans');
  assert.equal(_fanOption('Gästeblock 38', opts), 'Away Fans');
  assert.equal(_fanOption('Rang 134', ['Category A']), null);
});
