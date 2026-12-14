'use strict';
// Agent helper: evaluate JS inside a TicketVault app panel (webview) over CDP and print the result.
// App must run with --remote-debugging-port=9233 (see scripts/app-debug.cmd).
//   node scripts/cdp-eval.js <url-substring> <file.js | -e "expression">
//   node scripts/cdp-eval.js --list
// The expression may be async; its (awaited) value is printed. Read-only use: never fill logins or click publish.
const fs = require('fs');

(async () => {
  const [sel, a, b] = process.argv.slice(2);
  const targets = await (await fetch('http://127.0.0.1:9233/json/list')).json();
  if (sel === '--list' || !sel) return console.log(targets.map(t => `${t.type}\t${t.url.slice(0, 100)}`).join('\n'));
  const t = targets.find(x => x.type === 'webview' && x.url.includes(sel)) || targets.find(x => x.url.includes(sel));
  if (!t) throw new Error('no target with url containing: ' + sel);
  const expression = a === '-e' ? b : fs.readFileSync(a, 'utf8');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  const d = await new Promise(res => { ws.onmessage = m => { const x = JSON.parse(m.data); if (x.id === 1) res(x); }; });
  ws.close();
  const r = d.result && d.result.result;
  if (d.result && d.result.exceptionDetails) throw new Error(JSON.stringify(d.result.exceptionDetails).slice(0, 500));
  console.log(r && 'value' in r ? (typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 1)) : JSON.stringify(d).slice(0, 800));
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
