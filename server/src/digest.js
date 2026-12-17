'use strict';
// Daily digest per user: pending inbox items, events in the next 7 days,
// sold-but-undelivered tickets, unsold tickets with an event within 7 days.
// Sent once a day at DIGEST_HOUR (server local time) to every channel the user enabled.
const cfg = require('./config');
const store = require('./store');
const notify = require('./notify');
const { deliveryMethod } = require('./agent-report');

function buildDigest(user) {
  const db = store.loadBucket(user.dataKey);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const in7 = new Date(today.getTime() + 7 * 86400000);
  const d = (s) => { const x = new Date(s); return isNaN(x) ? null : x; };

  const pending = db.inbox.filter(i => !i.state || i.state === 'pending_review');
  const upcoming = db.tickets.filter(t => { const x = d(t.eventDate); return x && x >= today && x <= in7 && t.status !== 'cancelled'; })
    .sort((a, b) => String(a.eventDate).localeCompare(String(b.eventDate)));
  const undelivered = upcoming.filter(t => t.status === 'sold');
  const unsold = upcoming.filter(t => t.status === 'available' || t.status === 'listed');

  const lines = [];
  lines.push(`TicketVault souhrn ${new Date().toLocaleDateString('cs-CZ')}`);
  lines.push(`📥 Ke kontrole v Příchozích: ${pending.length}`);
  lines.push(`📅 Akce do 7 dnů: ${upcoming.length}`);
  for (const t of upcoming.slice(0, 15)) {
    lines.push(`  • ${t.eventDate} ${t.eventName} — ${t.quantity} ks, ${t.status}${t.platform ? ' (' + t.platform + ')' : ''}`);
  }
  if (undelivered.length) lines.push(`🚚 Prodané, neodeslané: ${undelivered.length}`);
  if (unsold.length) lines.push(`⚠ Neprodané do 7 dnů: ${unsold.length}`);
  return { text: lines.join('\n'), total: pending.length + upcoming.length, pending: pending.length, upcoming: upcoming.length };
}

async function sendDigestForUser(user, { force = false } = {}) {
  const { text, total } = buildDigest(user);
  const channels = {};
  if (user.email && (user.digestEnabled || force)) channels.email = await notify.email(user.email, 'TicketVault – denní souhrn', text);
  if (user.discordEnabled && user.discordWebhook) channels.discord = await notify.discord(user.discordWebhook, '```\n' + text + '\n```');
  if (user.pushoverEnabled && user.pushoverUser && user.pushoverToken) channels.pushover = await notify.pushover(user.pushoverUser, user.pushoverToken, 'TicketVault souhrn', text);
  return { total, channels, messageId: channels.email?.messageId || null, text };
}

const lastRun = new Set();   // 'YYYY-MM-DD@H' already sent
function startScheduler() {
  setInterval(async () => {
    const now = new Date();
    const slot = now.toLocaleDateString('sv-SE') + '@' + now.getHours();
    if (!cfg.DIGEST_HOURS.includes(now.getHours()) || lastRun.has(slot)) return;
    lastRun.add(slot);
    for (const u of store.loadUsers()) {
      const wants = (u.digestEnabled && u.email) || (u.discordEnabled && u.discordWebhook) || (u.pushoverEnabled && u.pushoverUser);
      if (!wants) continue;
      try { const r = await sendDigestForUser(u); console.log(`[digest] ${u.username}:`, JSON.stringify(r.channels)); }
      catch (e) { console.error(`[digest] ${u.username} failed:`, e.message); }
    }
  }, 60 * 1000).unref();
  console.log(`[digest] scheduled daily at ${cfg.DIGEST_HOURS.map(h => h + ':00').join(', ')}`);
}

// ---- deadline alerts: undelivered sales and unlisted tickets close to the event ----
const path = require('path');
const fs = require('fs');
const ALERTS_FILE = path.join(cfg.DATA_DIR, 'state', 'alerts-sent.json');
function loadSent() { try { return JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8')); } catch { return {}; } }
function saveSent(x) { try { fs.writeFileSync(ALERTS_FILE, JSON.stringify(x)); } catch (e) { console.error('[alerts] save failed', e.message); } }

function dueAlerts(user, today = new Date()) {
  const db = store.loadBucket(user.dataKey);
  const t0 = new Date(today); t0.setHours(0, 0, 0, 0);
  const days = d => { const x = new Date(d); if (isNaN(x)) return null; x.setHours(0, 0, 0, 0); return Math.round((x - t0) / 86400000); };
  const out = [];
  for (const t of db.tickets) {
    const d = days(t.eventDate);
    if (d === null || d < -1) continue;
    if (t.status === 'sold' && d <= 2) out.push({ key: 'deliver:' + t.id, level: 'deliver', t, d });
    else if (t.status === 'available' && d <= 7) out.push({ key: 'list:' + t.id, level: 'list', t, d });
  }
  return out;
}

async function runDeadlineAlerts(now = new Date()) {
  const day = now.toLocaleDateString('sv-SE');
  const sent = loadSent();
  for (const k of Object.keys(sent)) if (sent[k] < day) delete sent[k];   // keep only today
  for (const u of store.loadUsers()) {
    const wantsPush = (u.discordEnabled && u.discordWebhook) || (u.pushoverEnabled && u.pushoverUser && u.pushoverToken);
    // No Discord/Pushover: fall back to the digest e-mail address.
    const canEmail = !wantsPush && cfg.SMTP && u.email && u.digestEnabled;
    if (!wantsPush && !canEmail) continue;
    const fresh = dueAlerts(u, now).filter(a => sent[u.id + '|' + a.key] !== day);
    if (!fresh.length) continue;
    const when = d => d < 0 ? 'akce byla včera' : d === 0 ? 'akce je DNES' : d === 1 ? 'akce je zítra' : 'za ' + d + ' dny';
    const deliver = fresh.filter(a => a.level === 'deliver');
    const list = fresh.filter(a => a.level === 'list');
    const lines = [];
    if (deliver.length) lines.push(['🚚 Doruč vstupenky (' + deliver.length + ')',
      deliver.map(a => '• ' + a.t.eventName + ' · ' + (a.t.quantity || 1) + ' ks · ' + when(a.d) + (a.t.platform ? ' · prodáno přes ' + a.t.platform : '') +
        '\n   ' + [a.t.section, a.t.row && 'řada ' + a.t.row, a.t.seat && 'místa ' + a.t.seat].filter(Boolean).join(', ') +
        (a.t.buyerName || a.t.buyerEmail ? '\n   kupující: ' + [a.t.buyerName, a.t.buyerEmail].filter(Boolean).join(', ') : '') +
        '\n   jak: ' + deliveryMethod(a.t) + (a.t.delivery && a.t.delivery.draftAt ? ' · koncept e-mailu hotový' : '')).join('\n')]);
    if (list.length) lines.push(['🏷️ Nezalistované vstupenky (' + list.length + ')',
      list.map(a => '• ' + a.t.eventName + ' · ' + (a.t.quantity || 1) + ' ks · ' + when(a.d)).join('\n')]);
    if (wantsPush) {
      for (const [title, text] of lines) await notify.pushToUser(u, title, text);
    } else {
      const subject = 'TicketVault – ' + lines.map(l => l[0].replace(/^\S+\s/, '')).join(', ');
      const r = await notify.email(u.email, subject, lines.map(l => l[0] + '\n' + l[1]).join('\n\n'));
      if (!r.sent) { console.error('[alerts] e-mail failed:', r.error); continue; }
    }
    for (const a of fresh) sent[u.id + '|' + a.key] = day;
    console.log('[alerts] ' + u.username + ': deliver ' + deliver.length + ', list ' + list.length);
  }
  saveSent(sent);
}

function startAlertScheduler() {
  setInterval(() => {
    const h = new Date().getHours();
    if (h < 8 || h > 22) return;
    runDeadlineAlerts().catch(e => console.error('[alerts]', e.message));
  }, 60 * 60 * 1000).unref();
  // first check shortly after start (inside the allowed hours)
  setTimeout(() => { const h = new Date().getHours(); if (h >= 8 && h <= 22) runDeadlineAlerts().catch(e => console.error('[alerts]', e.message)); }, 2 * 60 * 1000).unref();
}

module.exports = { buildDigest, sendDigestForUser, startScheduler, startAlertScheduler, dueAlerts, runDeadlineAlerts };
