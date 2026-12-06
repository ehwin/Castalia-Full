// 联邦聚合的失败语义回归：成员失败必须进 errors，不能变成“在线、零命中”。
// 用法：node scripts/regression_federation.mjs .
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const variant = path.resolve(process.argv[2] || '.');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'castalia-federation-'));
const load = name => import(pathToFileURL(path.join(variant, 'dist', 'federation', name)).href);
const { fedSearchAll } = await load('index.js');

let checks = 0;
const check = (value, message) => { assert.ok(value, message); checks++; };
const members = list => ({ FEDERATION_MEMBERS: JSON.stringify(list) });

// ── 成员 A：MCP 端点，工具级 isError=true（JSON-RPC 外层仍是成功）
let mode = 'isError';
let lastSchoolArg;
const stub = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => raw += c);
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    if (body.method === 'initialize') {
      res.setHeader('mcp-session-id', 'S1');
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'stub', version: '0' } } }));
    }
    if (body.method === 'notifications/initialized') { res.statusCode = 202; return res.end(); }
    if (body.method === 'tools/call') {
      lastSchoolArg = body.params?.arguments?.school;
      res.setHeader('content-type', 'application/json');
      if (mode === 'isError') {
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'SEARCH_FAILED', message: 'member unavailable' } }) }] } }));
      }
      if (mode === 'garbage') {
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: '不是 JSON' }] } }));
      }
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, count: 2, results: [
        { id: 'm1', project: 'default', text: 'HTTP_HIT', score: 0.9, school: 'school-a' },
        { id: 'm4', project: 'default', text: 'HTTP_HIT', score: 0.8, school: 'school-b' },
      ] }) }] } }));
    }
    res.statusCode = 404; res.end('{}');
  });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${stub.address().port}/mcp`;

// ── 成员 B：目录不存在
const missing = path.join(temp, 'no-such-dir');

// ── 成员 C：一个可读 reference 库 + 一个损坏库 + 一个经验库（无 school）
const mixed = path.join(temp, 'mixed');
const goodDir = path.join(mixed, 'alpha', 'reference');
const badDir = path.join(mixed, 'beta', 'reference');
const expDir = path.join(mixed, 'alpha', 'general');
fs.mkdirSync(goodDir, { recursive: true });
fs.mkdirSync(badDir, { recursive: true });
fs.mkdirSync(expDir, { recursive: true });
const db = new Database(path.join(goodDir, 'memory.sqlite'));
db.exec('CREATE TABLE memory (id TEXT, text TEXT, project TEXT, metadata TEXT, is_active INTEGER, created_at TEXT, status TEXT)');
db.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?)').run('m2', 'LOCAL_HIT 可读库里的命中', 'alpha', JSON.stringify({ school: 'school-a' }), 1, '2026-11-03T00:00:00Z', null);
db.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?)').run('m3', 'LOCAL_HIT 另一个派别', 'alpha', JSON.stringify({ school: 'school-b' }), 1, '2026-11-04T00:00:00Z', null);
db.close();
const expDb = new Database(path.join(expDir, 'memory.sqlite'));
expDb.exec('CREATE TABLE memory (id TEXT, text TEXT, project TEXT, metadata TEXT, is_active INTEGER, created_at TEXT, status TEXT)');
expDb.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?)').run('m5', 'EXPERIENCE_HIT 无 school 的复盘', 'alpha', '{}', 1, '2026-11-05T00:00:00Z', null);
expDb.close();
fs.writeFileSync(path.join(badDir, 'memory.sqlite'), 'not a sqlite database');

// ── 成员 D：全部库都损坏
const allBadRoot = path.join(temp, 'all-bad');
const allBad = path.join(allBadRoot, 'only', 'general');
fs.mkdirSync(allBad, { recursive: true });
fs.writeFileSync(path.join(allBad, 'memory.sqlite'), 'not a sqlite database');

// ── 成员 E：空目录（新建库，不是故障）
const empty = path.join(temp, 'empty');
fs.mkdirSync(empty, { recursive: true });

const env = members([
  { id: 'mcp', target: url },
  { id: 'missing', target: missing },
  { id: 'mixed', target: mixed },
  { id: 'all-bad', target: allBadRoot },
  { id: 'empty', target: empty },
]);

try {
  // 1) 工具级 isError：必须报错，且 0 命中
  const r1 = await fedSearchAll('', 'HIT', 5, env);
  check(r1.members === 5, '五个成员都参与');
  check(r1.errors.some(e => e.includes('[mcp]') && e.includes('member unavailable')), 'isError 必须进 errors 并带远端原因');
  check(!r1.hits.some(h => h.member === 'mcp'), 'isError 的成员不能贡献命中');

  // 2) 目录不存在：必须报错
  check(r1.errors.some(e => e.includes('[missing]') && e.includes('目录')), '目录不存在必须进 errors');

  // 3) 部分库损坏：好库仍要出命中，坏库要报错
  check(r1.errors.some(e => e.includes('[mixed]') && e.includes('beta')), '单库损坏必须进 errors');
  check(r1.hits.some(h => h.member === 'mixed' && h.id === 'm2'), '可读库的命中仍要返回');

  // 4) 全部库损坏：报错
  check(r1.errors.some(e => e.includes('[all-bad]')), '全库不可读必须进 errors');

  // 5) 空目录：不算故障
  check(!r1.errors.some(e => e.includes('[empty]')), '空库目录不算失败');
  check(!r1.hits.some(h => h.member === 'empty'), '空库目录没有命中');

  // 6) 正常返回：0 errors、命中带 member
  mode = 'ok';
  const r2 = await fedSearchAll('', 'HIT', 5, env);
  const mcpHits = r2.hits.filter(h => h.member === 'mcp');
  check(mcpHits.length === 2 && mcpHits.some(h => h.id === 'm1'), '正常成员要贡献命中');
  check(!r2.errors.some(e => e.includes('[mcp]')), '正常成员不能报错');

  // 7) 派别过滤必须贯通本地 SQLite 与远端 MCP
  const localSchool = await fedSearchAll('', 'LOCAL_HIT', 5, env, ['mixed'], 'school-a');
  check(localSchool.hits.length === 1 && localSchool.hits[0].id === 'm2'
    && localSchool.hits[0].school === 'school-a', '本地过滤只返回匹配派别并保留标签');
  const remoteSchool = await fedSearchAll('', 'HTTP_HIT', 5, env, ['mcp'], 'school-a');
  check(lastSchoolArg === 'school-a' && remoteSchool.hits.length === 1
    && remoteSchool.hits[0].school === 'school-a', '远端过滤不混入其他派别');
  // school 只过滤 reference；无 school 的经验/复盘命中必须保留，否则同派别案例整库消失
  const expSchool = await fedSearchAll('', 'EXPERIENCE_HIT', 5, env, ['mixed'], 'school-a');
  check(expSchool.hits.some(h => h.id === 'm5'), 'school 过滤不应丢掉无 school 的经验命中');

  // 8) 返回体不是 JSON：当失败，不当零命中
  mode = 'garbage';
  const r3 = await fedSearchAll('', 'HIT', 5, env);
  check(r3.errors.some(e => e.includes('[mcp]') && e.includes('无法解析')), '无法解析的返回必须当失败');
} finally {
  stub.close();
  fs.rmSync?.(temp, { recursive: true, force: true });
}

console.log(JSON.stringify({ variant, checks, ok: true }));
