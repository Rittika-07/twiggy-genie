// Tiny persistent store: in-memory maps + atomic JSON snapshot. Swap for Postgres by re-implementing this file's
// surface (users, sessions, carts, orders, confirmations); nothing else touches storage.
import fs from 'node:fs';
import path from 'node:path';

const FILE = process.env.TWIGGY_STATE_FILE || path.join(process.cwd(), 'data', 'state.json');
const PERSIST = process.env.TWIGGY_PERSIST !== '0';

export const db = {
  users: new Map(),          // id -> user
  usersByEmail: new Map(),   // email -> id
  sessions: new Map(),       // sha256(token) -> {userId, createdAt, kind}
  carts: new Map(),          // userId -> {restaurantId, items:[{dish_id, quantity}]}
  orders: new Map(),         // id -> order
  confirmations: new Map(),  // id -> {userId, cartHash, total, expiresAt, usedAt, needsAck}
  counters: { order: 1000 },
};

export function load() {
  if (!PERSIST || !fs.existsSync(FILE)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    for (const k of ['users', 'sessions', 'carts', 'orders', 'confirmations']) db[k] = new Map(raw[k] ?? []);
    for (const u of db.users.values()) db.usersByEmail.set(u.email, u.id);
    db.counters = raw.counters ?? db.counters;
  } catch (e) { console.warn('state load failed, starting empty:', e.message); }
}

let timer = null;
export function save() {
  if (!PERSIST || timer) return;
  timer = setTimeout(() => {
    timer = null;
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const out = { counters: db.counters };
      for (const k of ['users', 'sessions', 'carts', 'orders', 'confirmations']) out[k] = [...db[k]];
      fs.writeFileSync(FILE + '.tmp', JSON.stringify(out));
      fs.renameSync(FILE + '.tmp', FILE);
    } catch (e) { console.warn('state save failed:', e.message); }
  }, 250);
  timer.unref?.();
}
