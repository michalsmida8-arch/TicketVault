'use strict';
// The ingest pipeline for one e-mail:
//   prefilter -> dedupe by Message-ID -> deterministic parsers -> Claude fallback
//   -> dedupe by platform+orderId -> inbox item in the owner's bucket -> notify
// Every decision is appended to state/ingest-log.jsonl so nothing disappears silently.
const crypto = require('crypto');
const fs = require('fs');
const { simpleParser } = require('mailparser');
const cfg = require('../config');
const store = require('../store');
const parsers = require('./parsers');
const llm = require('./llm');
const notify = require('../notify');
const sales = require('./sales');
const purchases = require('./purchases');

const Anthropic = require('@anthropic-ai/sdk');
function isRetryable(e) {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return true; // fix key, then retry
  if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.APIConnectionError) return true;
  if (e instanceof Anthropic.InternalServerError) return true;
  if (e instanceof Anthropic.APIError && (e.status === 529 || e.status >= 500)) return true;
  if (/api key|apiKey|authentication/i.test(e.message || '')) return true;
  // Out of API credit comes back as a plain 400: keep the mail queued until it's topped up.
  if (/credit balance|billing|purchase credits/i.test(e.message || '')) return true;
  return false;
}

const STOP = new Set(['vs', 'v', 'fc', 'the', 'and', 'tickets', 'ticket', 'match', 'league', 'cup', 'rb', 'sc', 'afc', 'cf']);
function words(s) { return new Set(String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(w => w.length > 2 && !STOP.has(w))); }
function findSameEvent(db, parsed) {
  const w = words(parsed.event);
  const shares = (name) => [...words(name)].some(x => w.has(x));
  const t = db.tickets.find(x => x.eventDate === parsed.eventDate && shares(x.eventName));
  if (t) return { type: 'ticket', id: t.id, by: 'event+date' };
  const i = db.inbox.find(x => x.parsed?.eventDate === parsed.eventDate && shares(x.parsed?.event));
  if (i) return { type: 'inbox', id: i.id, by: 'event+date' };
  return null;
}

// Ticket / barcode numbers listed after a "Ticketnummer"-style header. Delivery mails
// without an order number ("mobile tickets available") are told apart by these.
function extractTicketNumbers(text) {
  const t = String(text || '');
  const at = t.search(/ticket\s*-?\s*(nummer|number|nr\.?|no\.?)|barcode|číslo vstupenky/i);
  if (at < 0) return [];
  return [...new Set(t.slice(at, at + 400).match(/\b\d{8,16}\b/g) || [])];
}

function pdfAttachments(mail) {
  return (mail.attachments || []).filter(a => a.content && (/pdf/i.test(a.contentType || '') || /\.pdf$/i.test(a.filename || '')))
    .map(a => ({ ...a, filename: a.filename || 'vstupenka.pdf' }));
}

function newInboxId() { return 'in_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex'); }
function normOrder(s) { return String(s || '').replace(/[^a-z0-9]/gi, '').toLowerCase(); }

// Turn a raw RFC822 buffer into the plain mail object the rest of the pipeline uses.
async function parseRaw(buffer) {
  const p = await simpleParser(buffer);
  return {
    from: p.from?.text || '',
    to: p.to?.text || '',
    subject: p.subject || '',
    date: p.date || new Date(),
    text: p.text || '',
    html: typeof p.html === 'string' ? p.html : '',
    messageId: p.messageId || null,
    attachments: (p.attachments || []).map(a => ({ filename: a.filename, contentType: a.contentType, content: a.content }))
  };
}

// Map an extraction (deterministic or LLM) to the `parsed` object the desktop app renders.
function toParsed(x, mail) {
  const platform = parsers.canonicalPlatform(x.platform || '') || parsers.detectPlatform(mail.from, mail.subject) || null;
  // Hard rule: mail from a marketplace where we sell (Stubhub, Viagogo, SyncSeats)
  // is always a sale, whatever the model said. Cancellations/refunds stay as they are.
  const fromMarketplace = parsers.isSalePlatform(platform) || parsers.isSalePlatform(parsers.detectPlatform(mail.from, ''));
  if (fromMarketplace && ['purchase', 'delivery', 'sale', 'other', 'transfer'].includes(x.kind) && x.relevant !== false) {
    x = { ...x, kind: 'sale' };
  }
  // A marketplace cancellation of OUR sale: handled as a sale stage so it can be reverted.
  if (fromMarketplace && x.kind === 'cancellation' && x.relevant !== false) {
    x = { ...x, kind: 'sale', _cancel: true };
  }
  const purchaseKinds = ['purchase', 'delivery'];
  const kind = x.kind === 'sale' ? 'sale' : (purchaseKinds.includes(x.kind) ? 'purchase' : x.kind);
  const p = {
    success: true,
    kind,
    eventKind: x.kind,
    saleStage: kind === 'sale' ? (x._cancel ? 'cancelled' : parsers.saleStage(mail.subject)) : null,
    listingId: x.listingId || null,
    category: x.category || null,
    platform: fromMarketplace ? (parsers.canonicalPlatform(platform) || parsers.detectPlatform(mail.from, '')) : platform,
    event: x.event || null,
    eventDate: x.eventDate || null,
    eventTime: x.eventTime || null,
    venue: x.venue || null,
    section: x.section || null,
    row: x.row || null,
    seat: x.seat || null,
    quantity: x.quantity || null,
    pricePerTicket: x.pricePerTicket || null,
    totalAmount: x.totalAmount || null,
    grossSubtotal: x.grossSubtotal || null,
    currency: x.currency || null,
    orderId: x.orderId || null,
    purchaseDate: x.purchaseDate || null,
    buyerName: x.buyerName || null,
    buyerEmail: x.buyerEmail || null,
    // just the address: To headers look like "Herr Tomas Smida (Kundennummer 976951)" <x@gmail.com>
    accountEmail: (v => { const m = String(v || '').match(/[^\s<>"(),;]+@[^\s<>"(),;]+/); return m ? m[0] : (v || null); })(x.accountEmail || mail.to),
    confidence: x.confidence ?? null,
    parser: x.parser || 'llm',
    notes: x.notes || null,
    ticketNumbers: extractTicketNumbers(mail.text || mail.html || '')
  };
  if (kind === 'sale') {
    p.saleType = 'sold';
    // Sale price per ticket = our net payout per ticket (the app uses pricePerTicket first).
    if (p.totalAmount && p.quantity) p.pricePerTicket = Math.round((p.totalAmount / p.quantity) * 100) / 100;
  }
  if (x.kind === 'cancellation' || x.kind === 'refund' || x.kind === 'transfer' || x.kind === 'other') {
    // The app has no card for these; show them as "needs attention" with context.
    p.success = false;
    p.kind = x.kind === 'other' ? 'purchase' : x.kind;
    p.error = { cancellation: 'Zrušení objednávky', refund: 'Refundace', transfer: 'Transfer vstupenek', other: 'Nerozpoznaný typ' }[x.kind]
      + (x.orderId ? ` (obj. ${x.orderId})` : '') + (x.event ? ` – ${x.event}` : '') + (x.notes ? `: ${x.notes}` : '');
  }
  return p;
}

// Core: process one already-parsed mail object into the owner's bucket.
// ctx: { mailboxName, owner (user record), dataKey, uid?, rawPath? }
async function ingestParsedMail(mail, ctx) {
  const log = (entry) => store.appendIngestLog({ mailbox: ctx.mailboxName, uid: ctx.uid || null, from: mail.from, subject: mail.subject, messageId: mail.messageId, ...entry });

  // 1) Message-ID dedupe (a forward + the original, or a reconnect re-fetch)
  if (mail.messageId) {
    const db = store.loadBucket(ctx.dataKey);
    const same = i => i.messageId === mail.messageId || (i.mergedMessageIds || []).includes(mail.messageId);
    // A card from a failed extraction (no API credit, outage) is replaced by a fresh run.
    const failed = i => /Extrakce selhala/.test(JSON.stringify(i.parsed || {}));
    if (db.inbox.some(i => same(i) && failed(i)) && !db.inbox.some(i => same(i) && !failed(i))) {
      await store.updateBucket(ctx.dataKey, d => { d.inbox = d.inbox.filter(i => !(same(i) && failed(i))); });
    } else if (db.inbox.some(same)) { log({ result: 'duplicate-message-id' }); return { result: 'duplicate-message-id' }; }
  }

  // 2) Prefilter
  const pre = parsers.prefilter(mail);
  // 2a) With a live SyncSeats key its sales come from the API (other order numbers than the
  // e-mails, so both would apply the same sale twice) — skip the mails, no LLM spent on them.
  if (pre.platform === 'SyncSeats' && ctx.mailboxName !== 'syncseats' && /^ssapi_live_/.test((ctx.owner && ctx.owner.syncseatsKey) || '')) {
    log({ result: 'skipped', reason: 'syncseats-api' });
    return { result: 'skipped', reason: 'syncseats-api' };
  }
  if (cfg.INGEST_PREFILTER && !pre.pass && !ctx.prefilterPassed) {
    // Unknown language / wording: let the cheap triage model decide before giving up.
    let t = null;
    if (pre.reason === 'no-keyword' && cfg.TRIAGE_ENABLED && cfg.LLM_ENABLED) t = await llm.triage(mail.from, mail.subject);
    if (!t || !t.relevant) { log({ result: 'skipped', reason: pre.reason, triage: t && t.answer }); return { result: 'skipped', reason: pre.reason }; }
  }

  // 2b) Viagogo payout summary (several orders in one mail): no LLM needed.
  const payout = parsers.parseViagogoPayout(mail);
  if (payout) return ingestPayout(mail, payout, ctx, log);

  // 3) Deterministic parsers, then Claude
  let extraction = await parsers.runDeterministicParsers(mail);
  let usage = null;
  if (!extraction) {
    if (!cfg.LLM_ENABLED) { log({ result: 'skipped', reason: 'llm-disabled' }); return { result: 'skipped', reason: 'llm-disabled' }; }
    try {
      const r = await llm.extractFromMail(mail);
      extraction = r.data; usage = r.usage;
    } catch (e) {
      log({ result: 'error', error: e.message });
      // Transient / config problems (no key, rate limit, overload, network): do NOT
      // consume the mail. The IMAP worker keeps the checkpoint and retries later.
      if (isRetryable(e)) { const err = new Error('retryable: ' + e.message); err.retryable = true; throw err; }
      // Keep it visible: an error card in the inbox is better than silence.
      extraction = { relevant: true, kind: 'other', confidence: 0, notes: 'Extrakce selhala: ' + e.message };
    }
  }
  if (extraction.relevant === false) { log({ result: 'irrelevant', platform: pre.platform, usage }); return { result: 'irrelevant' }; }

  const parsed = toParsed(extraction, mail);

  // 4a) Marketplace sales: apply straight to the inventory when exactly one ticket matches.
  if (parsed.success && parsed.kind === 'sale') return ingestSale(mail, parsed, ctx, usage, log);

  // 4) Order-ID dedupe: same platform + order already in inbox or already a ticket.
  let dupOf = null;
  if (parsed.orderId) {
    const db = store.loadBucket(ctx.dataKey);
    const key = normOrder(parsed.orderId);
    const plat = (parsed.platform || '').toLowerCase();
    const inInbox = db.inbox.find(i => normOrder(i.parsed?.orderId) === key && (i.parsed?.platform || '').toLowerCase() === plat);
    // Only *OrderId keys: a listing ID on an unsold ticket must not make a "sold" mail a duplicate.
    const inTickets = db.tickets.find(t => Object.entries(t.externalIds || {})
      .some(([k, v]) => /OrderId$/i.test(k) && normOrder(v) === key));
    // Prefer the ticket (also the one an approved card created): PDFs that come later belong on it.
    const viaCard = inInbox?.autoApplied?.ticketId && db.tickets.find(t => t.id === inInbox.autoApplied.ticketId);
    const ticket = inTickets || viaCard;
    dupOf = ticket ? { type: 'ticket', id: ticket.id } : inInbox ? { type: 'inbox', id: inInbox.id } : null;
  }
  // Deliveries without an order number (e.g. "mobile tickets available"): match by
  // event date + a shared significant word in the event name.
  // A delivery WITH its own order number is a separate order (3 Palace orders on 17. 12. were swallowed as one).
  if (!dupOf && parsed.eventKind === 'delivery' && !parsed.orderId && parsed.eventDate && parsed.event) {
    dupOf = findSameEvent(store.loadBucket(ctx.dataKey), parsed);
  }
  // Same match, but ticket numbers we have never seen = MORE tickets (one mail per
  // transfer/order), not a repeat. Add them to the pending card, or make a new one.
  if (dupOf && dupOf.by === 'event+date' && parsed.ticketNumbers.length) {
    const db = store.loadBucket(ctx.dataKey);
    const known = JSON.stringify([...db.tickets.filter(t => t.eventDate === parsed.eventDate),
      ...db.inbox.filter(i => i.parsed?.eventDate === parsed.eventDate)]);
    const fresh = parsed.ticketNumbers.filter(n => !known.includes(n));
    if (fresh.length) {
      const merged = dupOf.type === 'inbox' && await store.updateBucket(ctx.dataKey, d => {
        const it = d.inbox.find(i => i.id === dupOf.id);
        if (!it || it.state !== 'pending_review' || !it.parsed) return false;
        const now = new Date().toISOString();
        it.parsed.quantity = (Number(it.parsed.quantity) || 0) + fresh.length;
        it.parsed.ticketNumbers = [...new Set([...(it.parsed.ticketNumbers || []), ...fresh])];
        it.parsed.notes = [it.parsed.notes, `+${fresh.length} ks z e-mailu ${mail.date ? new Date(mail.date).toISOString().slice(0, 16).replace('T', ' ') : ''}: ${fresh.join(', ')}`].filter(Boolean).join(' · ');
        if (mail.messageId) it.mergedMessageIds = [...(it.mergedMessageIds || []), mail.messageId];
        it._serverAt = now;
        return true;
      });
      if (merged) {
        log({ result: 'merged-delivery', inboxId: dupOf.id, added: fresh });
        return { result: 'merged-delivery', inboxId: dupOf.id, added: fresh };
      }
      dupOf = null;
    }
  }
  const pdfs = pdfAttachments(mail);
  if (dupOf && ['delivery', 'purchase', 'sale'].includes(parsed.eventKind)) {
    // A later mail for a ticket we already have (e.g. the e-tickets themselves):
    // keep its PDFs on that ticket so delivery to the buyer is one click away.
    if (pdfs.length && dupOf.type === 'ticket') {
      const files = pdfs.map(a => store.saveFile(ctx.dataKey, 'att_' + dupOf.id, a.filename, a.content));
      await store.updateBucket(ctx.dataKey, db => {
        const i = db.tickets.findIndex(t => t.id === dupOf.id);
        if (i < 0) return;
        const now = new Date().toISOString();
        const have = new Set((db.tickets[i].files || []).map(x => x.name));
        db.tickets[i] = { ...db.tickets[i], files: [...(db.tickets[i].files || []), ...files.filter(x => !have.has(x.name))], updated: now, _serverAt: now };
      });
      log({ result: 'attached-pdf', ticketId: dupOf.id, files: files.map(x => x.name) });
      return { result: 'attached-pdf', dupOf };
    }
    // Card still waiting for approval: put the PDFs on the card, approval carries them to the ticket.
    if (pdfs.length && dupOf.type === 'inbox') {
      const attached = await store.updateBucket(ctx.dataKey, db => {
        const it = db.inbox.find(x => x.id === dupOf.id);
        if (!it || it.state !== 'pending_review') return null;
        const have = new Set((it.files || []).map(x => x.name));
        const files = pdfs.filter(a => !have.has(a.filename)).map(a => store.saveFile(ctx.dataKey, it.id, a.filename, a.content));
        it.files = [...(it.files || []), ...files];
        it._serverAt = new Date().toISOString();
        return files.map(x => x.name);
      });
      if (attached) {
        log({ result: 'attached-pdf', inboxId: dupOf.id, files: attached });
        return { result: 'attached-pdf', dupOf };
      }
    }
    log({ result: 'duplicate-order', kind: parsed.eventKind, dupOf });
    return { result: 'duplicate-order', dupOf };
  }

  // 5) Write the inbox item
  const itemId = newInboxId();
  const files = pdfs.map(a => store.saveFile(ctx.dataKey, itemId, a.filename, a.content));
  const item = {
    id: itemId,
    files,
    state: 'pending_review',
    receivedAt: (mail.date ? new Date(mail.date) : new Date()).toISOString(),
    createdAt: new Date().toISOString(),
    from: mail.from, to: mail.to, subject: mail.subject, messageId: mail.messageId || null,
    parsed,
    source: { mailbox: ctx.mailboxName, uid: ctx.uid || null, rawPath: ctx.rawPath || null, model: usage ? cfg.CLAUDE_MODEL : null, usage },
    relatedTo: dupOf,
    _serverAt: new Date().toISOString()
  };
  const outcome = await store.updateBucket(ctx.dataKey, db => {
    if (parsed.kind !== 'purchase' || !parsed.success) { db.inbox.push(item); return { applied: false }; }
    const dups = purchases.findDuplicates(db, parsed);
    if (dups.certain.length) {
      const t = dups.certain[0];
      const have = new Set((t.files || []).map(x => x.name));
      const add = files.filter(x => !have.has(x.name));
      if (add.length) { const now = new Date().toISOString(); Object.assign(t, { files: [...(t.files || []), ...add], updated: now, _serverAt: now }); }
      return { duplicate: true, ticketId: t.id };
    }
    if (dups.possible.length) item.possibleDuplicate = dups.possible.map(t => t.id);
    const why = !cfg.AUTO_ADD_PURCHASES ? 'auto-add-off'
      : dups.possible.length ? 'possible-duplicate'
      : purchases.blocker(parsed, cfg.AUTO_ADD_MIN_CONFIDENCE);
    if (!why) {
      const ticket = purchases.buildTicket(parsed, mail, item.receivedAt);
      if (files.length) ticket.files = files;
      db.tickets.push(ticket);
      item.state = 'approved';
      item.resolvedAt = new Date().toISOString();
      item.autoApplied = { action: 'purchase-added', ticketId: ticket.id };
      db.inbox.push(item);
      return { applied: true, ticketId: ticket.id };
    }
    item.autoApplyReason = why;
    db.inbox.push(item);
    return { applied: false, reason: why };
  });
  if (outcome.duplicate) {
    log({ result: 'duplicate-order', kind: 'purchase', ticketId: outcome.ticketId });
    return { result: 'duplicate-order', ticketId: outcome.ticketId };
  }
  log({ result: outcome.applied ? 'applied' : 'created', inboxId: item.id, kind: parsed.kind, platform: parsed.platform, orderId: parsed.orderId,
    confidence: parsed.confidence, parser: parsed.parser, action: outcome.applied ? 'purchase-added' : undefined, reason: outcome.reason, usage });

  // 6) Notify the owner (instant, one line)
  if (ctx.owner) {
    const price = parsed.totalAmount ? ` ${parsed.totalAmount} ${parsed.currency || ''}` : '';
    const title = parsed.success
      ? `${parsed.kind === 'sale' ? ({ sold: '💰 Prodáno', delivered: '📦 Doručeno kupci', paid: '💶 Výplata' }[parsed.saleStage] || '💰 Prodej') : (outcome.applied ? '🛒 Nákup přidán' : '🛒 Nákup ke schválení')}: ${parsed.event || mail.subject}${price}`
      : `⚠ Ke kontrole: ${mail.subject}`;
    notify.pushToUser(ctx.owner, title, `${parsed.platform || '—'} · ${parsed.quantity || '?'} ks · ${parsed.eventDate || '?'}\nSchránka: ${ctx.mailboxName}`)
      .catch(e => console.warn('[notify]', e.message));
  }
  return { result: 'created', item };
}

const STAGE_TITLE = { sold: '💰 Prodáno', delivered: '📦 Doručeno kupci', paid: '💶 Výplata' };
const ACTION_TEXT = {
  sold: 'označeno jako prodané', delivered: 'označeno jako doručené', paid: 'výplata označena jako přijatá',
  'sold+delivered': 'označeno jako prodané a doručené', 'sold+paid': 'označeno jako prodané a vyplacené',
  'already-delivered': 'už bylo doručené, doplněno číslo objednávky',
  cancelled: 'prodej zrušen, vstupenka vrácena do prodeje', 'cancelled-merged': 'prodej zrušen, kusy vráceny do původního řádku'
};
STAGE_TITLE.cancelled = '↩️ Prodej zrušen';

async function ingestSale(mail, parsed, ctx, usage, log) {
  const item = {
    id: newInboxId(),
    state: 'pending_review',
    receivedAt: (mail.date ? new Date(mail.date) : new Date()).toISOString(),
    createdAt: new Date().toISOString(),
    from: mail.from, to: mail.to, subject: mail.subject, messageId: mail.messageId || null,
    parsed,
    source: { mailbox: ctx.mailboxName, uid: ctx.uid || null, rawPath: ctx.rawPath || null, model: usage ? cfg.CLAUDE_MODEL : null, usage },
    _serverAt: new Date().toISOString()
  };
  const outcome = await store.updateBucket(ctx.dataKey, db => {
    // Same order + same stage already recorded -> duplicate mail.
    const key = normOrder(parsed.orderId);
    if (key && db.inbox.some(i => normOrder(i.parsed?.orderId) === key && (i.parsed?.saleStage || 'sold') === parsed.saleStage && i.parsed?.kind === 'sale')) {
      return { duplicate: true, reason: 'inbox-same-order-stage' };
    }
    if (!cfg.AUTO_APPLY_SALES) { db.inbox.push(item); return { applied: false, reason: 'auto-apply-off' }; }
    const r = sales.applySale(db, parsed, mail.date);
    if (r.duplicate) return r;
    if (r.applied) {
      item.state = 'approved';
      item.resolvedAt = new Date().toISOString();
      item.autoApplied = { action: r.action, ticketId: r.ticketId, remainingId: r.remainingId || null, by: r.by || 'order' };
    } else {
      item.suggestedTicketIds = r.candidates || [];
      item.autoApplyReason = r.reason;
    }
    db.inbox.push(item);
    return r;
  });
  if (outcome.duplicate) {
    log({ result: 'duplicate-order', kind: 'sale', stage: parsed.saleStage, reason: outcome.reason, ticketId: outcome.ticketId });
    return { result: 'duplicate-order', reason: outcome.reason };
  }
  log({ result: outcome.applied ? 'applied' : 'created', inboxId: item.id, kind: 'sale', stage: parsed.saleStage, platform: parsed.platform,
    orderId: parsed.orderId, action: outcome.action, reason: outcome.reason, ticketId: outcome.ticketId, usage });

  if (ctx.owner) {
    const price = parsed.totalAmount ? ` ${parsed.totalAmount} ${parsed.currency || ''}` : '';
    const title = `${STAGE_TITLE[parsed.saleStage] || '💰 Prodej'}: ${parsed.event || mail.subject}${price}`;
    const status = outcome.applied
      ? `✅ Automaticky ${ACTION_TEXT[outcome.action] || outcome.action}`
      : `👀 Nespárováno (${outcome.reason}), zkontroluj v Příchozích`;
    notify.pushToUser(ctx.owner, title, `${status}\n${parsed.platform || '—'} · ${parsed.quantity || '?'} ks · ${parsed.eventDate || '?'}`)
      .catch(e => console.warn('[notify]', e.message));
  }
  if (outcome.applied && outcome.action === 'sold' && ctx.owner) crossListing(ctx, parsed, outcome).catch(e => console.warn('[seatiks]', e.message));
  return { result: outcome.applied ? 'applied' : 'created', item, outcome };
}

// One ticket, several shops: a sale elsewhere takes the Seatiks listing off sale (all its
// marketplaces); a Seatiks sale reminds the user of a direct StubHub/Viagogo listing to remove.
async function crossListing(ctx, parsed, outcome) {
  const db = store.loadBucket(ctx.dataKey);
  const t = db.tickets.find(x => x.id === outcome.ticketId);
  const ext = (t && t.externalIds) || {};
  if (!/seatiks/i.test(parsed.platform || '')) {
    if (!ext.seatiksListingId) return;
    const done = await require('../seatiks').unpublishForTicket(ctx.owner, t);
    if (done) notify.pushToUser(ctx.owner, '🔻 Staženo ze Seatiks', `${t.eventName}: prodáno na ${parsed.platform}, inzerát na Seatiks je stažený ze všech tržišť.${outcome.remainingId ? ' Zbylé kusy zalistuj znovu.' : ''}`).catch(() => {});
  } else {
    const other = [ext.stubhubListingId && 'StubHub', ext.viagogoListingId && 'Viagogo'].filter(Boolean);
    if (other.length) notify.pushToUser(ctx.owner, '⚠️ Stáhni přímý inzerát', `${t.eventName}: prodáno přes Seatiks — inzerát na ${other.join(' a ')} stáhni, ať se lístky neprodají dvakrát.`).catch(() => {});
  }
}

// Entry point used by the IMAP client: raw buffer + mailbox context.
async function ingestRaw(buffer, ctx) {
  const mail = await parseRaw(buffer);
  return ingestParsedMail(mail, ctx);
}

// Re-run the whole extraction for one inbox item from its stored .eml
// (after improving parsers/prompt or adding examples). Replaces `parsed`,
// keeps user overrides and state.
// Mark every order of a payout as paid on the ticket(s) carrying that Viagogo order
// number. Matching is by order number only: a payout must never sell an open ticket.
// One inbox card summarises the payout; it is resolved when every order matched.
async function ingestPayout(mail, payout, ctx, log) {
  const fmt = n => n.toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cz = iso => iso ? iso.split('-').reverse().map(Number).join('. ') : '?';
  const outcome = await store.updateBucket(ctx.dataKey, db => {
    const now = new Date().toISOString();
    const matched = [], missing = [], already = [];
    for (const o of payout.orders) {
      const rows = db.tickets.filter(t => normOrder((t.externalIds || {}).viagogoOrderId) === normOrder(o.orderId));
      if (!rows.length) { missing.push(o); continue; }
      if (rows.every(t => t.paidOut)) { already.push(o); continue; }
      const qty = rows.reduce((s, t) => s + (Number(t.quantity) || 1), 0);
      for (const t of rows) {
        const i = db.tickets.findIndex(x => x.id === t.id);
        const share = Math.round(o.amount * (Number(t.quantity) || 1) / qty * 100) / 100;
        db.tickets[i] = { ...t, paidOut: true, paidOutDate: payout.paidDate || now.slice(0, 10), paidOutAmount: share,
          status: t.status === 'sold' ? 'delivered' : t.status, deliveredAt: t.deliveredAt || (t.status === 'sold' ? now : t.deliveredAt),
          updated: now, _serverAt: now };
      }
      matched.push({ ...o, ticketIds: rows.map(t => t.id) });
    }
    const line = o => `${o.orderId} (${o.event || 'akce neuvedena'}, prodáno ${cz(o.saleDate)}, ${o.quantity} ks, ${fmt(o.amount)} ${o.currency})`;
    const summary = `Výplata Viagogo ${payout.paymentRef} (${cz(payout.paidDate)}): ${payout.orders.length} objednávek, ${fmt(payout.total)} ${payout.currency}.`
      + ` Označeno jako vyplacené: ${matched.length}${already.length ? `, už dřív vyplacené: ${already.length}` : ''}.`
      + (missing.length ? ` V inventáři nejsou: ${missing.map(line).join('; ')}.` : '');
    const item = {
      id: newInboxId(),
      state: missing.length ? 'pending_review' : 'approved',
      receivedAt: (mail.date ? new Date(mail.date) : new Date()).toISOString(),
      createdAt: now,
      from: mail.from, to: mail.to, subject: mail.subject, messageId: mail.messageId || null,
      parsed: { success: false, kind: 'payout', platform: 'Viagogo', orderId: payout.paymentRef, totalAmount: payout.total, currency: payout.currency,
        error: summary, notes: summary, payout: { ...payout, matched: matched.map(m => m.orderId), missing: missing.map(m => m.orderId) }, parser: 'viagogo-payout', confidence: 1 },
      source: { mailbox: ctx.mailboxName, uid: ctx.uid || null, rawPath: ctx.rawPath || null, model: null },
      _serverAt: now
    };
    if (!missing.length) { item.resolvedAt = now; item.autoApplied = { action: 'payout', ticketIds: matched.flatMap(m => m.ticketIds) }; }
    db.inbox.push(item);
    return { item, matched, missing, already };
  });
  log({ result: outcome.missing.length ? 'created' : 'applied', kind: 'payout', inboxId: outcome.item.id, paymentRef: payout.paymentRef,
    matched: outcome.matched.map(m => m.orderId), missing: outcome.missing.map(m => m.orderId) });
  return { result: outcome.missing.length ? 'created' : 'applied', item: outcome.item };
}

async function reprocessInboxItem(user, inboxId) {
  const db = store.loadBucket(user.dataKey);
  const item = db.inbox.find(i => i.id === inboxId);
  if (!item) throw new Error('Položka nenalezena.');
  if (!item.source?.rawPath || !fs.existsSync(item.source.rawPath)) throw new Error('Původní e-mail není uložen.');
  const mail = await parseRaw(fs.readFileSync(item.source.rawPath));
  let extraction = await parsers.runDeterministicParsers(mail);
  if (!extraction) extraction = (await llm.extractFromMail(mail)).data;
  const parsed = toParsed(extraction, mail);
  await store.updateBucket(user.dataKey, d => { const it = d.inbox.find(i => i.id === inboxId); if (it) { it.parsed = parsed; it.reprocessedAt = new Date().toISOString(); } });
  store.appendIngestLog({ result: 'reprocessed', inboxId, parsed });
  return { ok: true, parsed };
}

module.exports = { ingestRaw, ingestParsedMail, parseRaw, reprocessInboxItem, toParsed, ingestSale };
