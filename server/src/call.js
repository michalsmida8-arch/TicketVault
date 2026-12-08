'use strict';
// Phone-call alarm through Bland.ai (Michal, 8. 12. 2026): the server calls Michal when something urgent
// waits for him. The call only TELLS him what is waiting — nothing can be approved by phone; he confirms in
// the chat with Claude. Key and number live in .env (BLAND_API_KEY, BLAND_PHONE). Never throws.
require('./config');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const LOG = path.join(cfg.DATA_DIR, 'state', 'calls.json');   // { key: ISO time } — each item calls once
const MAX_PER_DAY = 6;

function readLog() { try { return JSON.parse(fs.readFileSync(LOG, 'utf8')); } catch { return {}; } }
function writeLog(l) { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.writeFileSync(LOG, JSON.stringify(l, null, 1)); } catch { /* best effort */ } }

// message: what to say (Czech, short). key: dedupe id, e.g. "deliver:<ticketId>".
async function callMichal(message, key) {
  const apiKey = process.env.BLAND_API_KEY, phone = process.env.BLAND_PHONE;
  if (!apiKey || !phone) return { called: false, error: 'BLAND_API_KEY / BLAND_PHONE missing' };
  const log = readLog();
  if (key && log[key]) return { called: false, error: 'already called', at: log[key] };
  const today = new Date().toISOString().slice(0, 10);
  if (Object.values(log).filter(t => String(t).startsWith(today)).length >= MAX_PER_DAY) return { called: false, error: 'daily limit' };
  const task = [
    'You are the TicketVault assistant calling Michal, a ticket reseller, with an urgent reminder. Speak Czech.',
    'Introduce yourself as the TicketVault assistant (an automated AI call), then tell him this message clearly, in one or two short sentences:',
    `"${String(message).slice(0, 600)}"`,
    'Then tell him to open the chat with Claude and confirm or handle it there.',
    'You cannot approve, send, buy or change anything. If he says yes or asks you to do something, say that it must be confirmed in the chat with Claude.',
    'Do not ask for or repeat passwords, card numbers or codes. Keep the whole call under one minute, then say goodbye and hang up.'
  ].join('\n');
  try {
    const res = await fetch('https://api.bland.ai/v1/calls', {
      method: 'POST', headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      // The whole alert goes into the first sentence: Bland waits for a reply after it, so a short greeting alone said nothing useful.
      body: JSON.stringify({ phone_number: phone, task, language: 'cs',
        first_sentence: `Dobrý den Michale, tady asistent TicketVaultu. ${String(message).slice(0, 400)} Potvrď to prosím v chatu s Claudem.`,
        max_duration: 2, wait_for_greeting: false, record: false,
        voicemail: { action: 'leave_message', message: `TicketVault: ${String(message).slice(0, 300)} Potvrď to v chatu s Claudem.` } }),
      signal: AbortSignal.timeout(20000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.status === 'error') return { called: false, error: data.message || `HTTP ${res.status}` };
    if (key) { log[key] = new Date().toISOString(); writeLog(log); }
    return { called: true, callId: data.call_id };
  } catch (e) { return { called: false, error: e.message }; }
}

module.exports = { callMichal };
