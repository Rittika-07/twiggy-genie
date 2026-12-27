import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { apiRouter, errorHandler } from './api.js';
import { buildMcpServer } from './mcp.js';
import * as auth from './auth.js';
import * as store from './store.js';
import { chatRouter } from './agent/chat.js';

export function createApp() {
  store.load();
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '256kb' }));

  app.post('/mcp', async (req, res) => {
    const user = auth.userFromToken(auth.bearer(req));
    if (!user) {
      return res.status(401).set('WWW-Authenticate', 'Bearer realm="twiggy"')
        .json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: send "Authorization: Bearer <token>"' }, id: null });
    }
    const server = buildMcpServer(user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: false });
    res.on('close', () => { transport.close(); server.close(); });
    try { await server.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch (e) { console.error(e); if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }); }
  });
  const noSse = (_q, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server; use POST)' }, id: null });
  app.get('/mcp', noSse); app.delete('/mcp', noSse);

  app.use('/api', apiRouter());
  app.use('/api', chatRouter());
  app.use('/api', (_q, _r, next) => next(Object.assign(new Error('not found'), { notFound: true })));
  app.use(express.static(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public')));
  app.use((err, req, res, next) => (err.notFound ? res.status(404).json({ error: { code: 'NOT_FOUND', message: 'no such route' } }) : errorHandler(err, req, res, next)));
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT) || 3000;
  createApp().listen(port, () => console.log(`Twiggy listening on :${port}  (MCP: /mcp, UI: /)`));
}
