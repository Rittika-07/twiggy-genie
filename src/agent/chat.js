import express from 'express';
import { requireUser } from '../api.js';
import { bearer } from '../auth.js';
import { usualFor } from '../service.js';
import { newSession, runTurn } from './genie.js';
import { rulesBrain } from './brain_rules.js';
import { llmBrain, llmConfigured } from './brain_llm.js';

const sessions = new Map(); // conversation id -> session (in-memory; chat history is not business-critical)

export function chatRouter() {
  const r = express.Router();

  r.get('/chat/config', (_q, res) => res.json({ brain: llmConfigured() ? `llm:${process.env.LLM_MODEL}` : 'rules (offline planner)' }));

  r.post('/chat', requireUser, async (req, res) => {
    const { message, conversation_id, stream = true, brain: forced } = req.body ?? {};
    if (typeof message !== 'string' || !message.trim() || message.length > 2000) return res.status(400).json({ error: { code: 'BAD_MESSAGE', message: 'message (1-2000 chars) required' } });
    let session = conversation_id ? sessions.get(conversation_id) : null;
    if (session && session.userId !== req.user.id) session = null; // conversations are per user
    if (!session) { session = newSession(req.user, bearer(req)); sessions.set(session.id, session); }
    session.profile = req.user.profile;
    session.usual = usualFor(req.user);

    const events = [];
    const useLlm = forced ? forced === 'llm' : llmConfigured();
    const wantsStream = stream !== false;
    if (wantsStream) { res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }); res.flushHeaders(); }
    const emit = (e) => { events.push(e); if (wantsStream) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); };
    emit({ type: 'meta', conversation_id: session.id, brain: useLlm ? `llm:${process.env.LLM_MODEL}` : 'rules' });
    const t0 = Date.now();
    const before = { ...session.stats };
    try {
      const mcpUrl = process.env.MCP_URL || `http://127.0.0.1:${req.socket.localPort}/mcp`;
      const reply = await runTurn({ session, mcpUrl, userText: message.trim(), emit, brain: useLlm ? llmBrain : rulesBrain });
      const stats = Object.fromEntries(Object.entries(session.stats).map(([k, v]) => [k, v - before[k]]));
      const done = { type: 'done', reply, latency_ms: Date.now() - t0, stats };
      if (wantsStream) { emit(done); res.end(); } else res.json({ conversation_id: session.id, reply, latency_ms: done.latency_ms, stats, events: events.filter((e) => e.type !== 'text' && e.type !== 'meta') });
    } catch (e) {
      console.error('chat error', e);
      const err = { type: 'error', message: 'Genie hit a problem. Please try again.' };
      if (wantsStream) { emit(err); res.end(); } else res.status(500).json({ error: { code: 'AGENT_ERROR', message: err.message } });
    }
  });
  return r;
}
