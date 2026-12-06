import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(process.env.CASTALIA_FED_TEST_ENTRY || path.join(HERE, '..', 'dist', 'fedServer.js'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'castalia-school-mcp-'));
const corpusDir = path.join(TMP, 'corpus');
const dbPath = path.join(corpusDir, 'corpus', 'reference', 'memory.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.exec('CREATE TABLE memory (id TEXT, text TEXT, project TEXT, metadata TEXT, is_active INTEGER, created_at TEXT, status TEXT)');
db.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?)').run('school-a-1', 'school-mcp-marker-2634', 'corpus', JSON.stringify({ school: 'school-a' }), 1, '2026-11-18T00:00:00Z', null);
db.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?)').run('school-b-1', 'school-mcp-marker-2634', 'corpus', JSON.stringify({ school: 'school-b' }), 1, '2026-11-18T00:01:00Z', null);
db.close();

const child = spawn(process.execPath, [ENTRY], {
  env: {
    ...process.env,
    MEMORY_DB_DIR: path.join(TMP, 'own'),
    FEDERATION_MEMBERS: JSON.stringify([{ id: 'corpus', transport: 'local-dir', target: corpusDir }]),
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const exitPromise = new Promise(resolve => child.once('exit', resolve));

let buffer = '';
let nextId = 1;
const waiters = new Map();
const stderr = [];
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const waiter = waiters.get(msg.id);
    if (waiter) {
      clearTimeout(waiter.timer);
      waiters.delete(msg.id);
      msg.error ? waiter.reject(new Error(JSON.stringify(msg.error))) : waiter.resolve(msg.result);
    }
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', chunk => stderr.push(chunk));

const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => {
    waiters.delete(id);
    reject(new Error(`timeout: ${method}`));
  }, 15000);
  waiters.set(id, { resolve, reject, timer });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
const callTool = async (name, args) => {
  const response = await rpc('tools/call', { name, arguments: args });
  return JSON.parse((response?.content || []).map(item => item.text).join(''));
};

try {
  await rpc('initialize', {
    protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'federation-school-test', version: '1.0' },
  });
  notify('notifications/initialized', {});
  const tools = await rpc('tools/list', {});
  const searchTool = (tools?.tools || []).find(tool => tool.name === 'memory_search_all');
  assert.ok(searchTool?.inputSchema?.properties?.school, 'MCP schema exposes school');

  const broad = await callTool('memory_search_all', { query: 'school-mcp-marker-2634', members: ['corpus'] });
  assert.equal(broad.count, 2, 'unfiltered query returns both schools');

  const scoped = await callTool('memory_search_all', { query: 'school-mcp-marker-2634', members: ['corpus'], school: 'school-a' });
  assert.equal(scoped.count, 1, 'school query returns one source');
  assert.equal(scoped.results[0].id, 'school-a-1');
  assert.equal(scoped.results[0].school, 'school-a');
  console.log('PASS fedServer MCP schema and school-filtered retrieval');
} catch (error) {
  console.error(`FAIL ${error.message}`);
  console.error(stderr.join('').split('\n').slice(-12).join('\n'));
  process.exitCode = 1;
} finally {
  child.kill();
  await exitPromise;
  fs.rmSync(TMP, { recursive: true, force: true });
}
