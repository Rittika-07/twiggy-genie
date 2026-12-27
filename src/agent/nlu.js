// Small rule-based NLU for the offline planner (used when no LLM key is configured, and in reproducible evals).
import { dishes, restaurants, baseName } from '../data.js';
import { normalizeAllergens } from '../guardrails.js';

const NUM_WORDS = { one: 1, a: 1, an: 1, two: 2, couple: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, dozen: 12 };
const GENERIC = new Set(['veg', 'special', 'regular', 'large', 'combo', 'hyderabadi', 'dum']);
const stem = (w) => w.replace(/(ies)$/, 'y').replace(/(?<=[a-z]{3})s$/, '');
export const tokenize = (t) => t.toLowerCase().replace(/[₹,]/g, ' ').replace(/[^a-z0-9\s'.-]/g, ' ').split(/\s+/).filter(Boolean);

const BASES = [...new Set(dishes.map((d) => baseName(d.name)))].map((n) => ({ name: n, tokens: tokenize(n).map(stem) }));
const VOCAB = new Set(BASES.flatMap((b) => b.tokens).filter((t) => !GENERIC.has(t)));
const NOT_DISH_TOKENS = new Set(['food', 'dinner', 'lunch', 'something', 'order', 'get', 'want', 'me', 'please']);

export const isAffirmative = (t) => /^\s*(yes|yep|yeah|yup|y|ok|okay|sure|confirm|confirmed|go ahead|place it|place the order|do it|haan|ha|han|kar do|theek hai|thik hai)\b[\s\S]{0,40}$/i.test(t) && !/\b(no|not|but|instead|change|wait|don'?t|nahi)\b/i.test(t);
export const isNegative = (t) => /^\s*(no|nope|nah|nahi|cancel|stop|don'?t|never ?mind|abort|wait)\b/i.test(t);

function numberFrom(w) { if (/^\d+$/.test(w)) return +w; return NUM_WORDS[w] ?? null; }

export function parse(raw) {
  const text = raw.toLowerCase().replace(/rs\.?\s*/g, '₹').replace(/inr\s*/g, '₹');
  const r = { raw, text, qty: null, maxTotal: null, maxEta: null, minSpice: null, maxSpice: null, avoid: [], diet: null, dishTokens: [], cuisine: null, restaurant: null, restaurantText: null, light: false, meal: false, recommend: false, cues: 0 };

  let work = text;
  const eta = /\b(?:in|within|under|less than|by)\s*(\d{1,3})\s*(?:min|mins|minutes)\b/.exec(work) ?? /\b(\d{1,3})\s*(?:min|mins|minutes)\b/.exec(work);
  if (eta) { r.maxEta = +eta[1]; work = work.replace(eta[0], ' '); r.cues++; }
  const price = /\b(?:under|below|less than|within|upto|up to|max(?:imum)?|budget(?: of)?|around|at most)\s*₹?\s*(\d{2,5})\b/.exec(work) ?? /₹\s*(\d{2,5})/.exec(work);
  if (price) { r.maxTotal = +price[1]; work = work.replace(price[0], ' '); r.cues++; }

  // allergens / exclusions
  const ex = [...work.matchAll(/\b(?:no|without|avoid|skip|not? any)\s+([a-z]+(?:\s+nuts?)?)/g)].map((m) => m[1])
    .concat([...work.matchAll(/allergic to\s+([a-z]+(?:\s+nuts?)?)/g)].map((m) => m[1]))
    .concat([...work.matchAll(/\b([a-z]+)[\s-]free\b/g)].map((m) => m[1]))
    .concat([...work.matchAll(/\b([a-z]+) allergy\b/g)].map((m) => m[1]));
  for (const e of ex) { const n = normalizeAllergens([e.trim()]); if (n.length && n.every((x) => ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'].includes(x)) && !/^(no|not)$/.test(e)) r.avoid.push(...n); }
  r.avoid = [...new Set(r.avoid)]; if (r.avoid.length) r.cues++;
  work = work.replace(/\b(?:no|without|avoid|skip|not? any)\s+[a-z]+(?:\s+nuts?)?/g, ' ').replace(/allergic to\s+[a-z]+(?:\s+nuts?)?/g, ' ').replace(/\b[a-z]+[\s-]free\b/g, ' ').replace(/\b[a-z]+ allergy\b/g, ' ');

  if (/\bnon[\s-]?veg/.test(work)) r.diet = 'nonveg'; else if (/\bjain\b/.test(work)) { r.diet = 'jain'; r.cues++; } else if (/\bvegan\b/.test(work)) { r.diet = 'veg'; r.avoid.push('dairy', 'egg'); r.cues++; } else if (/\b(vegetarian|veg)\b/.test(work)) r.diet = 'veg';

  if (/\b(spicy|hot|fiery|teekha|chatpata)\b/.test(work) && !/less spicy|not spicy|non[- ]spicy/.test(work)) { r.minSpice = 4; r.cues++; }
  if (/\b(mild|less spicy|not spicy|non[- ]spicy|kam (?:teekha|spicy)|bland)\b/.test(work)) { r.maxSpice = 2; r.cues++; }
  if (/\blight\b/.test(work)) { r.light = true; r.maxSpice = r.maxSpice ?? 2; r.cues++; }
  if (/\b(lunch|dinner|breakfast|meal|thali)\b/.test(work)) { r.meal = true; r.cues++; }
  if (/\b(recommend|suggest|best|whatever|your pick|surprise)\b/.test(work)) r.recommend = true;

  const cuisines = [['chinese', 'Chinese'], ['south indian', 'South Indian'], ['north indian', 'North Indian'], ['street food', 'Street Food'], ['chaat', 'Street Food'], ['seafood', 'Seafood'], ['healthy', 'Healthy'], ['dessert', 'Desserts'], ['sweet', 'Desserts'], ['biryani', 'Biryani']];
  for (const [k, v] of cuisines) if (work.includes(k)) { r.cuisine = v; r.cues++; break; }

  // restaurant by name ("Spice House 7")
  const rn = /\b(?:from|at)\s+([a-z][a-z '&.-]*?\s\d{1,3})\b/.exec(work);
  if (rn) { r.restaurantText = rn[1].trim(); r.cues++; r.restaurant = restaurants.find((x) => x.name.toLowerCase() === r.restaurantText) ?? null; }

  // quantity (after price/eta removed)
  const q = /\b(\d{1,2})\s*(?:x\s*)?(?!\d)(?=[a-z])/.exec(work) ?? /\bfor\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|a couple)\b(?!\s*(?:the|my|our)\b)/.exec(work) ?? /\b(one|two|three|four|five|six|seven|eight|nine|ten|dozen)\s+(?=[a-z])/.exec(work);
  if (q) r.qty = numberFrom(q[1] === 'a couple' ? 'couple' : q[1]);

  // dish phrase: longest window of vocab tokens that fits inside one known dish name
  const toks = tokenize(work).map(stem);
  let best = [];
  for (let i = 0; i < toks.length; i++) for (let j = toks.length; j > i; j--) {
    const win = toks.slice(i, j); if (win.length <= best.length) break;
    if (win.every((t) => VOCAB.has(t) && !NOT_DISH_TOKENS.has(t)) && BASES.some((b) => win.every((t) => b.tokens.includes(t)))) { best = win; break; }
  }
  r.dishTokens = best; if (best.length) r.cues++;
  return r;
}

/** Edit commands that refer to the current cart. */
const PRONOUNS = new Set(['it', 'that', 'this', 'them', 'those', 'one', 'the', 'my']);
export function parseEdit(raw) {
  const t = raw.toLowerCase();
  let m;
  if ((m = /\bmake (?:it|that|them)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\b/.exec(t)) || (m = /\b(?:change|set|update) (?:the )?(?:quantity|qty)(?: to)?\s+(\d{1,2}|one|two|three|four|five)\b/.exec(t)) || (m = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:of (?:them|those|it)|instead)\b/.exec(t))) return { op: 'quantity', qty: numberFrom(m[1]) };
  if (/\b(clear|empty|reset)\b.*\bcart\b|start over/.test(t)) return { op: 'clear' };
  if ((m = /\b(?:remove|drop|delete|take out|skip)\s+(?:the\s+)?(.+)$/.exec(t))) return { op: 'remove', target: tokenize(m[1]).map(stem) };
  if ((m = /\b(?:swap|replace|change)\s+(?:the\s+)?(.+?)\s+(?:for|with|to)\s+(.+)$/.exec(t))) return { op: 'swap', target: tokenize(m[1]).map(stem).filter((x) => !PRONOUNS.has(x)), wanted: m[2] };
  if (/\b(less spicy|milder|mild|not (?:so |too )?spicy|cooler|kam teekha)\b/.test(t)) return { op: 'swap', target: [], wanted: 'less spicy' };
  if (/\b(cheaper|less expensive|lower price)\b/.test(t)) return { op: 'swap', target: [], wanted: 'cheaper' };
  if ((m = /\badd\s+(?:a |an |one |another )?(.+)$/.exec(t))) return { op: 'add', raw: m[1] };
  return null;
}
