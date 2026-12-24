'use strict';
// Every 10 minutes: things that need Michal soon → one phone call each (call.js; dedupe + daily cap there).
//   1. SyncSeats sale awaiting delivery, in-hand deadline within 3 h
//   2. TicketVault ticket sold but not delivered, event within 24 h (Michal)
//   3. SyncSeats listing waiting for a choice (fan section / category), event within 24 h
// Plain HTTP + rules, no AI tokens.
const store = require('./store');
const { callMichal } = require('./call');

const H = 3600000;
const day = d => new Date(d).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
// "dnes v 18:30" / "zítra v 18:30" / "12. 12. v 18:30"
const hm = d => { const t = new Date(d).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Prague' });
  const k = Math.round((Date.parse(day(d)) - Date.parse(day(Date.now()))) / 86400000);
  return (k === 0 ? 'dnes' : k === 1 ? 'zítra' : new Date(d).toLocaleDateString('cs-CZ', { day: 'numeric', month: 'numeric', timeZone: 'Europe/Prague' })) + ' v ' + t; };

async function ssGet(key, path) {
  const r = await fetch('https://www.syncseats.com/api/v1' + path, { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('SyncSeats ' + r.status);
  return r.json();
}

async function checkUser(user, now = Date.now()) {
  const out = [];
  const key = user.syncseatsKey;
  if (key && /^ssapi_live_/.test(key)) {
    const sales = (await ssGet(key, '/sales?status=awaiting_delivery&limit=100').catch(() => ({ data: [] }))).data || [];
    for (const s of sales) {
      const due = Date.parse(s.deliver_by);
      // overdue counts too: marketplaces sometimes sell with a deadline already in the past (Palace HRU-S, 24. 12.); call.js calls once per sale
      if (!(due - now < 3 * H) || Date.parse((s.event && s.event.starts_at) || 0) < now) continue;   // not for events already over (Bradford)
      out.push(callMichal(`Prodej na ${(s.event && s.event.name) || 'akci'}, ${s.quantity} kusy přes ${(s.marketplace && s.marketplace.name) || 'SyncSeats'}, ${due < now ? "termín doručení už uplynul, doruč hned" : "je potřeba doručit do " + hm(due)}.`, 'ss-deliver:' + s.id));
    }
    const listings = (await ssGet(key, '/listings?limit=100').catch(() => ({ data: [] }))).data || [];
    for (const l of listings) {
      const start = Date.parse(l.event && l.event.starts_at);
      if (!l.needs_action || !(start - now < 24 * H && start > now)) continue;
      out.push(callMichal(`Inzerát na ${l.event.name} čeká v SyncSeats na výběr sektoru nebo kategorie, akce začíná ${hm(start)}.`, 'ss-choice:' + l.id));
    }
  }
  for (const t of store.loadBucket(user.dataKey).tickets) {
    if (String(t.status || '').toLowerCase() !== 'sold' || !t.eventDate) continue;
    const start = Date.parse(`${String(t.eventDate).slice(0, 10)}T${/^\d{2}:\d{2}$/.test(t.eventTime || '') ? t.eventTime : '18:00'}:00`);
    if (!(start - now < 24 * H && start > now)) continue;
    out.push(callMichal(`Prodané lístky na ${t.eventName}, ${t.quantity} kusy, ještě nejsou doručené a akce začíná ${hm(start)}.`, 'tv-deliver:' + t.id));
  }
  return Promise.all(out);
}

async function checkAll() {
  if (!process.env.BLAND_API_KEY) return;
  for (const u of store.loadUsers().filter(x => x.username === 'msmida')) {
    try {
      for (const r of await checkUser(u)) if (r.called) console.log('[urgent] call', r.callId);
    } catch (e) { console.warn('[urgent]', e.message); }
  }
}
function start() { setTimeout(checkAll, 60000); setInterval(checkAll, 10 * 60000); }

module.exports = { start, checkUser };
