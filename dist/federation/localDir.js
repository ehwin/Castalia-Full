/**
 * LocalDirProvider —— 同机目录型联邦成员(v1.14)
 *
 * 把原 federation.ts 的"扫目录 + 只读 sqlite 检索"原样包装成一个 provider。
 * 行为与原实现完全一致:逐库独立 try/catch、只读打开、单库损坏不影响整体。
 *
 * 兼容导出:resolveFedLibraries / fedTextSearch 保持原签名,老调用点无需改动。
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
/** 扫描一个目录,列出其中所有标准结构的记忆库 */
export function scanLibraries(dir, instance) {
    const libs = [];
    // Receipts are engine bookkeeping. Shared is a valid user namespace;
    // reflect remains searchable, but is excluded by the reflection caller.
    const excluded = new Set(String(process.env.FEDERATION_EXCLUDE_PROJECTS || 'receipts')
        .split(',').map(v => v.trim().toLowerCase()).filter(Boolean));
    try {
        for (const f of fs.readdirSync(dir)) {
            if (excluded.has(f.toLowerCase()))
                continue;
            // 旧结构 project-<name>.sqlite
            if (f.startsWith('project-') && f.endsWith('.sqlite')) {
                if (excluded.has(f.slice('project-'.length, -'.sqlite'.length).toLowerCase()))
                    continue;
                libs.push({ instance, project: f.slice('project-'.length, -'.sqlite'.length), file: path.join(dir, f) });
                continue;
            }
            // memdir 新结构 <project>/<memType>/memory.sqlite(以及 <project>/ 下的其他 *.sqlite)
            const p = path.join(dir, f);
            try {
                if (fs.statSync(p).isDirectory()) {
                    for (const sub of fs.readdirSync(p)) {
                        const sp = path.join(p, sub);
                        try {
                            if (fs.statSync(sp).isDirectory()) {
                                const mp = path.join(sp, 'memory.sqlite');
                                if (fs.existsSync(mp))
                                    libs.push({ instance, project: f, memType: sub, file: mp });
                            }
                            else if (sub.endsWith('.sqlite')) {
                                libs.push({ instance, project: f, file: sp });
                            }
                        }
                        catch { /* skip */ }
                    }
                }
            }
            catch { /* skip */ }
        }
    }
    catch {
        /* 目录不可读：让调用方（describe 的 unreadable / search 的全失败）看到，而不是静默空 */
        console.error(`[federation] 目录不可读: ${dir} (member ${instance})`);
    }
    return libs;
}
/**
 * 文本模式联邦搜索:LIKE 子串匹配 + 命中比例评分。
 * 中文长句整句子串匹配;空格/标点分隔多词时 OR 匹配、命中比例计分。
 * 只读打开库文件,逐库独立 try/catch,单库损坏不影响整体。
 */
export function fedTextSearchDetailed(libs, query, topK, school) {
    const limit = Math.min(50, Math.max(1, Math.floor(Number(topK) || 5)));
    const trimmed = String(query || '').trim();
    const schoolFilter = String(school || '').trim();
    const terms = trimmed.split(/[\s,，。！？、；：]+/).filter((t) => t.trim().length >= 2);
    // 单字/纯标点：整串当子串查，而不是退化成"各库最新 N 条"
    const effectiveTerms = terms.length ? terms : (trimmed ? [trimmed] : []);
    const escapeLike = (t) => t.replace(/[\\%_]/g, m => '\\' + m);
    const hits = [];
    const failures = [];
    for (const lib of libs) {
        let db = null;
        try {
            db = new Database(lib.file, { readonly: true, fileMustExist: true });
            // school 是“典籍来源派别”，只排除明确标了别派的行；没有 school 的经验/复盘
            // 命中必须保留，否则按 school 过滤会把同派别案例整库排除。2026-11-18 链路复查修正。
            const applySchool = !!schoolFilter;
            let rows = [];
            if (effectiveTerms.length === 0) {
                rows = applySchool
                    ? db.prepare("SELECT id, text, created_at, json_extract(metadata, '$.school') AS school FROM memory WHERE project = ? AND is_active = 1 AND COALESCE(status, '') <> 'superseded' AND (json_extract(metadata, '$.school') IS NULL OR json_extract(metadata, '$.school') = ?) ORDER BY created_at DESC LIMIT ?").all(lib.project, schoolFilter, limit)
                    : db.prepare("SELECT id, text, created_at FROM memory WHERE is_active = 1 AND COALESCE(status, '') <> 'superseded' ORDER BY created_at DESC LIMIT ?").all(limit);
            }
            else {
                const conds = effectiveTerms.map(() => "m.text LIKE ? ESCAPE '\\'").join(' OR ');
                const schoolClause = applySchool
                    ? " AND m.project = ? AND (json_extract(m.metadata, '$.school') IS NULL OR json_extract(m.metadata, '$.school') = ?)"
                    : '';
                const selectedSchool = applySchool ? ", json_extract(m.metadata, '$.school') AS school" : '';
                const params = [...effectiveTerms.map(t => `%${escapeLike(t)}%`), ...(applySchool ? [lib.project, schoolFilter] : []), limit];
                rows = db.prepare(`SELECT m.id, m.text, m.created_at${selectedSchool} FROM memory m WHERE m.is_active = 1 AND COALESCE(m.status, '') <> 'superseded' AND (${conds})${schoolClause} ORDER BY m.created_at DESC LIMIT ?`).all(...params);
            }
            for (const r of rows) {
                const hitCount = effectiveTerms.filter(t => String(r.text).includes(t)).length;
                hits.push({
                    instance: lib.instance,
                    project: lib.project,
                    memType: lib.memType,
                    id: r.id,
                    text: String(r.text).length > 200 ? String(r.text).slice(0, 200) + '…' : String(r.text),
                    score: effectiveTerms.length > 0 ? Math.round((hitCount / effectiveTerms.length) * 1000) / 1000 : 0.1,
                    createdAt: r.created_at ?? null,
                    ...(typeof r.school === 'string' ? { school: r.school } : {}),
                });
            }
        }
        catch (e) {
            const where = `${lib.instance}/${lib.project}${lib.memType ? '/' + lib.memType : ''}`;
            failures.push(`${where}: ${e?.message ?? String(e)}`);
            console.error(`[federation] 读取失败 ${where}: ${e?.message ?? String(e)}`);
        }
        finally {
            if (db)
                db.close();
        }
    }
    hits.sort((a, b) => (b.score - a.score) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
    return { hits: hits.slice(0, Math.max(10, limit * Math.max(1, libs.length))), failures };
}
/**
 * 兼容入口：只返回命中。
 * 全部库都读不出来时抛错（历史行为）；部分失败会被吞掉 —— 需要区分“没查成”的调用方用
 * fedTextSearchDetailed 或 provider.search()。
 */
export function fedTextSearch(libs, query, topK, school) {
    const { hits, failures } = fedTextSearchDetailed(libs, query, topK, school);
    if (libs.length > 0 && failures.length === libs.length) {
        throw new Error(`member ${libs[0]?.instance || '?'}: 所有库均不可读（${failures.length}/${libs.length}）`);
    }
    return hits;
}
/** 统计一个库里的活跃记忆数(用于 describe;失败返回 null) */
function countMemories(file) {
    let db = null;
    try {
        db = new Database(file, { readonly: true, fileMustExist: true });
        const row = db.prepare('SELECT COUNT(*) AS n FROM memory WHERE is_active = 1').get();
        return Number(row?.n ?? 0);
    }
    catch {
        return null;
    }
    finally {
        if (db)
            db.close();
    }
}
/** 同机目录型成员。id 为 'local' 时代表本实例自己的库。 */
export class LocalDirProvider {
    transport = 'local-dir';
    id;
    label;
    variant;
    capabilities;
    dir;
    constructor(opts) {
        this.id = opts.id;
        this.dir = opts.dir;
        this.label = opts.label;
        this.variant = opts.variant;
        this.capabilities = opts.capabilities ?? [];
    }
    get target() { return this.dir; }
    async available() {
        try {
            return fs.statSync(this.dir).isDirectory();
        }
        catch {
            return false;
        }
    }
    libraries() {
        return scanLibraries(this.dir, this.id);
    }
    async describe() {
        const base = {
            id: this.id, label: this.label, variant: this.variant,
            capabilities: this.capabilities, transport: this.transport, target: this.dir, ok: false,
        };
        try {
            if (!fs.statSync(this.dir).isDirectory())
                return { ...base, error: '目录不存在或不可读' };
            const libs = this.libraries();
            let memories = 0;
            let failed = 0;
            for (const lib of libs) {
                const n = countMemories(lib.file);
                if (n === null)
                    failed++;
                else
                    memories += n;
            }
            return { ...base, ok: true, counts: { libraries: libs.length, memories, unreadable: failed } };
        }
        catch (e) {
            return { ...base, error: e?.message ?? String(e) };
        }
    }
    async search(query, topK, school) {
        // 目录不存在/不可读 ≠ 空库：“没有库可查”必须报出来，否则成员会假装“在线、零命中”。
        let isDir = false;
        try {
            isDir = fs.statSync(this.dir).isDirectory();
        }
        catch {
            isDir = false;
        }
        if (!isDir)
            return { hits: [], errors: [`目录不存在或不可读：${this.dir}`] };
        const libs = this.libraries();
        if (libs.length === 0)
            return { hits: [], errors: [] }; // 新建/空库目录：不是故障
        const { hits, failures } = fedTextSearchDetailed(libs, query, topK, school);
        return { hits: hits.map(h => ({ ...h, member: this.id })), errors: failures };
    }
}
