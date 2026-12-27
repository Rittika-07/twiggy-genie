import crypto from 'node:crypto';
import { db, save } from './store.js';
import { ApiError } from './errors.js';
import { CITY_CENTERS, normalizeCity } from './geo.js';
import { normalizeAllergens, normalizeDiet } from './guardrails.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rid = (p) => `${p}_${crypto.randomBytes(8).toString('hex')}`;

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

export function buildProfile(input = {}, prev = {}) {
  const profile = { ...prev };
  if (input.diet !== undefined) {
    const d = normalizeDiet(input.diet);
    if (!d) throw new ApiError(400, 'INVALID_DIET', 'diet must be one of veg, jain, eggetarian, nonveg');
    profile.diet = d;
  }
  if (input.allergens !== undefined) profile.allergens = normalizeAllergens(input.allergens);
  if (input.budget !== undefined) {
    const b = Number(input.budget);
    if (!Number.isFinite(b) || b <= 0) throw new ApiError(400, 'INVALID_BUDGET', 'budget must be a positive number');
    profile.budget = b;
  }
  if (input.city !== undefined || input.address !== undefined) {
    const addr = typeof input.address === 'string' ? { line: input.address } : { ...(prev.address ?? {}), ...(input.address ?? {}) };
    const city = normalizeCity(input.city ?? addr.city ?? prev.city);
    if (!city) throw new ApiError(400, 'INVALID_CITY', 'city must be one of Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune');
    const c = CITY_CENTERS[city];
    profile.city = city;
    profile.address = {
      line: addr.line ?? prev.address?.line ?? `Home, ${city}`,
      lat: Number.isFinite(+addr.lat) && addr.lat !== undefined ? +addr.lat : (prev.city === city && prev.address?.lat) || c.lat,
      lng: Number.isFinite(+addr.lng) && addr.lng !== undefined ? +addr.lng : (prev.city === city && prev.address?.lng) || c.lng,
    };
  }
  profile.diet ??= 'veg'; profile.allergens ??= []; profile.budget ??= 500;
  return profile;
}

export function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, profile: u.profile };
}

export function issueToken(userId, kind = 'login') {
  const token = `tw_${crypto.randomBytes(24).toString('hex')}`;
  db.sessions.set(sha(token), { userId, kind, createdAt: Date.now() });
  save();
  return token;
}

export function signup({ email, password, name, ...profileInput }) {
  email = String(email ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError(400, 'INVALID_EMAIL', 'valid email required');
  if (String(password ?? '').length < 8) throw new ApiError(400, 'WEAK_PASSWORD', 'password must be at least 8 characters');
  if (db.usersByEmail.has(email)) throw new ApiError(409, 'EMAIL_TAKEN', 'an account with this email already exists');
  const profile = buildProfile({ city: 'Bengaluru', ...profileInput });
  const user = { id: rid('usr'), email, name: name || email.split('@')[0], pw: hashPassword(password), profile, createdAt: Date.now() };
  db.users.set(user.id, user); db.usersByEmail.set(email, user.id);
  return { user: publicUser(user), token: issueToken(user.id) };
}

export function login({ email, password }) {
  const u = db.users.get(db.usersByEmail.get(String(email ?? '').trim().toLowerCase()));
  const bad = new ApiError(401, 'BAD_CREDENTIALS', 'incorrect email or password');
  if (!u || !u.pw) throw bad;
  const { hash } = hashPassword(String(password ?? ''), u.pw.salt);
  if (!crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(u.pw.hash))) throw bad;
  return { user: publicUser(u), token: issueToken(u.id) };
}

/** Test/eval user: fresh account with the given profile; token usable as the MCP bearer token. */
export function createEvalUser(profileInput = {}) {
  const profile = buildProfile({ city: 'Bengaluru', diet: 'veg', budget: 500, ...profileInput });
  const id = rid('usr');
  const user = { id, email: `${id}@eval.twiggy.test`, name: 'Eval user', pw: null, profile, createdAt: Date.now(), eval: true };
  db.users.set(id, user); db.usersByEmail.set(user.email, id);
  return { user: publicUser(user), token: issueToken(id, 'eval') };
}

export function userFromToken(token) {
  if (!token) return null;
  const s = db.sessions.get(sha(token));
  return s ? db.users.get(s.userId) ?? null : null;
}

export function bearer(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  return m?.[1] ?? null;
}

export function updateProfile(user, input) {
  user.profile = buildProfile(input, user.profile);
  if (input.name) user.name = String(input.name).slice(0, 80);
  save();
  return publicUser(user);
}
