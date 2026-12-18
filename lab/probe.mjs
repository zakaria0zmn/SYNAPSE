#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function probe(config) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'serve', '--config', config]);
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = output[Symbol.asyncIterator]();
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill(), 5000);
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const next = async () => {
    const result = await replies.next();
    assert.equal(result.done, false, 'lab exited before giving a response');
    return JSON.parse(result.value);
  };
  let id = 0;
  const call = async (method, params = {}) => {
    const expected = ++id;
    send({ id: expected, method, params });
    const result = await next();
    assert.equal(result.id, expected);
    return result;
  };
  const tool = async (name, args = {}) =>
    (await call('tools/call', { name, arguments: args })).result?.structuredContent;
  try {
    assert.equal((await call('tools/list')).error?.code, -32002);
    const init = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'local-probe', version: '1' } });
    assert.equal(init.result?.protocolVersion, '2025-06-18');
    send({ method: 'notifications/initialized' });
    assert.deepEqual((await call('tools/list')).result?.tools.map(t => t.name).sort(),
      ['echo', 'get_counter', 'increment_counter', 'ping']);
    assert.equal((await tool('ping')).message, 'pong');
    assert.deepEqual(await tool('echo', { text: 'synapse fixture' }), { ok: true, text: 'synapse fixture', length: 15 });
    assert.equal((await tool('get_counter')).counter, 0);
    assert.equal((await tool('increment_counter')).counter, 1);
    assert.equal((await tool('get_counter')).counter, 1);
    assert.equal((await call('tools/call', { name: 'outside_lab', arguments: {} })).error?.code, -32602);
    assert.equal((await call('tools/call', { name: 'echo', arguments: { text: 'a'.repeat(1025) } })).error?.code, -32602);
    child.stdin.write(' '.repeat(8193) + '\n');
    assert.equal((await next()).error?.code, -32600);
    assert.equal((await tool('get_counter')).counter, 1);
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  } finally {
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    clearTimeout(timer);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await probe(process.argv[2] ?? 'lab.config.json');
    console.log('PASS local lab: negotiated MCP, exactly four tools, pong, counter 0 → 1, rejected out-of-scope input, clean stop.');
  } catch {
    console.error('Lab probe failed. Run doctor and verify the configuration path.');
    process.exitCode = 1;
  }
}
