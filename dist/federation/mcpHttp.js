import { SERVER_VERSION } from '../env.js';
const PROTOCOL_VERSION = '2024-11-05';
/** endpoint → session id(进程内共享,进程退出即失效) */
const sessions = new Map();
function parseBody(text, expectId) {
    const t = (text || '').trim();
    if (!t)
        return null;
    if (t.startsWith('{') || t.startsWith('[')) {
        try {
            const v = JSON.parse(t);
            if (expectId === undefined || Array.isArray(v) || v?.id === expectId)
                return v;
            return v;
        }
        catch { /* 落空到 SSE 分支 */ }
    }
    // Streamable HTTP 的 SSE 帧:data: {...}；多帧时优先匹配 JSON-RPC id
    let first = null;
    for (const line of t.split(/\r?\n/)) {
        const m = line.match(/^data:\s*(.+)$/);
        if (!m)
            continue;
        try {
            const v = JSON.parse(m[1]);
            if (expectId !== undefined && v?.id === expectId)
                return v;
            if (first === null)
                first = v;
        }
        catch { /* next */ }
    }
    return first;
}
/** 按 JSON-RPC id 读 SSE 流；读到匹配帧立即取消读取，避免长连接把请求拖到超时。 */
async function readSseForId(stream, expectId, timeoutMs) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; reader.cancel().catch(() => { }); }, timeoutMs);
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            // 一帧以空行结束（\n\n 或 \r\n\r\n）
            let idx;
            while ((idx = buffer.search(/\r?\n\r?\n/)) >= 0) {
                const block = buffer.slice(0, idx);
                buffer = buffer.slice(idx).replace(/^\r?\n\r?\n/, '');
                const payload = parseBody(block, expectId);
                if (payload && (payload.id === expectId || payload.result || payload.error))
                    return payload;
            }
            if (timedOut)
                break;
        }
        return parseBody(buffer, expectId);
    }
    finally {
        clearTimeout(timer);
        try {
            await reader.cancel();
        }
        catch { /* already closed */ }
    }
}
export class McpHttpProvider {
    transport = 'mcp-http';
    id;
    label;
    variant;
    capabilities;
    endpoint;
    tool;
    timeoutMs;
    constructor(o) {
        this.id = o.id;
        this.endpoint = o.endpoint;
        this.label = o.label;
        this.variant = o.variant;
        this.capabilities = o.capabilities ?? [];
        this.tool = o.tool ?? 'memory_search';
        this.timeoutMs = o.timeoutMs ?? 4000;
    }
    get target() { return this.endpoint; }
    /** 一次 JSON-RPC 往返。返回响应头里的 session id(服务端可在任意响应里下发)。 */
    async rpc(body, sessionId, timeoutMs) {
        const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
        };
        if (sessionId)
            headers['mcp-session-id'] = sessionId;
        const res = await fetch(this.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
        });
        const sid = res.headers.get('mcp-session-id') ?? res.headers.get('MCP-Session-Id');
        const ctype = res.headers.get('content-type') || '';
        // SSE 长连接：增量读、按 id 匹配、命中即取消；不能整包 await text()
        if (res.body && ctype.includes('text/event-stream') && typeof body?.id === 'number') {
            const json = await readSseForId(res.body, body.id, timeoutMs ?? this.timeoutMs);
            return { ok: res.ok, status: res.status, sid, json };
        }
        const text = await res.text();
        return { ok: res.ok, status: res.status, sid, json: parseBody(text, typeof body?.id === 'number' ? body.id : undefined) };
    }
    /** 握手:拿 mcp-session-id(失败返回 null,调用方视为成员不可达) */
    async handshake() {
        const cached = sessions.get(this.endpoint);
        if (cached)
            return cached;
        const r = await this.rpc({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: {
                protocolVersion: PROTOCOL_VERSION, capabilities: {},
                clientInfo: { name: 'castalia-federation', version: SERVER_VERSION },
            },
        }, null);
        const sid = r.sid ?? r.json?.result?.sessionId ?? null;
        if (!sid)
            return null;
        sessions.set(this.endpoint, sid);
        // initialized 通知:规范上服务端不返回响应,等待会白等一个超时 → 给短超时并容忍失败
        try {
            await this.rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid, Math.min(800, this.timeoutMs));
        }
        catch { /* ignore */ }
        return sid;
    }
    /**
     * 调一个远端工具。失败一律抛出带原因的错误 —— 不再返回 null。
     *
     * 返回 null 会让调用方分不清「没调到」和「调到了、结果为空」，而 MCP 规范里
     * 工具级失败是 `result.isError = true`（JSON-RPC 外层仍是成功），只判外层
     * `json.error` 会把这类失败当成“在线、零命中”。
     */
    async callTool(name, args, retry = true) {
        let sid = await this.handshake();
        if (!sid)
            throw new Error(`成员不可达：握手失败 (${this.endpoint})`);
        const body = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } };
        let r = await this.rpc(body, sid);
        if (this.failureOf(r, name) && retry) {
            // 会话可能已被对端丢弃(桥重启)→ 重新握手一次
            sessions.delete(this.endpoint);
            sid = await this.handshake();
            if (!sid)
                throw new Error(`成员不可达：重新握手失败 (${this.endpoint})`);
            r = await this.rpc(body, sid);
        }
        const failure = this.failureOf(r, name);
        if (failure)
            throw new Error(failure);
        return r.json?.result ?? null;
    }
    /** 一次 tools/call 的失败原因（HTTP / JSON-RPC / 工具级 isError 都算）。成功返回 null。 */
    failureOf(r, name) {
        if (!r.ok)
            return `HTTP ${r.status} (${this.endpoint})`;
        if (r.json?.error) {
            const { code, message } = r.json.error;
            return `JSON-RPC ${code ?? ''} ${message ?? 'error'} (${this.endpoint})`;
        }
        const result = r.json?.result;
        if (result?.isError === true) {
            const text = Array.isArray(result.content)
                ? result.content.filter((c) => c?.type === 'text').map((c) => c.text).join(' ').slice(0, 300)
                : '';
            return `远端工具 ${name} 报错：${text || 'isError=true'} (${this.endpoint})`;
        }
        return null;
    }
    /**
     * 把 MCP tools/call 的返回映射成联邦命中。
     * 形状不对（没有 results 数组 / 文本不是 JSON / 显式 ok:false）返回 null，
     * 让调用方按失败处理 —— 只有确认是 memory_search 的返回，空数组才算“零命中”。
     */
    mapHits(result, school) {
        if (!result)
            return null;
        let payload = result.structuredContent ?? null;
        if (!payload) {
            const text = Array.isArray(result.content)
                ? result.content.filter((c) => c?.type === 'text').map((c) => c.text).join('')
                : '';
            if (!text)
                return null;
            try {
                payload = JSON.parse(text);
            }
            catch {
                return null;
            }
        }
        if (payload && typeof payload === 'object' && payload.ok === false) {
            const msg = payload.error?.message ?? payload.error ?? 'member returned ok:false';
            throw new Error(`远端 ${this.id} 返回失败：${String(msg).slice(0, 200)}`);
        }
        const rows = Array.isArray(payload?.results) ? payload.results : null;
        if (!rows)
            return null;
        // school 只排除“明确标了别派”的命中；没有 school 的经验/复盘命中必须保留。
        // 远端未带 school 不等于“别派”，不能静默丢。2026-11-18 链路复查修正。
        return rows.filter(r => {
            if (!school)
                return true;
            return r.school == null || r.school === school;
        }).map(r => ({
            instance: this.id,
            project: String(r.project ?? 'default'),
            memType: r.memType ?? r.mem_type,
            school: typeof r.school === 'string' ? r.school : undefined,
            id: String(r.id ?? ''),
            text: String(r.text ?? ''),
            score: Number.isFinite(Number(r.score)) ? Number(r.score) : 0,
            createdAt: r.createdAt ?? r.created_at ?? null,
            member: this.id,
        }));
    }
    async available() {
        try {
            const sid = await this.handshake();
            return !!sid;
        }
        catch {
            return false;
        }
    }
    async describe() {
        const base = {
            id: this.id, label: this.label, variant: this.variant,
            capabilities: this.capabilities, transport: this.transport, target: this.endpoint, ok: false,
        };
        try {
            const stats = await this.callTool('stats_get', {});
            let counts;
            if (stats) {
                let payload = stats.structuredContent ?? null;
                if (!payload) {
                    const t = Array.isArray(stats.content) ? stats.content.map((c) => c.text).join('') : '';
                    try {
                        payload = t ? JSON.parse(t) : null;
                    }
                    catch {
                        payload = null;
                    }
                }
                if (payload) {
                    counts = {};
                    const total = Number(payload.total ?? payload.count ?? payload.stats?.total);
                    if (Number.isFinite(total))
                        counts.memories = total;
                    const byProject = payload.byProject ?? payload.by_project;
                    if (byProject && typeof byProject === 'object')
                        counts.projects = Object.keys(byProject).length;
                }
            }
            return { ...base, ok: true, counts };
        }
        catch (e) {
            return { ...base, error: e?.message ?? String(e) };
        }
    }
    async search(query, topK, school) {
        // 失败一律抛出/写进 errors，由聚合层收集 —— 静默返回空会让
        // “某个成员掉线”看起来像“确实没有命中”，这是运维上最坑的一种假象。
        const result = await this.callTool(this.tool, { query, topK, ...(school ? { school } : {}) });
        const hits = this.mapHits(result, school);
        if (hits === null) {
            throw new Error(`无法解析 ${this.tool} 的返回（缺 results 数组或不是 JSON）(${this.endpoint})`);
        }
        return { hits, errors: [] };
    }
}
