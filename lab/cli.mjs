#!/usr/bin/env node
// Restricted public lab. No shell, browser, tools from private gateways, or network imports.
import { closeSync, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';

const PROTOCOL = '2025-06-18';
const MAX_LINE = 8192;
const CONFIG = { schemaVersion: 1, profile: 'lab', transport: 'stdio' };
const roles = {
  ping: ['Return a success response and server time.', true],
  echo: ['Return up to 1,024 characters unchanged.', true],
  get_counter: ['Read the synthetic counter for this session.', true],
  increment_counter: ['Increment the synthetic counter for this session.', false],
};
const tools = Object.entries(roles).map(([name, [description, readOnlyHint]]) => ({
  name, description, inputSchema: {
    type: 'object', additionalProperties: false,
    properties: name === 'echo' ? { text: { type: 'string', maxLength: 1024 } } : {},
    ...(name === 'echo' ? { required: ['text'] } : {}),
  },
  annotations: { readOnlyHint, destructiveHint: false, idempotentHint: readOnlyHint, openWorldHint: false },
}));
const object = value => value && typeof value === 'object' && !Array.isArray(value);

function readConfig(filename) {
  const fd = openSync(filename, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > 1024) throw new Error('invalid_config');
    const value = JSON.parse(readFileSync(fd, 'utf8'));
    if (!object(value) || Object.keys(value).length !== Object.keys(CONFIG).length ||
         !Object.entries(CONFIG).every(([key, val]) => value[key] === val))
      throw new Error('restricted_lab_only');
  } finally {
    closeSync(fd);
  }
}

function serve() {
  let state = 'starting';
  let counter = 0;
  let pieces = [];
  let bytes = 0;
  let dropping = false;
  const reply = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const fail = (id, code, message) => reply({ id, error: { code, message } });

  const onLine = line => {
    let call;
    try { call = JSON.parse(line.toString('utf8')); }
    catch { return fail(null, -32700, 'Parse error'); }
    if (!object(call) || call.jsonrpc !== '2.0')
      return fail(null, -32600, 'Invalid Request');
    const { id, method, params } = call;
    const request = Object.hasOwn(call, 'id');
    if (request && !(typeof id === 'string' || Number.isSafeInteger(id)))
      return fail(null, -32600, 'Invalid Request');
    if (typeof method !== 'string') return request ? fail(id, -32600, 'Invalid Request') : undefined;
    if (!request) {
      if (method === 'notifications/initialized' && state === 'initializing') state = 'ready';
      return;
    }
    const success = result => reply({ id, result });
    if (method === 'initialize') {
      if (state !== 'starting' || !object(params) || typeof params.protocolVersion !== 'string' ||
          !object(params.capabilities) || !object(params.clientInfo))
        return fail(id, -32602, 'Invalid initialization');
      state = 'initializing';
      return success({ protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'synapse-restricted-lab', version: '0.1.0' } });
    }
    if (method === 'ping') return success({});
    if (state !== 'ready') return fail(id, -32002, 'Initialize the lab first');
    if (method === 'tools/list') return success({ tools });
    if (method !== 'tools/call') return fail(id, -32601, 'Method not found');
    if (!object(params) || typeof params.name !== 'string' || !Object.hasOwn(roles, params.name)) return fail(id, -32602, 'Unknown lab tool');
    const args = params.arguments ?? {};
    if (!object(args)) return fail(id, -32602, 'Invalid lab arguments');
    const { name } = params;
    if (name === 'echo' && (Object.keys(args).length !== 1 || typeof args.text !== 'string' || args.text.length > 1024) ||
        name !== 'echo' && Object.keys(args).length !== 0)
      return fail(id, -32602, 'Invalid lab arguments');
    let result;
    if (name === 'ping') result = { ok: true, service: 'synapse-restricted-lab', message: 'pong', server_time: new Date().toISOString() };
    if (name === 'echo') result = { ok: true, text: args.text, length: args.text.length };
    if (name === 'get_counter') result = { ok: true, counter };
    if (name === 'increment_counter') {
      if (counter >= Number.MAX_SAFE_INTEGER) return fail(id, -32000, 'Counter limit reached');
      result = { ok: true, counter: ++counter };
    }
    return success({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: false });
  };

  process.stdin.on('data', chunk => {
    let p = 0;
    while (p < chunk.length) {
      const n = chunk.indexOf(10, p);
      const end = n < 0 ? chunk.length : n;
      if (!dropping && bytes + end - p > MAX_LINE) {
        dropping = true;
        bytes = 0;
        pieces = [];
        fail(null, -32600, 'Request exceeds lab frame limit');
      }
      if (!dropping && end > p) {
        pieces.push(chunk.subarray(p, end));
        bytes += end - p;
      }
      if (n < 0) break;
      if (!dropping && bytes) onLine(Buffer.concat(pieces, bytes));
      dropping = false;
      pieces = [];
      bytes = 0;
      p = n + 1;
    }
  });
}

const [command, flag, filename, ...extra] = process.argv.slice(2);
try {
  if (!['init', 'doctor', 'serve'].includes(command) || extra.length ||
      flag !== undefined && (flag !== '--config' || !filename)) throw new Error('usage');
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('requires_node_24');
  const file = filename ?? 'lab.config.json';
  if (command === 'init') {
    writeFileSync(file, JSON.stringify(CONFIG, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('Created restricted lab configuration. No credentials or network listener.');
  } else {
    readConfig(file);
    if (command === 'doctor') console.log('PASS Node runtime and restricted local stdio lab configuration.');
    else serve();
  }
} catch (error) {
  const known = {
    usage: 'Usage: node lab/cli.mjs <init|doctor|serve> [--config <file>]',
    requires_node_24: 'Install Node.js 24 or newer.',
    restricted_lab_only: 'Use a fresh restricted lab configuration. Workspace and owner configs are refused.',
    EEXIST: 'Config already exists. Use an unused filename; the lab will not overwrite it.',
    ENOENT: 'Config missing. Use init before doctor or serve.',
  };
  console.error(known[error.code ?? error.message] ?? 'Invalid or unreadable lab configuration.');
  process.exitCode = 1;
}
