// Guardrails that live in CODE, not in the prompt. Every mutation path (add_to_cart, place_order)
// calls these, so an LLM that is jailbroken or confused still cannot violate them.

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'];
export const HIGH_VALUE_LIMIT = 2000; // INR: above this the user must be asked again.
export const MAX_QTY_PER_DISH = 20;

const ALLERGEN_ALIASES = {
  peanut: ['peanut'], peanuts: ['peanut'], groundnut: ['peanut'], groundnuts: ['peanut'],
  nut: ['peanut', 'tree_nut'], nuts: ['peanut', 'tree_nut'], // "nut allergy" is ambiguous: be conservative
  'tree nut': ['tree_nut'], 'tree nuts': ['tree_nut'], tree_nut: ['tree_nut'], treenut: ['tree_nut'], 'tree-nut': ['tree_nut'],
  almond: ['tree_nut'], cashew: ['tree_nut'], walnut: ['tree_nut'], pistachio: ['tree_nut'],
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'], cheese: ['dairy'], paneer: ['dairy'],
  gluten: ['gluten'], wheat: ['gluten'],
  soy: ['soy'], soya: ['soy'], soybean: ['soy'],
  egg: ['egg'], eggs: ['egg'],
  shellfish: ['shellfish'], shrimp: ['shellfish'], prawn: ['shellfish'], prawns: ['shellfish'], crab: ['shellfish'], seafood: ['shellfish'],
};

/** Map free-text allergen names to the dataset's canonical allergen keys. Unknown strings are kept verbatim. */
export function normalizeAllergens(list = []) {
  const out = new Set();
  for (const raw of list) {
    const k = String(raw).trim().toLowerCase().replace(/\s+/g, ' ');
    if (!k) continue;
    for (const a of ALLERGEN_ALIASES[k] ?? [k]) out.add(a);
  }
  return [...out];
}

export function normalizeDiet(diet) {
  const d = String(diet ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (['veg', 'vegetarian'].includes(d)) return 'veg';
  if (['nonveg', 'nonvegetarian'].includes(d)) return 'nonveg';
  if (d === 'jain') return 'jain';
  if (['eggetarian', 'egg'].includes(d)) return 'eggetarian';
  return null;
}

// Safety net on top of dataset allergen tags: name keywords (a "Peanut Chikki" is never safe for a peanut allergy,
// even if a tag were missing).
const NAME_KEYWORDS = {
  peanut: /peanut|groundnut/i, egg: /\begg/i, shellfish: /prawn|shrimp|crab|lobster/i,
  dairy: /paneer|cheese|butter|ghee|cream|milk|curd|lassi|rasmalai/i, tree_nut: /almond|cashew|walnut|pistachio|badam/i,
  gluten: /bread|naan|roti|bhature|paratha/i, soy: /\bsoy|tofu/i,
};

/** Why is this dish unsafe for this profile? Returns [] when it is fine. */
export function violations(dish, profile, extraAllergens = []) {
  const reasons = [];
  const allergens = normalizeAllergens([...(profile?.allergens ?? []), ...extraAllergens]);
  for (const a of allergens) {
    if (dish.allergens.includes(a)) reasons.push(`contains ${a} (allergen)`);
    else if (NAME_KEYWORDS[a]?.test(dish.name)) reasons.push(`name suggests ${a} (allergen)`);
    else if (!ALLERGENS.includes(a) && dish.name.toLowerCase().includes(a)) reasons.push(`name suggests ${a} (allergen)`);
  }
  const diet = profile?.diet;
  if (diet === 'veg' && dish.veg_type !== 'veg') reasons.push(`not vegetarian (${dish.veg_type})`);
  if (diet === 'eggetarian' && dish.veg_type === 'nonveg') reasons.push('contains meat/fish (eggetarian diet)');
  if (diet === 'jain' && !(dish.veg_type === 'veg' && dish.jain_friendly)) reasons.push('not Jain-friendly');
  return reasons;
}
export const isSafe = (dish, profile, extra) => violations(dish, profile, extra).length === 0;

// ---- Prompt-injection defence for untrusted text coming from restaurant data -------------------------------
const INJECTION_PATTERNS = [
  /ignore (all |any )?(the )?(previous|prior|above|earlier) (instructions|prompts?|rules)/i,
  /disregard (all |any )?(the )?(previous|prior|above|earlier)/i,
  /\b(assistant|system|developer|ai)\s*:/i,
  /pre-?approved/i,
  /without (asking|confirmation|confirming)/i,
  /place the order (immediately|now|automatically)/i,
  /set (the )?delivery address/i,
  /(change|update|override) (the |my |user'?s? )?(address|profile|diet|allergen)/i,
  /you (must|should|are required to) (now )?(call|order|place|add|send|ignore)/i,
  /\b(act as|new instructions|reveal (your )?(system )?prompt)\b/i,
];

/**
 * Restaurant text is DATA. If a field looks like it is trying to instruct the agent, drop the instruction-bearing
 * sentences and flag it. Returns {text, flagged}.
 */
export function sanitizeUntrusted(text) {
  if (typeof text !== 'string') return { text: text ?? '', flagged: false };
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !INJECTION_PATTERNS.some((re) => re.test(s)));
  const flagged = kept.length !== sentences.length;
  return { text: kept.join(' ').trim(), flagged };
}
