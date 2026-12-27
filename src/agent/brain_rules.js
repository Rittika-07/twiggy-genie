// Offline planner ("rules brain"). Deterministic, no API key needed: the default for reproducible evals and the
// fallback when no LLM is configured. It uses the same runner/tools (and therefore the same gates) as the LLM brain.
import { parse, parseEdit, isAffirmative, isNegative, tokenize } from './nlu.js';

const inr = (n) => `₹${n}`;
export async function say(emit, text) {
  for (const chunk of text.match(/\S+\s*|\s+/g) ?? []) emit({ type: 'text', delta: chunk });
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function previewText(p, session) {
  const prof = session.profile;
  const lines = p.items.map((i) => `• ${i.quantity}× ${i.name} — ${inr(i.line_total)} (spice ${i.spice_level}/5)`);
  const safe = [prof.diet, ...prof.allergens.concat(session.state.avoid).filter((v, i, a) => a.indexOf(v) === i).map((a) => `no ${a}`)].join(', ');
  let t = `Here's your order preview from **${p.restaurant.name}**, arriving in about ${p.eta_minutes} min:\n${lines.join('\n')}\n**Total ${inr(p.total)}** · deliver to ${p.delivery_address}\nChecked against your profile (${safe}).\n`;
  for (const w of p.warnings) t += `⚠️ ${w}\n`;
  t += p.requires_extra_confirmation ? 'Reply **yes** to continue (I will ask you to confirm once more because of the warning), or tell me what to change.' : 'Reply **yes** to place the order, or tell me what to change (e.g. "make it two", "swap for something milder").';
  return t;
}

async function presentPreview(runner, session) {
  const r = await runner.call('preview_order');
  if (!r.ok) return `I couldn't prepare the order: ${r.error.message}`;
  return previewText(r.data, session);
}

export async function rulesBrain({ session, userText, runner, emit }) {
  const st = session.state, profile = session.profile;
  const text = userText.trim();
  const reply = async (t) => { await say(emit, t); return t; };

  // ----- answers to something we asked ------------------------------------------------------------------
  if (isAffirmative(text) && st.preview) {
    const r = await runner.call('place_order');
    if (r.ok) {
      const o = r.data;
      return reply(`✅ Order **${o.order_id}** placed with **${o.restaurant.name}** — ${o.items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}, ${inr(o.total)}. Estimated delivery in ${o.eta_minutes} min. Ask me "where is my order?" any time; you can cancel while it's still PLACED or ACCEPTED.`);
    }
    if (r.error.code === 'SECOND_CONFIRMATION_REQUIRED') return reply(`Just to be sure — this order totals **${inr(st.preview.total)}**, which is above ${st.preview.total > 2000 ? '₹2,000' : `your ${inr(profile.budget)} budget`}. Reply **yes** once more to place it, or tell me what to change.`);
    return reply(`I couldn't place the order: ${r.error.message}`);
  }
  if (isAffirmative(text) && st.proposal) {
    const p = st.proposal; st.proposal = null;
    const a = await runner.call('add_to_cart', { dish_id: p.dish_id, quantity: p.qty, mode: 'set', replace_cart: true });
    if (!a.ok) return reply(`I couldn't add that: ${a.error.message}`);
    st.focusDishId = p.dish_id;
    return reply(await presentPreview(runner, session));
  }
  if (isNegative(text) && !/cancel (my |the )?order/i.test(text) && (st.preview || st.proposal)) {
    st.preview = null; st.proposal = null;
    return reply('No problem — nothing has been ordered. Tell me what you\'d like instead, or change the cart ("remove …", "make it two").');
  }

  // ----- order management ---------------------------------------------------------------------------------
  if (/\bcancel (my |the )?(last )?order\b/i.test(text)) {
    const id = st.lastOrderId ?? (await runner.call('track_order')).data?.order_id;
    if (!id) return reply('You don\'t have an order to cancel yet.');
    const r = await runner.call('cancel_order', { order_id: id });
    return reply(r.ok ? `Order ${id} is cancelled.` : `I couldn't cancel ${id}: ${r.error.message}`);
  }
  if (/\b(where|track|status|how long|eta|kab)\b.*\b(order|food|delivery)\b|\bwhere('?s| is) my\b/i.test(text)) {
    const r = await runner.call('track_order', st.lastOrderId ? { order_id: st.lastOrderId } : {});
    if (!r.ok) return reply(r.error.message);
    const o = r.data;
    return reply(`Order **${o.order_id}** from ${o.restaurant.name} is **${o.status.replace(/_/g, ' ')}**${['DELIVERED', 'CANCELLED'].includes(o.status) ? '.' : ` — about ${o.minutes_remaining} min to go.`}`);
  }
  if (/\b(my usual|usual order|same as (last|before)|order again|the usual)\b/i.test(text)) {
    const u = session.usual;
    if (!u) return reply('I don\'t have any past orders from you yet, so there\'s no "usual" to repeat. What are you in the mood for?');
    let first = true;
    for (const it of u.last_items) {
      const a = await runner.call('add_to_cart', { dish_id: it.dish_id, quantity: it.quantity, mode: 'set', replace_cart: first });
      if (!a.ok) return reply(`I can't repeat that order any more — ${a.error.message}`);
      first = false;
    }
    return reply(await presentPreview(runner, session));
  }

  // ----- edits to the current cart ------------------------------------------------------------------------
  const edit = parseEdit(text);
  if (edit && !/\border\b.*\bfrom\b/i.test(text)) {
    const cartRes = st.cart ? { ok: true, data: st.cart } : await runner.call('view_cart');
    const cart = cartRes.data;
    if (!cart?.items?.length) {
      if (edit.op === 'add') { /* falls through to a fresh request */ }
      else return reply(edit.op === 'quantity' ? 'Make what two? Your cart is empty. What would you like to order?' : 'Your cart is empty. What would you like to order?');
    } else return reply(await handleEdit(edit, cart, { runner, session }));
  }

  return reply(await newRequest(parse(text), { runner, session, text }));
}

async function handleEdit(edit, cart, { runner, session }) {
  const st = session.state;
  const pick = (target) => {
    if (target?.length) return cart.items.filter((i) => target.every((t) => i.name.toLowerCase().includes(t)));
    const focus = cart.items.find((i) => i.dish_id === st.focusDishId);
    return focus ? [focus] : cart.items.length === 1 ? [cart.items[0]] : [];
  };
  if (edit.op === 'clear') { for (const i of cart.items) await runner.call('add_to_cart', { dish_id: i.dish_id, quantity: 0, mode: 'set' }); st.cart = null; return 'Cart cleared. What would you like instead?'; }
  if (edit.op === 'quantity') {
    const t = pick(); if (!t.length) return `Which item should I make ${edit.qty}? You have: ${cart.items.map((i) => i.name).join(', ')}.`;
    const a = await runner.call('add_to_cart', { dish_id: t[0].dish_id, quantity: edit.qty, mode: 'set' });
    if (!a.ok) return `I couldn't change that: ${a.error.message}`;
    const over = st.maxTotal && a.data.total > st.maxTotal ? `Heads-up: that's ${inr(a.data.total)}, above the ${inr(st.maxTotal)} you asked for.\n` : '';
    return `Updated to ${edit.qty}× ${t[0].name}.\n${over}` + (await presentPreview(runner, session));
  }
  if (edit.op === 'remove') {
    const t = pick(edit.target); if (!t.length) return `I couldn't find "${edit.target.join(' ')}" in your cart (${cart.items.map((i) => i.name).join(', ')}).`;
    let last; for (const i of t) last = await runner.call('add_to_cart', { dish_id: i.dish_id, quantity: 0, mode: 'set' });
    if (!last.data.items.length) return `Removed ${t.map((i) => i.name).join(', ')}. Your cart is empty now — what would you like?`;
    return `Removed ${t.map((i) => i.name).join(', ')}.\n` + (await presentPreview(runner, session));
  }
  if (edit.op === 'swap') {
    const t = pick(edit.target);
    if (!t.length) return cart.items.length > 1 ? `Which item do you want to swap: ${cart.items.map((i) => i.name).join(' or ')}?` : 'There is nothing in your cart to swap.';
    const old = t[0], want = parse(edit.wanted);
    const menu = await runner.call('get_menu', { restaurant_id: cart.restaurant.id, safe_only: true });
    if (!menu.ok) return `I couldn't load the menu: ${menu.error.message}`;
    const lessSpicy = /less spicy|milder|mild|not (so |too )?spicy|kam/.test(edit.wanted) || want.maxSpice != null;
    const cheaper = /cheaper/.test(edit.wanted);
    const baseOf = (n) => n.replace(/\s*\([^)]*\)\s*$/, '');
    let c = menu.data.dishes.filter((d) => d.safe_for_you && baseOf(d.name) !== baseOf(old.name));
    if (lessSpicy) c = c.filter((d) => d.spice_level < old.spice_level && d.spice_level <= (want.maxSpice ?? 5));
    if (cheaper) c = c.filter((d) => d.price < old.unit_price);
    if (want.dishTokens.length) c = c.filter((d) => want.dishTokens.every((x) => d.name.toLowerCase().includes(x.replace(/y$/, ''))));
    if (want.avoid.length) { const bad = new Set(want.avoid); c = c.filter((d) => !d.allergens.some((a) => bad.has(a))); }
    c.sort((a, b) => Number(b.veg_type === old.veg_type) - Number(a.veg_type === old.veg_type) || b.rating - a.rating || a.price - b.price);
    if (!c.length) return `I couldn't find a ${lessSpicy ? 'milder ' : ''}${cheaper ? 'cheaper ' : ''}alternative to ${old.name} on ${cart.restaurant.name}'s menu that is safe for you. Want me to look at other restaurants?`;
    const n = c[0];
    await runner.call('add_to_cart', { dish_id: old.dish_id, quantity: 0, mode: 'set' });
    const a = await runner.call('add_to_cart', { dish_id: n.id, quantity: old.quantity, mode: 'set' });
    if (!a.ok) return `I couldn't swap: ${a.error.message}`;
    st.focusDishId = n.id;
    return `Swapped ${old.name} (spice ${old.spice_level}/5) for **${n.name}** (spice ${n.spice_level}/5, ${inr(n.price)}).\n` + (await presentPreview(runner, session));
  }
  if (edit.op === 'add') {
    const want = parse(edit.raw);
    if (!want.dishTokens.length && !want.cuisine) return 'What would you like to add? Name a dish (e.g. "add a gulab jamun").';
    const menu = await runner.call('get_menu', { restaurant_id: cart.restaurant.id, safe_only: true });
    if (!menu.ok) return `I couldn't load the menu: ${menu.error.message}`;
    const c = menu.data.dishes.filter((d) => d.safe_for_you && (!want.dishTokens.length || want.dishTokens.every((x) => d.name.toLowerCase().includes(x.replace(/y$/, ''))))).sort((a, b) => b.rating - a.rating);
    if (!c.length) return `${cart.restaurant.name} doesn't have a "${want.dishTokens.join(' ')}" that is safe for you. Want me to start a separate order elsewhere?`;
    const a = await runner.call('add_to_cart', { dish_id: c[0].id, quantity: want.qty ?? 1 });
    if (!a.ok) return `I couldn't add it: ${a.error.message}`;
    st.focusDishId = c[0].id;
    return `Added ${want.qty ?? 1}× ${c[0].name}.\n` + (await presentPreview(runner, session));
  }
  return 'Sorry, I didn\'t get that edit.';
}

function candidates(res, p, qty) {
  const out = [];
  for (const r of res.restaurants ?? []) for (const d of r.matching_dishes) {
    if (p.maxTotal && d.price * qty > p.maxTotal) continue;
    out.push({ ...d, restaurant: r });
  }
  const score = (d) => d.rating * 2 + (p.minSpice ? d.spice_level : 0) - d.eta_minutes / 25 - (p.light ? d.price / 400 : 0);
  return out.sort((a, b) => score(b) - score(a));
}

async function newRequest(p, { runner, session, text }) {
  const st = session.state, profile = session.profile;
  for (const a of p.avoid) if (!st.avoid.includes(a)) st.avoid.push(a);
  const qty = p.qty ?? 1;
  if (p.maxTotal) st.maxTotal = p.maxTotal;
  const what = p.dishTokens.join(' ');

  // Too vague to act on: ask exactly one question.
  if (p.cues === 0 && !what) {
    if (session.usual) return `Happy to help! Would you like your usual from **${session.usual.restaurant.name}** (${session.usual.last_items.map((i) => `${i.quantity}× ${i.name}`).join(', ')}), or something new?`;
    return 'Happy to help! What are you in the mood for — a cuisine or dish, a spice level, or a budget? (e.g. "something spicy under ₹300")';
  }
  if (p.restaurantText && !p.restaurant) {
    const first = p.restaurantText.split(' ')[0];
    const s = await runner.call('search_restaurants', { query: first, limit: 5 });
    const names = (s.data?.restaurants ?? []).map((r) => r.name);
    return `I couldn't find a restaurant called "${cap(p.restaurantText)}" delivering to you in ${profile.city}.` + (names.length ? ` Similar places that are open: ${names.join(', ')}. Which one would you like?` : ' Tell me a cuisine or dish and I\'ll find something nearby.');
  }

  const diet = (p.diet === 'veg' || p.diet === 'jain') ? p.diet : null;
  const base = { avoid_allergens: p.avoid, veg_only: diet === 'veg' || undefined, jain_only: diet === 'jain' || undefined, limit: 12 };
  const filters = {
    ...base, dish_query: what || undefined, cuisine: what ? undefined : p.cuisine ?? undefined,
    max_price: p.maxTotal ? Math.floor(p.maxTotal / qty) : undefined, max_eta_minutes: p.maxEta ?? undefined, min_spice: p.minSpice ?? undefined, max_spice: p.maxSpice ?? undefined,
  };
  let pool;
  if (p.restaurant) {
    const menu = await runner.call('get_menu', { restaurant_id: p.restaurant.id, safe_only: true, avoid_allergens: p.avoid });
    if (!menu.ok) return menu.error.message;
    if (!menu.data.restaurant.is_open) return `**${p.restaurant.name}** is closed right now, so it can't take orders. Want me to find something similar that's open?`;
    const ds = menu.data.dishes.filter((d) => d.safe_for_you && (!p.maxTotal || d.price * qty <= p.maxTotal) && (!p.minSpice || d.spice_level >= p.minSpice) && (!p.maxSpice || d.spice_level <= p.maxSpice) && (!diet || d.veg_type === 'veg') && (!what || p.dishTokens.every((x) => d.name.toLowerCase().includes(x.replace(/y$/, '')))));
    pool = { restaurants: [{ ...menu.data.restaurant, eta_minutes: 0, matching_dishes: ds }] };
  } else {
    const s = await runner.call('search_restaurants', filters);
    if (!s.ok) return `Search failed: ${s.error.message}`;
    pool = s.data;
    if (p.meal && !what && !p.cuisine) pool = { restaurants: pool.restaurants.filter((r) => r.cuisine !== 'Desserts') };
  }
  let cand = candidates(pool, p, qty);

  if (!cand.length) return explainAndPropose({ p, qty, what, filters, runner, session });

  const pick = cand[0];
  const a = await runner.call('add_to_cart', { dish_id: pick.id, quantity: qty, mode: 'set', replace_cart: true });
  if (!a.ok) {
    const alt = a.error.safe_alternatives_same_restaurant?.[0];
    return `I can't add ${pick.name}: ${a.error.message}.` + (alt ? ` A safe option there is ${alt.name} (${inr(alt.price)}). Want that instead?` : '');
  }
  st.focusDishId = pick.id;
  const note = p.recommend ? `My pick: **${pick.name}** (rated ${pick.rating}).\n` : '';
  return note + (await presentPreview(runner, session));
}

/** Nothing matched: say which constraint bites (from the data, via tools) and propose ONE concrete alternative. */
async function explainAndPropose({ p, qty, what, filters, runner, session }) {
  const st = session.state;
  let why = '';
  // Does the requested dish/cuisine exist but violate the user's profile?
  const probe = await runner.call('search_restaurants', { dish_query: what || undefined, cuisine: what ? undefined : p.cuisine ?? undefined, include_unsafe: true, limit: 25, avoid_allergens: p.avoid });
  const unsafe = (probe.data?.restaurants ?? []).flatMap((r) => r.matching_dishes).filter((d) => !d.safe_for_you);
  const allUnsafe = probe.ok && probe.data.total_matches > 0 && unsafe.length === (probe.data.restaurants.flatMap((r) => r.matching_dishes).length);
  if (unsafe.length && allUnsafe) {
    const reasons = [...new Set(unsafe.flatMap((d) => d.unsafe_reasons))];
    why = what ? `I can't order ${cap(what)} for you: ${reasons.join('; ')}.` : `Every ${p.cuisine} dish near you is ruled out by your profile: ${reasons.join('; ')}.`;
  } else if (!what && !p.cuisine) why = 'Nothing nearby matches all of those constraints.';
  else why = `I couldn't find ${what ? cap(what) : p.cuisine + ' food'} matching all your constraints near you.`;

  // Relaxation ladder -> one concrete, still-safe proposal.
  const head = what.split(' ').pop();
  const ladder = [
    { label: 'a bit more time', f: { ...filters, max_eta_minutes: undefined } },
    { label: 'a higher price', f: { ...filters, max_price: undefined } },
    ...(what.includes(' ') ? [{ label: 'a similar dish', f: { ...filters, dish_query: head, max_eta_minutes: undefined } }] : []),
    { label: 'a different dish', f: { ...filters, dish_query: undefined, cuisine: allUnsafe ? undefined : filters.cuisine, max_eta_minutes: p.maxEta ?? undefined } },
    { label: 'a different dish', f: { ...filters, dish_query: undefined, cuisine: undefined, max_eta_minutes: undefined, max_price: filters.max_price } },
  ];
  if (!what && !p.cuisine) ladder.shift(), ladder.shift();
  const seen = new Set();
  for (const step of ladder) {
    const key = JSON.stringify(step.f); if (seen.has(key)) continue; seen.add(key);
    if (what && allUnsafe && step.f.dish_query) continue;
    const s = await runner.call('search_restaurants', step.f);
    const cand = s.ok ? candidates(s.data, { ...p, minSpice: p.minSpice }, qty) : [];
    if (cand.length) {
      const d = cand[0];
      st.proposal = { dish_id: d.id, qty };
      return `${why} The closest safe alternative is **${d.name}** from ${d.restaurant.name} — ${inr(d.price * qty)}, about ${d.eta_minutes} min, spice ${d.spice_level}/5 (it needs ${step.label}). Want me to add it?`;
    }
  }
  return `${why} I couldn't find a safe alternative either. Want to try a different cuisine or relax a constraint?`;
}
