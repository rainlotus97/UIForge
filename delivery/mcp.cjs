const http = require('node:http');
const readline = require('node:readline');
const { isRecord, requireThat } = require('./protocol.cjs');

const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const string = { type: 'string' };
const integer = { type: 'integer' };
const record = { type: 'object' };
const wire = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const tool = (description, inputSchema, call) => ({ description, inputSchema, call });

function validate(schema, data, name) {
  if (schema.type === 'object') {
    requireThat(isRecord(data), `${name} must be an object`);
    for (const key of schema.required || []) requireThat(Object.hasOwn(data, key), `Missing ${name}.${key}`);
    for (const [key, value] of Object.entries(data)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) validate(schema.properties[key], value, `${name}.${key}`);
      else requireThat(schema.additionalProperties !== false, `Unknown ${name}.${key}`);
    }
  } else if (schema.type === 'integer') requireThat(Number.isSafeInteger(data), `${name} must be an integer`);
  else if (schema.type) requireThat(typeof data === schema.type, `${name} must be a ${schema.type}`);
}

function dispatcher(name, tools) {
  const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  return async message => {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return error(message?.id ?? null, -32600, 'Invalid request');
    }
    if (message.id === undefined) return null;
    const { id, method, params = {} } = message;
    const success = result => ({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      const supported = ['2025-06-18', '2025-03-26', '2024-11-05', '2025-11-25'];
      return success({
        protocolVersion: supported.includes(params.protocolVersion) ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' }
      });
    }
    if (method === 'ping') return success({});
    if (method === 'tools/list') {
      return success({ tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({
        name, description, inputSchema, outputSchema: { type: 'object' }
      })) });
    }
    if (method === 'tools/call') {
      if (typeof params.name !== 'string' || !Object.hasOwn(tools, params.name)) return error(id, -32602, 'Unknown tool');
      const entry = tools[params.name];
      try {
        const args = params.arguments ?? {};
        validate(entry.inputSchema, args, 'arguments');
        return success(wire(await entry.call(args)));
      } catch (e) {
        return success({ isError: true, content: [{ type: 'text', text: e.message }] });
      }
    }
    return error(id, -32601, 'Method not found');
  };
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body === null ? undefined : JSON.stringify(body));
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    requireThat(size <= 4 * 1024 * 1024, 'Request body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function serve(name, tools, { port, panel } = {}) {
  const dispatch = dispatcher(name, tools);
  if (port === undefined) {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async line => {
      try {
        const result = await dispatch(JSON.parse(line));
        if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
      } catch {
        process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n');
      }
    });
    return;
  }
  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url, 'http://127.0.0.1');
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '') ||
        (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`)) {
        return send(res, 403, { error: 'Invalid origin' });
      }
      if (req.method === 'GET' && requestUrl.pathname === '/health') return send(res, 200, { name });
      if (panel && await panel(req, res, requestUrl, dispatch)) return;
      if (requestUrl.pathname !== '/mcp') return send(res, 404, { error: 'Not found' });
      if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' });
      const result = await dispatch(await body(req));
      send(res, result ? 200 : 202, result);
    } catch (e) {
      send(res, 400, { error: e.message });
    }
  });
  server.listen(port, '127.0.0.1', () => process.stderr.write(`${name}: http://127.0.0.1:${server.address().port}/mcp\n`));
  return server;
}

class Client {
  constructor(endpoint) {
    const uri = new URL(endpoint);
    requireThat(uri.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(uri.hostname) &&
      !uri.username && !uri.password, 'Stage endpoints must be local HTTP services');
    this.endpoint = uri;
    this.seq = 0;
  }

  async request(method, params, notification = false) {
    const packet = { jsonrpc: '2.0', method, params };
    if (!notification) packet.id = ++this.seq;
    const response = await fetch(this.endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': this.protocol || '2025-06-18',
        ...(this.session ? { 'Mcp-Session-Id': this.session } : {}) },
      body: JSON.stringify(packet)
    });
    if (!response.ok) throw new Error(`MCP ${this.endpoint.port}: HTTP ${response.status}`);
    this.session = response.headers.get('mcp-session-id') || this.session;
    if (notification) return null;
    const message = await response.json();
    requireThat(message.id === packet.id, 'MCP reply ID mismatch');
    if (message.error) throw new Error(message.error.message);
    return message.result;
  }

  async call(name, args = {}) {
    if (!this.initializing) this.initializing = (async () => {
      const result = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {},
        clientInfo: { name: 'delivery-runner', version: '1.0.0' } });
      this.protocol = result.protocolVersion;
      await this.request('notifications/initialized', undefined, true);
    })().catch(error => { this.initializing = null; throw error; });
    await this.initializing;
    const result = await this.request('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(result.content?.[0]?.text || 'MCP tool error');
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
}

module.exports = { object, string, integer, record, tool, dispatcher, serve, send, body, Client };
