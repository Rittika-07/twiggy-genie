const $ = (s) => document.querySelector(s);
let token = localStorage.getItem('twiggy_token'), cid = null, tab = 'login';
const api = (path, opts = {}) => fetch('/api' + path, { ...opts, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...opts.headers } });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');

document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => {
  tab = b.dataset.tab; document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b)); $('#signupOnly').hidden = tab !== 'signup';
});
$('#authForm').onsubmit = async (e) => {
  e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
  const body = tab === 'login' ? { email: f.email, password: f.password } : { ...f, allergens: f.allergens.split(',').map((x) => x.trim()).filter(Boolean), budget: Number(f.budget) };
  const r = await api('/auth/' + tab, { method: 'POST', body: JSON.stringify(body) }); const j = await r.json();
  if (!r.ok) { $('#authErr').textContent = j.error.message; return; }
  token = j.token; localStorage.setItem('twiggy_token', token); start();
};
$('#logout').onclick = () => { localStorage.removeItem('twiggy_token'); location.reload(); };

async function start() {
  const r = await api('/me'); if (!r.ok) { localStorage.removeItem('twiggy_token'); token = null; return; }
  const me = await r.json(); $('#auth').hidden = true; $('#app').hidden = false; $('#who').textContent = me.name;
  const p = me.profile;
  $('#profile').innerHTML = `${esc(p.diet)} · allergens: ${esc(p.allergens.join(', ') || 'none')}<br>${esc(p.address.line)}, ${esc(p.city)}<br>budget ₹${p.budget}`;
  const cfg = await (await api('/chat/config')).json();
  bot(`Hi ${esc(me.name)}! I'm Genie (${esc(cfg.brain)}). Tell me what you feel like eating — I know your diet and allergies, and I'll always show you a preview before ordering.`);
  $('#chips').innerHTML = ['Something spicy under ₹300 in 30 minutes', 'A light lunch', 'Chicken biryani for two', 'Order my usual'].map((t) => `<button>${t}</button>`).join('');
  $('#chips').onclick = (e) => { if (e.target.tagName === 'BUTTON') send(e.target.textContent); };
  refreshCart();
}
function bubble(cls, html) { const d = document.createElement('div'); d.className = 'msg ' + cls; d.innerHTML = html; $('#log').append(d); $('#log').scrollTop = 1e9; return d; }
const bot = (h) => bubble('bot', h);

$('#chatForm').onsubmit = (e) => { e.preventDefault(); const v = $('#msg').value.trim(); if (v) { $('#msg').value = ''; send(v); } };

async function send(text) {
  bubble('user', esc(text));
  const res = await api('/chat', { method: 'POST', body: JSON.stringify({ message: text, conversation_id: cid }) });
  if (!res.ok) { bot('⚠️ ' + esc((await res.json()).error?.message ?? 'error')); return; }
  let trace = null, msgEl = null, raw = '';
  const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) { const block = buf.slice(0, i); buf = buf.slice(i + 2); const d = block.split('\n').find((l) => l.startsWith('data:')); if (d) handle(JSON.parse(d.slice(5))); }
  }
  function handle(e) {
    if (e.type === 'meta') cid = e.conversation_id;
    else if (e.type === 'tool_call') { trace ??= (() => { const t = document.createElement('div'); t.className = 'trace'; $('#log').append(t); return t; })(); const el = document.createElement('div'); el.className = 'tool' + (e.gated ? ' gated' : ''); el.dataset.name = e.name; el.innerHTML = `🔧 <b>${e.name}</b>(${esc(JSON.stringify(e.args)).slice(0, 140)})`; trace.append(el); }
    else if (e.type === 'tool_result' && trace) { const el = [...trace.children].reverse().find((x) => x.dataset.name === e.name && !x.dataset.done); if (el) { el.dataset.done = 1; el.classList.toggle('fail', !e.ok); el.innerHTML += `<br>↳ ${e.ok ? '' : '✗ '}${esc(JSON.stringify(e.result)).slice(0, 220)}`; } }
    else if (e.type === 'text') { msgEl ??= (trace = null, bot('')); raw += e.delta; msgEl.innerHTML = md(raw); $('#log').scrollTop = 1e9; }
    else if (e.type === 'cart') renderCart(e.cart);
    else if (e.type === 'order') trackOrder(e.order);
    else if (e.type === 'error') bot('⚠️ ' + esc(e.message));
  }
}

async function refreshCart() { const r = await api('/cart'); if (r.ok) renderCart(await r.json()); }
function renderCart(c) {
  if (!c.items?.length) { $('#cart').innerHTML = 'Empty'; $('#cart').className = 'muted'; return; }
  $('#cart').className = '';
  $('#cart').innerHTML = `<b>${esc(c.restaurant?.name ?? '')}</b>` + c.items.map((i) => `<div class="row"><span>${i.quantity}× ${esc(i.name)}</span><span>₹${i.line_total}</span></div>`).join('') +
    `<div class="row total"><span>Total</span><span>₹${c.total}</span></div><div class="muted">ETA ~${c.eta_minutes} min${c.over_budget ? ' · over your budget' : ''}</div>`;
}

const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'], watching = new Set();
function drawOrder(o) {
  const idx = STEPS.indexOf(o.status);
  $('#orders').className = ''; $('#orders').innerHTML = `<b>${o.order_id}</b> · ${esc(o.restaurant.name)} <span class="badge">${o.status.replace(/_/g, ' ')}</span>
    <div class="steps">${STEPS.map((_, i) => `<i class="${i <= idx ? 'on' : ''}"></i>`).join('')}</div><div class="muted">${o.minutes_remaining ? `~${o.minutes_remaining} min left` : ''}</div>`;
}
async function trackOrder(o) {
  drawOrder(o);
  if (watching.has(o.order_id) || ['DELIVERED', 'CANCELLED'].includes(o.status)) return;
  watching.add(o.order_id); let last = o.status;
  const res = await api(`/orders/${o.order_id}/events`); const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) { const b = buf.slice(0, i); buf = buf.slice(i + 2); const d = b.split('\n').find((l) => l.startsWith('data:')); if (!d) continue;
      const v = JSON.parse(d.slice(5)); drawOrder(v); if (v.status !== last) { last = v.status; bot(`📦 Order ${v.order_id} is now <b>${v.status.replace(/_/g, ' ')}</b>.`); } }
  }
}
if (token) start();
