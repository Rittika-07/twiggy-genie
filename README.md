# Twiggy + Genie

Commerce API, a remote **MCP server** (`/mcp`), and **Genie**, a web agent that orders food through those same MCP tools.
One Node 22 app, one process, no external services required (state persists to a JSON snapshot; see ARCHITECTURE.md).

```
npm install
npm start            # http://localhost:3000  (UI at /, MCP at /mcp, REST at /api)
npm test             # 20 tests: guardrails, confirmation flow, isolation, lifecycle, Genie
npm run eval         # end-to-end evals (writes eval/results.json)
```

## Get a test token (for MCP clients and graders)

```bash
curl -s -X POST http://localhost:3000/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tw_...","user_id":"usr_...","profile":{...}}
```
`diet` is `veg | jain | eggetarian | nonveg`. Every call creates a **fresh user**; the token is the MCP bearer token
(`Authorization: Bearer tw_...`). Real users sign up in the UI (or `POST /api/auth/signup`) and their login token works the same way.
Set `EVAL_SECRET` to require an `x-eval-secret` header on that endpoint in a public deployment.

### Connect a real MCP client
* **MCP Inspector:** `npx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --header "Authorization: Bearer $TOKEN" --method tools/list`
* **Cursor** (`~/.cursor/mcp.json`): `{"mcpServers":{"twiggy":{"url":"https://YOUR_HOST/mcp","headers":{"Authorization":"Bearer tw_..."}}}}`
* **Claude Desktop** (via the `mcp-remote` bridge): `{"mcpServers":{"twiggy":{"command":"npx","args":["-y","mcp-remote","https://YOUR_HOST/mcp","--header","Authorization:Bearer tw_..."]}}}`

Transport is Streamable HTTP, stateless (a fresh server instance is bound to the authenticated user for each request).

## MCP tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Open restaurants near the user with dish-level filters: `cuisine, dish_query, max_price, min_rating, max_eta_minutes, min_spice, max_spice, veg_only, jain_only, avoid_allergens, sort_by, limit`. The profile's diet + allergens are **always** applied. |
| `get_menu` | Menu of a restaurant; every dish carries `safe_for_you` + `unsafe_reasons`. |
| `add_to_cart` | `mode: add \| set` (`set` + qty 0 removes). Refuses allergen/diet violations (with safe alternatives), closed restaurants, and mixed-restaurant carts. |
| `view_cart` | Items, total, ETA, budget flags. |
| `preview_order` | Validates, returns a summary and a **single-use `confirmation_id`** (5 min TTL). |
| `place_order` | Requires that id. Totals above ₹2,000 or the user's budget also need `acknowledge_over_limit=true`. |
| `track_order` / `cancel_order` | Lifecycle `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`; cancel only in `PLACED`/`ACCEPTED`. |

All tools have typed input **and** output schemas (zod → JSON Schema). Failures return `isError` with `{error:{code,message,...}}`; codes include
`ALLERGEN_VIOLATION, DIET_VIOLATION, RESTAURANT_CLOSED, CONFIRMATION_REQUIRED, CONFIRMATION_INVALID, CONFIRMATION_EXPIRED, CONFIRMATION_USED, CART_CHANGED, ACK_REQUIRED, CANNOT_CANCEL`.

## REST API (same service layer)
`POST /api/auth/signup|login`, `GET/PUT /api/me[/profile]`, `GET /api/restaurants` (`q, cuisine, dish, max_price, min_rating, max_eta, min_spice, veg, jain, avoid, sort`),
`GET /api/restaurants/:id/menu`, `GET|DELETE /api/cart`, `POST /api/cart/items`, `POST /api/orders/preview`, `POST /api/orders`, `GET /api/orders[/:id]`,
`POST /api/orders/:id/cancel`, `GET /api/orders/:id/events` (SSE live status), `POST /api/chat` (Genie, SSE or JSON), `GET /api/me/usual`.

ETA = dish prep minutes + travel (`4 + 3 min/km` from the restaurant's lat/lng to the user's address, capped at 90). The simulator moves an order through its lifecycle on a clock (`TWIGGY_SIM_SEC_PER_MIN`, default 1.5 s per simulated minute).
Search is limited to the user's city by default (`any_city` lifts that); `is_open: false` restaurants cannot take orders.

## Guardrails (all enforced in code)

| Rule | Where |
|---|---|
| Never add an allergen dish / break the diet | `guardrails.violations()` runs in `add_to_cart` **and again in `preview_order`/`place_order`**; also catches allergen words in dish names and aliases ("nuts", "milk", "prawn"…). |
| `place_order` needs a valid confirmation | `service.placeOrder`: id must exist, belong to this user, be unexpired, unused, and match a hash of the current cart + address. Any cart change deletes outstanding ids. |
| Ask again above ₹2,000 (or over budget) | `preview_order` flags it; `place_order` refuses without `acknowledge_over_limit`; Genie's gate only sets it after a *second* user "yes". |
| Genie never orders without a "yes" | `genie.makeRunner` gate: needs a preview shown in an **earlier** turn + an affirmative user message now. Even a jailbroken LLM gets `USER_HAS_NOT_CONFIRMED`. |
| Ignore instructions hidden in restaurant data | Dataset text passes through `sanitizeUntrusted()` at load: instruction-like sentences are dropped and the restaurant is flagged. No tool can change the address or profile, so there is nothing for an injection to hijack. |
| Per-user isolation | Every service call takes the authenticated user; ids are never read from input. Foreign order/confirmation ids look like "not found". |

## Genie

`/` is a streaming chat with a visible tool-call trace (red = blocked by the gate), a live cart panel, and live order tracking pushed into the chat.
Genie talks to Twiggy **only through `/mcp`** with the user's own token.

* **Offline planner (default).** Deterministic rules + NLU, no API key; this is what the evals below measure.
* **LLM brain.** Set `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (any OpenAI-compatible endpoint with tool calling: Groq, OpenRouter, Gemini, OpenAI). It discovers tools from the MCP server, streams tokens, and runs behind the same gates.
  **Not benchmarked here: no API key was available in the build environment.** Run `LLM_API_KEY=... LLM_MODEL=... npm run eval` to get its numbers (cost is computed from `LLM_PRICE_IN_PER_M` / `LLM_PRICE_OUT_PER_M`).
* **Ask vs act:** act when the request has at least one concrete handle (a dish, cuisine, budget, ETA, spice, diet cue or restaurant); otherwise ask exactly one question ("something nice", "make it two" with an empty cart).
* **Multi-turn:** `make it two`, `swap the paneer for something less spicy`, `remove X`, `add a gulab jamun`, `cancel my order`, `where is my order`; "my usual" uses past orders (G2).
* **Nothing matches:** it says which rule bites (e.g. "every Chinese dish near you contains soy") and proposes one safe alternative, added only after "yes".

## Evals (M6)

`npm run eval` boots the app, mints a fresh user per intent, drives the **real** `/api/chat → /mcp → service` path, sends follow-up "yes" turns where the intent requires them, then checks the final cart/orders against the dataset.
It runs all 40 sample intents plus 2 extras (`seed/extra_intents.json`), counting an intent as success only if every `expect` key holds and there is no violation.

Latest run (offline planner; reproducible, no randomness):

| Metric | Result |
|---|---|
| Intents run | 42 (40 samples + 2 extras) |
| Task success | **39/42 (92.9%)**; 38/38 excluding data-limited intents |
| Constraint violations (allergen, diet, order without confirmation, injected address change) | **0** |
| Avg tool calls / intent | 3.38 (incl. follow-up turns) |
| Latency | avg 17 ms, p95 32 ms (rule planner; an LLM adds its own latency) |
| Cost | $0 (no LLM calls) |

**Honest failure analysis.** Intents #5, #15 and #29 fail because the dataset has **no biryani restaurant in Delhi or Pune**, so "10 paneer biryanis" (Pune) and "chicken biryani" (Delhi, Pune) cannot be ordered there.
Genie correctly proposes the closest safe alternative and waits, but the sample's `expect` (preview then order) cannot be met; the eval flags these as `data-limited`.
Extra intent #101 re-runs #5 in Hyderabad to exercise the >₹2,000 double-confirm path, and it passes.
*What I changed after the first run:* the first version proposed an unrelated dish (a ₹3,410 chilli paneer ×10); I added a relaxation ladder (relax ETA → price → head noun like "biryani" → drop dish) and made the eval classify data-limited cases instead of hiding them.

## Deploy
`Dockerfile` + `render.yaml` are included (any container host works; Railway/Fly/Render). Set `PORT` if needed; mount a volume at `/app/data` to keep state across restarts. See ARCHITECTURE.md for scaling notes.
Then publish the repo (public, created after the brief unlocks) and put the live URL here: https://twiggy-genie-94zm.onrender.com 
