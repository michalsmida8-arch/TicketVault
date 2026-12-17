'use strict';
// Data routes used by the desktop app's cloud sync:
//   GET  /db                    whole bucket
//   PUT  /db                    replace bucket (server-side inbox items are preserved)
//   POST /ticket                upsert one ticket
//   POST /purchase              new purchase from another source (Jarvis 2 / Silently) with duplicate check
//   DELETE /ticket/:id
//   POST /tickets/bulk-delete   { ids }
// plus ingest helpers:
//   GET  /inbox/raw/:id         original e-mail (.eml) of an inbox item
//   POST /ingest/email          manual/webhook ingest { from, subject, text, html, date }
//   POST /ingest/reprocess/:id  re-run extraction on the stored raw e-mail
//   GET  /ingest/status         mailbox connection state
//   POST /delivery/draft        buyer e-mail with ticket links -> Gmail draft (never sent)
const express = require('express');
const fs = require('fs');
const { requireAuth } = require('./auth');
const store = require('./store');

const router = express.Router();
router.use(requireAuth);

// ---- protecting server-side ticket changes (auto-applied sales) ------------------
// The ingest marks tickets sold/delivered/paid and stamps them with _serverAt. The
// app may still hold an older copy and push it back (full PUT /db, or POST /ticket
// when the user edits something else). A client copy is "stale" when its `updated`
// is older than the server change; then the server-owned sale fields win.
const SERVER_FIELDS = ['delivery', 'listing', 'status', 'quantity', 'salePrice', 'saleCurrency', 'saleDate', 'buyerName', 'buyerEmail',
  'deliveredAt', 'paidOut', 'paidOutDate', 'paidOutAmount', 'externalIds', 'notes', 'platform', '_serverAt', 'updated'];
function isStale(client, server) {
  return !!(server && server._serverAt && String(client.updated || client.created || '') < String(server._serverAt));
}
function keepServerFields(client, server) {
  const out = { ...client };
  for (const f of SERVER_FIELDS) { if (f in server) out[f] = server[f]; else delete out[f]; }
  return out;
}
function mergeTickets(serverTickets, clientTickets, pulledAt, deleted = {}) {
  const byId = new Map(serverTickets.map(t => [t.id, t]));
  const seen = new Set();
  // A row the server deleted after the client's copy was made stays deleted.
  const alive = clientTickets.filter(c => !(deleted[c.id] && String(c.updated || c.created || '') < String(deleted[c.id])));
  const out = alive.map(c => {
    seen.add(c.id);
    const s = byId.get(c.id);
    return s && isStale(c, s) ? { ...c, ...keepServerFields(c, s) } : c;
  });
  // Tickets the server created (split rows) after the client last pulled.
  for (const s of serverTickets) {
    if (!seen.has(s.id) && s._serverAt && new Date(s._serverAt).getTime() >= pulledAt) out.push(s);
  }
  return out;
}

// When did each user last pull the DB? PUT /db uses it to decide which server
// inbox items the client could not have known about yet.
const lastPull = new Map();

router.get('/db', (req, res) => {
  const db = store.loadBucket(req.user.dataKey);
  lastPull.set(req.user.id, Date.now());
  res.json(db);
});

router.put('/db', async (req, res) => {
  const incoming = req.body;
  if (!incoming || typeof incoming !== 'object' || !Array.isArray(incoming.tickets)) {
    return res.status(400).json({ error: 'Neplatné tělo požadavku (očekávám celou DB).' });
  }
  const pulledAt = lastPull.get(req.user.id) || 0;
  const count = await store.updateBucket(req.user.dataKey, db => {
    const knownIds = new Set((incoming.inbox || []).map(i => i.id));
    // Inbox items the ingest created after the client's last GET are unknown to
    // the client and must survive the full replace. Anything older that the client
    // dropped (clearResolvedInbox) stays dropped.
    // createdAt is server time (set by the ingest), so it compares cleanly with pulledAt.
    const preserved = (db.inbox || []).filter(i =>
      !knownIds.has(i.id) && new Date(i.createdAt || i.receivedAt || 0).getTime() >= pulledAt);
    const merged = store.ensureSchema({ ...incoming });
    // Inbox items the server changed later than the client's copy (auto-resolved) keep the server version.
    const serverInbox = new Map((db.inbox || []).map(i => [i.id, i]));
    const clientInbox = (incoming.inbox || []).map(c => {
      const s = serverInbox.get(c.id);
      return s && s._serverAt && String(c._serverAt || '') < String(s._serverAt) ? s : c;
    });
    merged.inbox = [...clientInbox, ...preserved];
    merged.tickets = mergeTickets(db.tickets || [], incoming.tickets, pulledAt, db._deletedTickets || {});
    if (db._deletedTickets) merged._deletedTickets = db._deletedTickets;   // server-only field survives the replace
    merged.created = db.created || merged.created;
    Object.assign(db, merged);
    for (const k of Object.keys(db)) if (!(k in merged)) delete db[k];
    return db.tickets.length;
  });
  res.json({ ok: true, count });
});

router.post('/ticket', async (req, res) => {
  const ticket = req.body;
  if (!ticket || typeof ticket !== 'object') return res.status(400).json({ error: 'Neplatná vstupenka.' });
  const saved = await store.updateBucket(req.user.dataKey, db => {
    const now = new Date().toISOString();
    const tomb = (db._deletedTickets || {})[ticket.id];
    if (tomb && String(ticket.updated || ticket.created || '') < String(tomb)) return { ...ticket, _ignored: 'deleted-on-server' };
    if (ticket.id) {
      const idx = db.tickets.findIndex(t => t.id === ticket.id);
      if (idx >= 0) {
        const cur = db.tickets[idx];
        const incoming = isStale(ticket, cur) ? keepServerFields(ticket, cur) : ticket;
        db.tickets[idx] = { ...cur, ...incoming, updated: now };
        return db.tickets[idx];
      }
      const t = { ...ticket, created: ticket.created || now }; db.tickets.push(t); return t;
    }
    const t = { ...ticket, id: 't_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11), created: now };
    db.tickets.push(t);
    return t;
  });
  res.json({ ok: true, ticket: saved });
});

// POST /purchase – nákup z jiného zdroje (Jarvis 2: checkout/objednávka ze Silently) se stejnou kontrolou
// duplicit jako nákupy z e-mailů (ingest/purchases.js). Stejné číslo objednávky = vždy 409; podobný lístek
// (datum + název + počet/cena) = 409 possibleDuplicate, dokud klient nepošle force:true (Michal potvrdil).
router.post('/purchase', async (req, res) => {
  const { findDuplicates, buildTicket } = require('./ingest/purchases');
  const b = req.body || {};
  const p = { event: String(b.event || '').trim(), eventDate: String(b.eventDate || '').slice(0, 10), eventTime: b.eventTime || '', venue: b.venue || '',
    section: b.section || '', row: b.row || '', seat: b.seat || '', quantity: Number(b.quantity) || 0,
    totalAmount: Number(b.totalAmount) || null, pricePerTicket: Number(b.pricePerTicket) || null, currency: b.currency || 'EUR',
    orderId: b.orderId ? String(b.orderId) : '', platform: b.platform || 'Ticketmaster', accountEmail: b.accountEmail || '', category: b.category || 'concert' };
  if (!p.event || !/^\d{4}-\d{2}-\d{2}$/.test(p.eventDate) || !(p.quantity > 0)) return res.status(400).json({ error: 'Chybí akce, datum akce nebo počet kusů.' });
  const result = await store.updateBucket(req.user.dataKey, db => {
    const dup = findDuplicates(db, p);
    if (dup.certain.length) return { status: 409, body: { error: 'Nákup už v TicketVaultu je (stejné číslo objednávky).', duplicate: true, ticketIds: dup.certain.map(t => t.id) } };
    if (dup.possible.length && !b.force) return { status: 409, body: { error: 'V TicketVaultu je podobný lístek – zkontroluj, jestli to není stejný nákup.', possibleDuplicate: true, tickets: dup.possible.map(t => ({ id: t.id, event: t.eventName, date: t.eventDate, quantity: t.quantity, account: t.account, section: t.section })) } };
    const t = buildTicket(p, { subject: '' }, new Date().toISOString());
    t.notes = `Přidáno z Jarvise (${b.source || 'Silently'}${b.note ? ' · ' + String(b.note).slice(0, 200) : ''})`;
    db.tickets.push(t);
    return { status: 200, body: { ok: true, ticket: t } };
  });
  res.status(result.status).json(result.body);
});

router.delete('/ticket/:id', async (req, res) => {
  await store.updateBucket(req.user.dataKey, db => { db.tickets = db.tickets.filter(t => t.id !== req.params.id); });
  res.json({ ok: true });
});

router.post('/tickets/bulk-delete', async (req, res) => {
  const ids = new Set((req.body || {}).ids || []);
  await store.updateBucket(req.user.dataKey, db => { db.tickets = db.tickets.filter(t => !ids.has(t.id)); });
  res.json({ ok: true });
});

// ---- ingest helpers ------------------------------------------------------------
// Attachments kept from e-mails (ticket PDFs). Paths are always inside the
// caller's own bucket folder, so users can never read each other's files.
router.get('/files/:inboxId/:name', (req, res) => {
  const p = store.filePath(req.user.dataKey, req.params.inboxId, req.params.name);
  if (!fs.existsSync(p)) return res.status(404).json({ error: 'Soubor nenalezen.' });
  res.type(/\.pdf$/i.test(p) ? 'application/pdf' : 'application/octet-stream').send(fs.readFileSync(p));
});

router.get('/inbox/raw/:id', (req, res) => {
  const db = store.loadBucket(req.user.dataKey);
  const item = db.inbox.find(i => i.id === req.params.id);
  if (!item || !item.source?.rawPath || !fs.existsSync(item.source.rawPath)) return res.status(404).json({ error: 'Původní e-mail není uložen.' });
  res.type('message/rfc822').send(fs.readFileSync(item.source.rawPath));
});

router.post('/ingest/email', async (req, res) => {
  const { ingestParsedMail } = require('./ingest/pipeline');
  const b = req.body || {};
  if (!b.subject && !b.text && !b.html) return res.status(400).json({ error: 'Chybí obsah e-mailu.' });
  try {
    const r = await ingestParsedMail({
      from: b.from || '', to: b.to || '', subject: b.subject || '', date: b.date ? new Date(b.date) : new Date(),
      text: b.text || '', html: b.html || '', messageId: b.messageId || null, attachments: []
    }, { mailboxName: 'webhook', owner: req.user, dataKey: req.user.dataKey });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/ingest/reprocess/:id', async (req, res) => {
  const { reprocessInboxItem } = require('./ingest/pipeline');
  try { res.json(await reprocessInboxItem(req.user, req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/ingest/status', (req, res) => {
  const { getStatus } = require('./ingest/imap');
  res.json(getStatus());
});

router.post('/delivery/draft', async (req, res) => {
  const delivery = require('./delivery');
  try { res.json(await delivery.saveDraft(req.user, req.body)); }
  catch (e) { res.status(e.status || 500).json({ error: e.message, duplicate: e.duplicate || undefined, ticketId: e.ticketId, draftAt: e.draftAt }); }
});

module.exports = router;
