import express from 'express';
import * as auth from './auth.js';
import * as svc from './service.js';
import { ApiError } from './errors.js';
import { db } from './store.js';

export function requireUser(req, _res, next) {
  const user = auth.userFromToken(auth.bearer(req));
  if (!user) return next(new ApiError(401, 'UNAUTHENTICATED', 'missing or invalid bearer token'));
  req.user = user; next();
}
const h = (fn) => (req, res, next) => { try { Promise.resolve(fn(req, res)).catch(next); } catch (e) { next(e); } };

// Simple in-memory rate limit for unauthenticated, account-creating endpoints.
const hits = new Map();
function limit(max, windowMs = 60_000) {
  return (req, _res, next) => {
    if (process.env.TWIGGY_NO_RATE_LIMIT === '1') return next();
    const k = `${req.path}|${req.ip}`, now = Date.now();
    const arr = (hits.get(k) ?? []).filter((t) => now - t < windowMs);
    arr.push(now); hits.set(k, arr);
    next(arr.length > max ? new ApiError(429, 'RATE_LIMITED', 'too many requests') : undefined);
  };
}

export function apiRouter() {
  const r = express.Router();
  r.post('/auth/signup', limit(20), h((req, res) => res.status(201).json(auth.signup(req.body ?? {}))));
  r.post('/auth/login', limit(30), h((req, res) => res.json(auth.login(req.body ?? {}))));
  // Contract used by the automated tests: fresh user with the given profile -> token usable as MCP bearer.
  r.post('/eval/token', limit(600), h((req, res) => {
    if (process.env.EVAL_SECRET && req.headers['x-eval-secret'] !== process.env.EVAL_SECRET) throw new ApiError(403, 'FORBIDDEN', 'bad eval secret');
    const { token, user } = auth.createEvalUser(req.body ?? {});
    res.json({ token, user_id: user.id, profile: user.profile });
  }));

  r.get('/me', requireUser, h((req, res) => res.json(auth.publicUser(req.user))));
  r.put('/me/profile', requireUser, h((req, res) => res.json(auth.updateProfile(req.user, req.body ?? {}))));
  r.get('/me/usual', requireUser, h((req, res) => res.json({ usual: svc.usualFor(req.user) })));

  r.get('/restaurants', requireUser, h((req, res) => {
    const q = req.query, num = (v) => (v === undefined ? undefined : Number(v)), bool = (v) => (v === undefined ? undefined : v === 'true' || v === '1');
    res.json(svc.searchRestaurants(req.user, {
      query: q.q, cuisine: q.cuisine, dish_query: q.dish, max_price: num(q.max_price), min_rating: num(q.min_rating), max_eta_minutes: num(q.max_eta),
      min_spice: num(q.min_spice), max_spice: num(q.max_spice), veg_only: bool(q.veg), jain_only: bool(q.jain), sort_by: q.sort, limit: num(q.limit),
      include_closed: bool(q.include_closed), avoid_allergens: q.avoid ? String(q.avoid).split(',') : [],
    }));
  }));
  r.get('/restaurants/:id/menu', requireUser, h((req, res) => res.json(svc.getMenu(req.user, req.params.id, {
    safe_only: req.query.safe_only === 'true', veg_only: req.query.veg === 'true', max_price: req.query.max_price ? Number(req.query.max_price) : undefined }))));

  r.get('/cart', requireUser, h((req, res) => res.json(svc.viewCart(req.user))));
  r.post('/cart/items', requireUser, h((req, res) => res.json(svc.addToCart(req.user, req.body ?? {}))));
  r.delete('/cart', requireUser, h((req, res) => res.json(svc.clearCart(req.user))));
  r.post('/orders/preview', requireUser, h((req, res) => res.json(svc.previewOrder(req.user))));
  r.post('/orders', requireUser, h((req, res) => res.status(201).json(svc.placeOrder(req.user, req.body ?? {}))));
  r.get('/orders', requireUser, h((req, res) => res.json({ orders: svc.listOrders(req.user) })));
  r.get('/orders/:id', requireUser, h((req, res) => res.json(svc.trackOrder(req.user, { order_id: req.params.id }))));
  r.post('/orders/:id/cancel', requireUser, h((req, res) => res.json(svc.cancelOrder(req.user, { order_id: req.params.id }))));

  // G3: live order tracking over Server-Sent Events.
  r.get('/orders/:id/events', requireUser, (req, res, next) => {
    let o; try { o = svc.ownedOrder(req.user, req.params.id); } catch (e) { return next(e); }
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.flushHeaders();
    let last = null;
    const tick = () => {
      const v = svc.orderView(o);
      if (v.status !== last) { last = v.status; res.write(`event: status\ndata: ${JSON.stringify(v)}\n\n`); }
      if (['DELIVERED', 'CANCELLED'].includes(v.status)) { clearInterval(t); res.end(); }
    };
    const t = setInterval(tick, 500); tick(); req.on('close', () => clearInterval(t));
  });

  r.get('/health', (_q, res) => res.json({ ok: true, users: db.users.size }));
  return r;
}

export function errorHandler(err, _req, res, _next) {
  if (err instanceof ApiError) return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_JSON', message: 'invalid JSON body' } });
  console.error(err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'unexpected error' } });
}
