/**
 * Verifies the clickCount sequence against the live browser, without needing the
 * plugin to reload: connects straight to the running CDP endpoint, reloads the
 * fixture page, sends a double click, and reads the page's own counter.
 *
 * Usage: node verify-double.mjs [cdpPort]
 */
const port = process.argv[2] ?? '61631';

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = list.find((t) => t.type === 'page' && t.url.includes('8899'));
if (!target) throw new Error(`no fixture tab on port ${port}: ${list.map((t) => t.url).join(', ')}`);

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});

let nextId = 1;
const pending = new Map();
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  const waiter = pending.get(msg.id);
  if (!waiter) return;
  pending.delete(msg.id);
  msg.error ? waiter.reject(new Error(JSON.stringify(msg.error))) : waiter.resolve(msg.result);
});

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evaluate = async (expression) => {
  const { result } = await send('Runtime.evaluate', { expression, returnByValue: true });
  return result.value;
};

await send('Page.enable');
await send('Page.reload', { ignoreCache: true });
await sleep(700);

const point = await evaluate(`(() => {
  const r = document.getElementById('bdbl').getBoundingClientRect();
  return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
})()`);

const press = (clickCount) => send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount, buttons: 1 });
const release = (clickCount) => send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount, buttons: 0 });

// The fixed sequence: count 1 then count 2.
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, buttons: 0 });
await press(1); await sleep(30); await release(1);
await sleep(40);
await press(2); await sleep(30); await release(2);
await sleep(200);
const fixed = await evaluate(`document.getElementById('count').textContent`);

// Reset the counter, then replay the old bug: two count=2 pairs.
await evaluate(`document.getElementById('bdbl').dispatchEvent(new Event('noop'))`);
await evaluate(`(() => { document.getElementById('count').textContent = 'click=0 dbl=0'; })()`);
const baselineDbl = await evaluate(`document.getElementById('count').textContent`);
await press(2); await sleep(30); await release(2);
await sleep(40);
await press(2); await sleep(30); await release(2);
await sleep(200);
const legacy = await evaluate(`document.getElementById('count').textContent`);

console.log('fixed  sequence ->', fixed);
console.log('legacy sequence ->', legacy, '(baseline', baselineDbl + ')');

// A real double click is one dblclick. The legacy two-pairs-of-count-2 gesture
// lands more than one, which is the bug this checks for.
const dbl = (text) => Number(/dbl=(\d+)/.exec(text)?.[1] ?? -1);
const ok = dbl(fixed) === 1 && dbl(legacy) > 1;

ws.close();
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
