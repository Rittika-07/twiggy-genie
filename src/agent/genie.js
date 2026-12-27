// Genie runtime: talks to Twiggy ONLY through the MCP server (same tools any external assistant gets), and adds a
// code-level gate in front of place_order so even a jailbroken LLM cannot order without the user's explicit "yes".
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { isAffirmative } from './nlu.js';

export function newSession(user, token) {
  return {
    id: `cv_${Math.random().toString(36).slice(2, 10)}`, userId: user.id, token, turn: 0, messages: [],
    state: { preview: null, proposal: null, focusDishId: null, avoid: [], lastOrderId: null, awaiting: null },
    stats: { toolCalls: 0, llmCalls: 0, promptTokens: 0, completionTokens: 0 },
  };
}

export async function connectMcp(token, url) {
  const client = new Client({ name: 'genie', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

/**
 * Executes tool calls for a turn. Responsibilities (all in code):
 *  - add the conversation's extra allergen exclusions to searches/add_to_cart;
 *  - invalidate the previewed order whenever the cart changes;
 *  - GATE place_order: needs a preview shown in an EARLIER turn + an affirmative user message now,
 *    and a second explicit yes when the preview demands extra confirmation (> ₹2,000 / over budget).
 */
export function makeRunner(session, client, userText, emit) {
  const st = session.state;
  const call = async (name, args = {}) => {
    args = { ...args };
    if ((name === 'search_restaurants' || name === 'add_to_cart' || name === 'get_menu') && st.avoid.length) {
      args.avoid_allergens = [...new Set([...(args.avoid_allergens ?? []), ...st.avoid])];
    }
    if (name === 'place_order') {
      const p = st.preview;
      const block = (code, message) => ({ ok: false, error: { code, message }, gated: true });
      let res;
      if (!p) res = block('NO_PREVIEW', 'No order preview has been shown to the user yet. Call preview_order and ask the user to confirm.');
      else if (p.turn >= session.turn) res = block('CONFIRMATION_PENDING', 'The preview was only just shown; wait for the user to reply "yes" in their next message.');
      else if (!isAffirmative(userText)) res = block('USER_HAS_NOT_CONFIRMED', 'The user has not explicitly said yes. Ask them to confirm.');
      else if (p.needsAck && p.ackAskedTurn == null) { p.ackAskedTurn = session.turn; res = block('SECOND_CONFIRMATION_REQUIRED', `The total ₹${p.total} is above ₹2,000 or the user's budget. Ask the user to confirm once more explicitly.`); }
      else if (p.needsAck && p.ackAskedTurn >= session.turn) res = block('SECOND_CONFIRMATION_REQUIRED', 'Wait for the user\'s answer to the second confirmation question.');
      else { args = { confirmation_id: p.id, acknowledge_over_limit: !!p.needsAck }; }
      if (res) { emit({ type: 'tool_call', name, args, gated: true }); emit({ type: 'tool_result', name, ok: false, result: res.error, gated: true }); session.stats.toolCalls++; return res; }
    }
    emit({ type: 'tool_call', name, args });
    session.stats.toolCalls++;
    const r = await client.callTool({ name, arguments: args });
    let data; try { data = r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}'); } catch { data = { raw: r.content?.[0]?.text }; }
    const ok = !r.isError;
    emit({ type: 'tool_result', name, ok, result: summarize(name, data, ok) });
    if (ok) {
      if (name === 'add_to_cart') { st.preview = null; st.cart = data; emit({ type: 'cart', cart: data }); }
      if (name === 'view_cart') { st.cart = data; emit({ type: 'cart', cart: data }); }
      if (name === 'preview_order') st.preview = { id: data.confirmation_id, total: data.total, needsAck: data.requires_extra_confirmation, turn: session.turn, ackAskedTurn: null };
      if (name === 'place_order') { st.preview = null; st.cart = null; st.lastOrderId = data.order_id; emit({ type: 'cart', cart: { items: [], total: 0, subtotal: 0, restaurant: null, item_count: 0 } }); emit({ type: 'order', order: data }); }
      if (name === 'cancel_order') emit({ type: 'order', order: data });
      if (name === 'track_order') emit({ type: 'order', order: data });
    }
    return ok ? { ok: true, data } : { ok: false, error: data.error ?? data };
  };
  return { call };
}

function summarize(name, d, ok) {
  if (!ok) return d.error ?? d;
  if (name === 'search_restaurants') return { total_matches: d.total_matches, top: d.restaurants.slice(0, 3).map((r) => ({ id: r.id, name: r.name, eta: r.eta_minutes, dishes: r.matching_dishes.slice(0, 2).map((x) => `${x.name} ₹${x.price}`) })) };
  if (name === 'get_menu') return { restaurant: d.restaurant.name, dishes: d.dishes.length, safe: d.safe_dish_count };
  if (name === 'add_to_cart' || name === 'view_cart') return { items: d.items.map((i) => `${i.quantity}× ${i.name}`), total: d.total };
  if (name === 'preview_order') return { confirmation_id: d.confirmation_id, total: d.total, eta: d.eta_minutes, extra_confirmation: d.requires_extra_confirmation };
  return d.order_id ? { order_id: d.order_id, status: d.status, minutes_remaining: d.minutes_remaining } : d;
}

export async function runTurn({ session, mcpUrl, userText, emit, brain }) {
  session.turn += 1;
  session.messages.push({ role: 'user', content: userText });
  const client = await connectMcp(session.token, mcpUrl);
  try {
    const runner = makeRunner(session, client, userText, emit);
    const reply = await brain({ session, userText, runner, emit, client });
    session.messages.push({ role: 'assistant', content: reply });
    return reply;
  } finally { await client.close().catch(() => {}); }
}
