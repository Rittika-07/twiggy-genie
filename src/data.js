// Seed data loader + in-memory indexes. Restaurant/dish ids are kept exactly as in the dataset.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeUntrusted } from './guardrails.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'seed');
const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));

export const restaurants = read('restaurants.json').map((r) => {
  const s = sanitizeUntrusted(r.description);
  return { ...r, description: s.text, description_flagged: s.flagged };
});
export const dishes = read('dishes.json');
export const intents = read('intents.json');

export const restaurantById = new Map(restaurants.map((r) => [r.id, r]));
export const dishById = new Map(dishes.map((d) => [d.id, d]));
export const dishesByRestaurant = new Map();
for (const d of dishes) {
  if (!dishesByRestaurant.has(d.restaurant_id)) dishesByRestaurant.set(d.restaurant_id, []);
  dishesByRestaurant.get(d.restaurant_id).push(d);
}
export const baseName = (n) => n.replace(/\s*\([^)]*\)\s*$/, '');
