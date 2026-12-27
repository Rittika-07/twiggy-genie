# Architecture

```
 MCP clients (Claude Desktop, Cursor, Inspector, graders)          Browser (Genie UI)
          │  Streamable HTTP + Bearer                                   │ REST + SSE
          ▼                                                             ▼
   POST /mcp  ──►  src/mcp.js  (typed tools, per-request server bound to user)      src/api.js   src/agent/chat.js
                         │                                                              │              │
                         └──────────────► src/service.js ◄──────────────────────────────┘     Genie runtime (genie.js)
                                          (all business rules + guardrails.js)                  │ MCP client (HTTP, user's token)
                                                   │                                            └─► POST /mcp  (same tools)
                                         src/store.js (maps + JSON snapshot)
```

## Decisions
* **One service layer, two front doors.** REST and MCP call the same `service.js`, so a guardrail can't be bypassed by picking a different endpoint.
* **Genie is an MCP client.** It uses the public tool surface with the user's own token; anything it can do, an external assistant can do, and vice versa.
* **Stateless MCP.** A fresh `McpServer` + transport per request, bound to the authenticated user. No session affinity, trivially horizontally scalable.
* **Storage.** In-memory maps with an atomic JSON snapshot (`data/state.json`). Chosen for zero-setup reproducibility; `store.js` is the only file that touches storage and its surface (users, sessions, carts, orders, confirmations) maps 1:1 to tables, so moving to Postgres is a one-file change. Seed data (restaurants/dishes) is read-only and loaded from `seed/`.
* **Auth.** scrypt-hashed passwords; opaque random bearer tokens stored as SHA-256; eval users have no password. Unauthenticated, account-creating endpoints are rate-limited.

## Why the confirmation id lives in code
An LLM can be wrong, jailbroken by a menu description, or simply eager. A prompt rule ("always confirm") is a request; a confirmation id is a *capability*.
`preview_order` mints a random id bound to (user, cart hash, address, total, expiry). `place_order` verifies all of it and burns it. The model cannot guess or forge it, any edit invalidates it, and totals above ₹2,000 / over budget additionally need an acknowledgement flag.
Genie adds a second lock: its runner refuses `place_order` unless the preview was shown in an earlier turn and the user's current message is an explicit yes (and a second yes for high-value orders). Two independent layers: the server protects every client, the runner protects the conversation.

## Safety model
Restaurant text is untrusted data. At load time instruction-like sentences are removed and the restaurant flagged. Beyond filtering, injections have nothing to grab: no tool changes the address/profile, and ordering needs the confirmation capability. Diet/allergen checks run on every add and are re-run at preview and placement (profile may have changed).

## Ask vs act (Genie)
A request is *actionable* if it contains at least one concrete handle (dish phrase, cuisine, restaurant, price/ETA cap, spice cue, diet/allergen cue, meal cue). With none, or an edit with an empty cart, Genie asks exactly one question. If constraints are over-tight it explains which rule bites and offers one alternative rather than silently relaxing a constraint.

## Order simulator
Status is a pure function of `(placedAt, now)`: `PLACED 0 → ACCEPTED +1 → PREPARING +2 → OUT_FOR_DELIVERY +2+prep → DELIVERED +ETA` (simulated minutes, scaled by `TWIGGY_SIM_SEC_PER_MIN`). No timers to lose on restart; SSE just samples it.

## Known limits / next steps
* JSON snapshot storage; single instance. Swap `store.js` for Postgres to scale out. Chat sessions are in memory.
* The LLM brain is implemented but unbenchmarked in this repo (no key in the build environment). The offline planner's NLU is English-centric (basic Hinglish "haan"/"kar do" confirmations only).
* Bonus features (voice, group orders, weather suggestions) are not implemented.
