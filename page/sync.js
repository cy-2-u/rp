// 云同步：源记录为增量单位，分片缓存与消费水位同事务提交。
(function () {
    'use strict';
    const P = RPClient, C = RPCore, K = C.KEYS;
    const DB = 'RPHubSyncNext', VERSION = 1;
    let running = null, preparing = null, prepareTimer, autoTimer, activated = false, lastActive = performance.now(), remaining = 0;
    const ui = { busy: false, automatic: false, progress: 0, text: '请选择上传或恢复。' };
    const pause = () => new Promise(resolve => setTimeout(resolve, 0));
    // 后台准备以约 43% 占空比运行（工作 6ms → 让出 8ms），上传路径不节流。
    let lowDuty = false, dutyUntil = 0;
    const breathe = async () => {
        if (!lowDuty) return;
        const now = performance.now();
        if (now >= dutyUntil) { await new Promise(resolve => setTimeout(resolve, 8)); dutyUntil = performance.now() + 6; }
    };
    const exclusive = work => navigator.locks?.request ? navigator.locks.request('rp-sync-v2', work) : work();
    const appEntries = () => Object.keys(localStorage).filter(C.appKey).sort().map(key => [key, localStorage.getItem(key)]);
    const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    const cache = () => P.open(DB, db => { db.createObjectStore('sources'); db.createObjectStore('packs'); db.createObjectStore('state'); }, VERSION);
    async function readCache(db, store, key) { const tx = db.transaction(store, 'readonly'), r = tx.objectStore(store).get(key); return P.txDone(tx, () => r.result); }
    async function allCache(db, store) { const tx = db.transaction(store, 'readonly'), s = tx.objectStore(store), keys = s.getAllKeys(), values = s.getAll(); return P.txDone(tx, () => keys.result.map((k, i) => [k, values.result[i]])); }
    function progress(value, text) {
        ui.progress = value; ui.text = text;
        if (modalStatus) modalStatus.textContent = text;
        if (modalProgressBar) modalProgressBar.style.width = value + '%';
        if (modalProgressValue) modalProgressValue.textContent = Math.round(value) + '%';
    }
    async function request(path, { timeoutMs, ...options } = {}, acceptConflict = false) {
        // 超时按正文大小伸缩：6MiB 分片在慢上行下需要远超 2 分钟，固定 120s 会误杀正常上传。
        const bodySize = options.body && typeof options.body === 'object' && typeof options.body.byteLength === 'number'
            ? options.body.byteLength
            : typeof options.body === 'string' ? options.body.length : 0;
        const timeout = timeoutMs || 120000 + Math.ceil(bodySize / 10240) * 1000;
        for (let attempt = 0; ; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeout);
            try {
                const response = await fetch(path, { ...options, signal: controller.signal, headers: { 'x-rp-sync-password': localStorage.getItem(K.password) || '', ...options.headers } });
                if (response.ok) return response;
                const body = await response.json().catch(() => ({}));
                if (acceptConflict && response.status === 409) return { conflict: body };
                throw C.fail(body.error || 'HTTP ' + response.status, response.status);
            } catch (e) {
                if (attempt >= 2 || e.status && e.status !== 408 && e.status !== 429 && e.status < 500) {
                    if (e.name === 'AbortError') throw C.fail('请求超时，请检查网络后重试。');
                    throw e;
                }
                await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
            } finally { clearTimeout(timer); }
        }
    }
    const post = async (body, conflicts = false) => {
        const response = await request('/api/rp-sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, conflicts);
        return response.conflict ? { ok: false, ...response.conflict } : response.json();
    };
    function bucketFor(key) {
        let hash = 2166136261;
        for (const ch of C.canonical(key)) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 16777619); }
        return (hash >>> 0) % 64;
    }
    // 单事务批量读整个桶：事务内并发 get，避免每键重开连接（真机数量级开销）。
    async function* bucketRows(app, dbName, store, keys) {
        const tx = app.transaction(store, 'readonly'), requests = keys.map(key => tx.objectStore(store).get(key));
        const values = await P.txDone(tx, () => requests.map(r => r.result));
        for (let i = 0; i < keys.length; i++) if (values[i] !== undefined) yield* rowsFor(dbName, store, keys[i], values[i]);
    }
    function* rowsFor(db, store, key, value) {
        if (Array.isArray(value)) {
            yield { type: 'recordArrayStart', database: db, store, key };
            for (let index = 0; index < value.length; index++) yield { type: 'recordArrayItem', database: db, store, key, index, value: value[index] ?? null };
            yield { type: 'recordArrayEnd', database: db, store, key, length: value.length };
        } else yield { type: 'record', database: db, store, key, value };
    }
    // 打包缓冲模块级复用：prepare 串行持锁，10+ 源共享同一 4MB 缓冲省掉分配抖动。
    let packBuffer = null;
    async function encodeSource(id, rows, storePack, previous) {
        const packs = [], rawHashes = [];
        const bucket = 'source:' + await C.hash(id);
        const buffer = packBuffer || (packBuffer = new Uint8Array(C.LIMIT.raw));
        let used = 0, entries = 0;
        const flush = async () => {
            if (!used) return;
            const rawHash = await C.hash(buffer.subarray(0, used)), index = packs.length;
            rawHashes.push(rawHash);
            if (previous?.rawHashes?.[index] === rawHash && previous.packs[index]?.entries === entries) packs.push(previous.packs[index]);
            else {
                const bytes = await C.compress(buffer.subarray(0, used)), checksum = await C.hash(bytes);
                packs.push({ bucket, checksum, length: bytes.length, entries });
                await storePack(checksum, bytes);
            }
            used = 0; entries = 0;
        };
        for await (const row of rows) {
            const bytes = C.encoder.encode(C.canonical(row));
            await breathe();
            if (bytes.length > C.LIMIT.object) throw C.fail('单条数据超过 64MiB。');
            for (let offset = 0; offset < bytes.length;) {
                const n = Math.min(bytes.length - offset, buffer.length - used);
                buffer.set(bytes.subarray(offset, offset + n), used); used += n; offset += n;
                if (used === buffer.length) await flush();
            }
            buffer[used++] = 10; entries++;
            if (used === buffer.length || entries === C.LIMIT.entries) await flush();
        }
        await flush();
        return { packs, rawHashes };
    }
    async function prepare(full = false) {
        if (preparing) { await preparing; if (!full) return prepare(false); }
        preparing = exclusive(() => { lowDuty = true; dutyUntil = 0; return buildSnapshot(full).finally(() => { lowDuty = false; }); });
        try { return await preparing; } finally { preparing = null; }
    }
    async function buildSnapshot(full = false) {
        await P.flush();
        const db = await cache();
        try {
            const old = await readCache(db, 'state', 'snapshot');
            const dirty = await P.dirty(old?.watermark?.databases || {});
            const epoch = localStorage.getItem(K.epoch);
            full ||= !old || old.layout !== 2 || old.epoch !== epoch || C.canonical(old.epochs || {}) !== C.canonical(dirty.epochs);
            const sources = new Map(full ? [] : await allCache(db, 'sources'));
            const changes = new Map();
            const storePack = async (checksum, bytes) => {
                const tx = db.transaction('packs', 'readwrite');
                tx.objectStore('packs').put(bytes, checksum);
                await P.txDone(tx);
            };
            const replace = async (id, rows, order) => {
                const encoded = await encodeSource(id, rows, storePack, sources.get(id));
                const value = { ...encoded, order };
                sources.set(id, value); changes.set(id, value);
            };
            await replace('localStorage', appEntries().map(([key, value]) => ({ type: 'localStorage', key, value })), '0');
            const existing = await P.names();
            for (const [dbIndex, dbName] of Object.keys(C.STORES).entries()) {
                const prefix = '1:' + dbIndex;
                if (!existing.includes(dbName)) continue;
                const app = await P.open(dbName);
                try {
                    const definitions = C.STORES[dbName].filter(s => app.objectStoreNames.contains(s)).map(name => {
                        const store = app.transaction(name, 'readonly').objectStore(name);
                        return { name, keyPath: store.keyPath, autoIncrement: store.autoIncrement };
                    });
                    await replace('header:' + dbName, [{ type: 'database', name: dbName, version: 1, stores: definitions }], prefix + ':0');
                    for (const [storeIndex, def] of definitions.entries()) {
                        const order = prefix + ':1:' + storeIndex;
                        const item = dirty.stores.get(dbName + '/' + def.name);
                        if (full || item) {
                            const keyTx = app.transaction(def.name, 'readonly'), keyRequest = keyTx.objectStore(def.name).getAllKeys();
                            const keys = await P.txDone(keyTx, () => keyRequest.result.filter(key => !C.excluded(dbName, def.name, key)));
                            // 一次遍历按桶分组：避免每桶全量重扫 + 每键重复 canonical 序列化。
                            const byBucket = new Map();
                            for (const key of keys) { const b = bucketFor(key), list = byBucket.get(b); list ? list.push(key) : byBucket.set(b, [key]); }
                            // 清空记账不带键：非全量 clear 时旧桶源也要纳入，空桶才会被删除而非残留。
                            // 桶集合取并集后再按当前键填充，避免旧桶的空列表覆盖同桶新写入的键。
                            const bucketPrefix = 'bucket:' + dbName + '/' + def.name + '/';
                            const buckets = full || item.clear
                                ? new Set([
                                    ...byBucket.keys(),
                                    ...(full ? [] : [...sources.keys()].filter(id => id.startsWith(bucketPrefix)).map(id => Number(id.slice(bucketPrefix.length)))),
                                ])
                                : new Set([...item.keys.values()].map(bucketFor));
                            const affected = new Map([...buckets].map(b => [b, byBucket.get(b) || []]));
                            for (const [bucket, selected] of affected) {
                                const id = bucketPrefix + bucket;
                                if (selected.length) await replace(id, bucketRows(app, dbName, def.name, selected), order + ':1:' + String(bucket).padStart(2, '0'));
                                else { sources.delete(id); changes.set(id, null); }
                            }
                        }
                        await replace('footer:' + dbName + '/' + def.name, [{ type: 'storeEnd', database: dbName, store: def.name }], order + ':2');
                    }
                    await replace('end:' + dbName, [{ type: 'databaseEnd', name: dbName }], prefix + ':2');
                } finally { app.close(); }
            }
            const packs = [...sources.values()].sort((a, b) => compare(a.order, b.order)).flatMap(s => s.packs);
            const totalBytes = packs.reduce((n, p) => n + p.length, 0), entryCount = packs.reduce((n, p) => n + p.entries, 0);
            if (packs.length > C.LIMIT.packs || totalBytes > C.LIMIT.snapshot) throw C.fail('同步快照超过上限。');
            const watermark = { databases: { ...(full ? {} : old?.watermark?.databases), ...dirty.databases }, intents: [...new Set([...(full ? [] : old?.watermark?.intents || []), ...dirty.intents])] };
            const next = { layout: 2, epoch, epochs: dirty.epochs, watermark, packs, totalBytes, entryCount, verifiedAt: old?.verifiedAt || 0, committed: old?.committed || '', sweptAt: old?.sweptAt || 0 };
            const tx = db.transaction(['sources', 'state'], 'readwrite');
            if (full) tx.objectStore('sources').clear();
            for (const [id, value] of changes) value ? tx.objectStore('sources').put(value, id) : tx.objectStore('sources').delete(id);
            tx.objectStore('state').put(next, 'snapshot');
            await P.txDone(tx);
            return next;
        } finally { db.close(); }
    }
    async function rootFor(snapshot, version) {
        const m = { format: C.FORMAT, compression: 'gzip', version: version + 1, updatedAt: Date.now(), packs: snapshot.packs, totalBytes: snapshot.totalBytes, entryCount: snapshot.entryCount };
        m.checksum = await C.hash(C.checksumSource(m)); return m;
    }
    async function sweepAll() {
        let cursor, deleted = 0;
        do {
            const reply = await post({ action: 'sweep', ...(cursor ? { cursor } : {}) });
            deleted += reply.deleted || 0; cursor = reply.cursor;
        } while (cursor);
        return deleted;
    }
    async function upload(automatic) {
        if (!window.RPHubExternal || RPHubExternal.version !== 2) throw C.fail('作者适配接口未就绪。');
        const flushed = await RPHubExternal.flush();
        if (flushed?.ok !== true) throw C.fail(flushed?.reason || '作者数据未确认保存。');
        // 图片任务最长可跑 5 分钟：生成中的图片会把 flush 拖住，明说等待原因，
        // 避免"正在自动上传"卡在 5% 的假死观感。
        if (document.querySelector('.generated-image-card.is-generating')) progress(5, '等待图片生成完成…');
        await window.RPH_MAGIC_FLUSH_IMAGES?.(); await P.flush();
        const snapshot = await buildSnapshot();
        const db = await cache();
        try {
            const localRoot = await rootFor(snapshot, 0);
            if (automatic && snapshot.committed === localRoot.checksum && Date.now() - snapshot.verifiedAt < 3600000) { await P.acknowledge(snapshot.watermark); return '本地无变化，已保存'; }
            const reply = await post({ action: 'status' });
            const remote = reply.manifest ? await C.validateManifest(reply.manifest) : null;
            let reclaimed = 0;
            if (remote?.checksum !== localRoot.checksum) {
                const known = new Set((remote?.packs || []).map(p => p.checksum));
                const pending = snapshot.packs.filter(p => !known.has(p.checksum));
                const send = async packs => {
                    let done = 0;
                    await C.pool(packs, 6, async p => {
                        const bytes = await readCache(db, 'packs', p.checksum);
                        if (!bytes || bytes.length !== p.length || await C.hash(bytes) !== p.checksum) throw C.fail('本地分片缓存损坏，请重建索引。');
                        const query = new URLSearchParams({ checksum: p.checksum, length: String(p.length), entries: String(p.entries) });
                        await request('/api/rp-sync/pack?' + query, { method: 'PUT', headers: { 'content-type': 'application/gzip' }, body: bytes });
                        progress(40 + Math.round(++done / Math.max(1, packs.length) * 40), '正在上传分片…');
                    });
                };
                progress(40, '正在上传分片…');
                await send(pending);
                let result;
                const root = await rootFor(snapshot, remote?.version || 0);
                for (let round = 0; round < 3; round++) {
                    progress(90, '正在确认云端快照…');
                    result = await post({ action: 'commit', manifest: root }, true);
                    if (result.ok) break;
                    if (!Array.isArray(result.missing) || !result.missing.length) throw C.fail(result.error || '云端状态变化，请重试。', 409);
                    const missing = new Set(result.missing);
                    await send(snapshot.packs.filter(p => missing.has(p.checksum)));
                }
                if (!result.ok) throw C.fail('云端仍缺少分片。');
                reclaimed = result.reclaimed || 0;
            }
            snapshot.committed = localRoot.checksum; snapshot.verifiedAt = Date.now();
            // 提交回收失败（reclaimed>0）或距上次清扫满一天时兜底清扫：清掉
            // 中断上传留下的孤儿分片（宽限 1 小时，正在进行的上传不受影响）。
            if (reclaimed > 0 || Date.now() - snapshot.sweptAt >= 86400000) {
                progress(95, '正在清理孤儿分片…');
                try {
                    await sweepAll();
                    snapshot.sweptAt = Date.now();
                } catch { /* 清理失败不影响上传结果，下次上传再试 */ }
            }
            const tx = db.transaction('state', 'readwrite'); tx.objectStore('state').put(snapshot, 'snapshot'); await P.txDone(tx);
            await P.acknowledge(snapshot.watermark);
            const active = new Set(snapshot.packs.map(p => p.checksum));
            const keysTx = db.transaction('packs', 'readonly'), keysRequest = keysTx.objectStore('packs').getAllKeys();
            const obsolete = (await P.txDone(keysTx, () => keysRequest.result)).filter(key => !active.has(key));
            if (obsolete.length) { const cleanup = db.transaction('packs', 'readwrite'); for (const key of obsolete) cleanup.objectStore('packs').delete(key); await P.txDone(cleanup); }
            return remote?.checksum === localRoot.checksum ? '已是最新' : '上传完成';
        } finally { db.close(); }
    }
    class Restore {
        constructor() { this.database = null; this.seen = new Set(); this.local = new Set(); this.count = 0; }
        async consume(row) {
            this.count++;
            const d = this.database;
            if (row.type === 'localStorage') {
                if (this.seen.size || d || !C.appKey(row.key) || typeof row.value !== 'string' || this.local.has(row.key)) throw C.fail('本地设置记录无效。');
                this.local.add(row.key); localStorage.setItem(row.key, row.value); return;
            }
            if (row.type === 'database') {
                if (d || this.seen.has(row.name) || !C.STORES[row.name] || !Array.isArray(row.stores)) throw C.fail('数据库头无效。');
                this.seen.add(row.name);
                const defs = row.stores;
                if (new Set(defs.map(s => s.name)).size !== defs.length || defs.some(s => !C.STORES[row.name].includes(s.name) || s.keyPath != null && typeof s.keyPath !== 'string' && (!Array.isArray(s.keyPath) || !s.keyPath.length || s.keyPath.some(key => typeof key !== 'string')))) throw C.fail('对象存储定义无效。');
                const validPath = path => path === '' || path.split('.').every(part => /^[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*$/u.test(part));
                if (defs.some(s => s.keyPath != null && (Array.isArray(s.keyPath) ? s.keyPath.some(path => !validPath(path)) || s.autoIncrement : !validPath(s.keyPath) || s.keyPath === '' && s.autoIncrement))) throw C.fail('对象存储键路径无效。');
                let db = await P.open(row.name, target => { for (const def of defs) if (!target.objectStoreNames.contains(def.name)) target.createObjectStore(def.name, { ...(def.keyPath != null ? { keyPath: def.keyPath } : {}), autoIncrement: Boolean(def.autoIncrement) }); });
                if (defs.some(def => !db.objectStoreNames.contains(def.name))) {
                    const version = db.version + 1; db.close();
                    db = await P.open(row.name, target => { for (const def of defs) if (!target.objectStoreNames.contains(def.name)) target.createObjectStore(def.name, { ...(def.keyPath != null ? { keyPath: def.keyPath } : {}), autoIncrement: Boolean(def.autoIncrement) }); }, version);
                }
                this.database = { name: row.name, db, stores: new Map(defs.map(def => [def.name, { def, keys: new Set(), finished: false, array: null, pending: [] }])) }; return;
            }
            if (row.type === 'databaseEnd') {
                if (!d || d.name !== row.name || [...d.stores.values()].some(s => !s.finished)) throw C.fail('数据库未完整结束。');
                d.db?.close(); this.database = null; return;
            }
            if (!d || row.database !== d.name || !d.stores.has(row.store)) throw C.fail('数据记录归属无效。');
            const s = d.stores.get(row.store);
            if (s.finished) throw C.fail('对象存储已结束。');
            if (row.type === 'recordArrayStart') { if (s.array) throw C.fail('数组头重复。'); s.array = { key: row.key, next: 0, values: [] }; return; }
            if (row.type === 'recordArrayItem') {
                if (!s.array || C.canonical(s.array.key) !== C.canonical(row.key) || row.index !== s.array.next++) throw C.fail('数组记录顺序无效。');
                s.array.values.push(row.value); return;
            }
            if (row.type === 'recordArrayEnd') {
                if (!s.array || row.length !== s.array.next || C.canonical(s.array.key) !== C.canonical(row.key)) throw C.fail('数组记录不完整。');
                const array = s.array; s.array = null; await this.write(s, array.key, array.values); return;
            }
            if (row.type === 'record') { if (s.array) throw C.fail('数组记录未结束。'); await this.write(s, row.key, row.value); return; }
            if (row.type !== 'storeEnd' || s.array) throw C.fail('对象存储结束标记无效。');
            await this.flush(s);
            {
                const tx = d.db.transaction(row.store, 'readwrite'), store = tx.objectStore(row.store), r = store.openKeyCursor();
                r.onsuccess = () => { const cur = r.result; if (!cur) return; if (!C.excluded(d.name, row.store, cur.key) && !s.keys.has(C.canonical(cur.key))) store.delete(cur.key); cur.continue(); };
                await P.txDone(tx);
            }
            s.finished = true;
        }
        async write(s, key, value) {
            const token = C.canonical(key);
            try { IDBKeyRange.only(key); } catch { throw C.fail('快照包含无效数据库键。'); }
            if (s.def.keyPath != null) {
                const extract = path => path === '' ? value : path.split('.').reduce((item, part) => item?.[part], value);
                const inline = Array.isArray(s.def.keyPath) ? s.def.keyPath.map(extract) : extract(s.def.keyPath);
                if (inline === undefined || C.canonical(inline) !== token) throw C.fail('记录内联键与快照键不一致。');
            }
            if (s.keys.has(token)) throw C.fail('快照包含重复键。');
            s.keys.add(token);
            if (C.excluded(this.database.name, s.def.name, key)) return;
            // 攒批写入：每 64 条记录合并一个事务，恢复大库时事务数从逐条降到几十个。
            s.pending.push(s.def.keyPath != null ? [value] : [value, key]);
            if (s.pending.length >= 64) await this.flush(s);
        }
        async flush(s) {
            if (!s.pending.length) return;
            const writes = s.pending;
            s.pending = [];
            const tx = this.database.db.transaction(s.def.name, 'readwrite'), store = tx.objectStore(s.def.name);
            for (const args of writes) store.put(...args);
            await P.txDone(tx);
        }
        async finish(expected) {
            if (this.database || this.count !== expected) throw C.fail('快照不完整。');
            for (const [key] of appEntries()) if (!this.local.has(key)) localStorage.removeItem(key);
            for (const name of await P.names()) if (!this.seen.has(name)) {
                const db = await P.open(name);
                try { for (const store of C.STORES[name]) if (db.objectStoreNames.contains(store)) { const tx = db.transaction(store, 'readwrite'), s = tx.objectStore(store), r = s.openKeyCursor(); r.onsuccess = () => { const cur = r.result; if (!cur) return; if (!C.excluded(name, store, cur.key)) s.delete(cur.key); cur.continue(); }; await P.txDone(tx); } }
                finally { db.close(); }
            }
        }
        abort() { if (this.database) { for (const s of this.database.stores.values()) s.pending = []; this.database.db?.close(); } }
    }
    async function parse(packs, get, consumer, expected, onPack) {
        let fragments = [], size = 0, lastBucket;
        const decoder = new TextDecoder('utf-8', { fatal: true });
        try {
            for (const p of packs) {
                if (lastBucket !== p.bucket && size) throw C.fail('跨桶记录未结束。');
                lastBucket = p.bucket;
                const raw = await get(p);
                if (onPack) await onPack(p, raw);
                let count = 0;
                for (let offset = 0; offset < raw.length;) {
                    const end = raw.indexOf(10, offset), piece = raw.subarray(offset, end < 0 ? raw.length : end);
                    size += piece.length; fragments.push(piece);
                    if (size > C.LIMIT.object) throw C.fail('单条恢复数据过大。');
                    if (end < 0) break;
                    // 单片段行直接复用零拷贝视图，跨包行才拼接。
                    const bytes = fragments.length === 1 ? fragments[0] : (() => { const b = new Uint8Array(size); let pos = 0; for (const part of fragments) { b.set(part, pos); pos += part.length; } return b; })();
                    const row = JSON.parse(decoder.decode(bytes));
                    await consumer.consume(row);
                    fragments = []; size = 0; count++; offset = end + 1;
                }
                if (count !== p.entries) throw C.fail('分片记录数不符。');
                await pause();
            }
            if (size || fragments.length) throw C.fail('恢复记录未完整结束。');
            await consumer.finish(expected);
        } catch (e) { consumer.abort(); throw e; }
    }
    async function candidateSourceIds() {
        const ids = ['localStorage'];
        for (const dbName of Object.keys(C.STORES)) {
            ids.push('header:' + dbName, 'end:' + dbName);
            for (const store of C.STORES[dbName]) {
                ids.push('footer:' + dbName + '/' + store);
                for (let bucket = 0; bucket < 64; bucket++) ids.push('bucket:' + dbName + '/' + store + '/' + bucket);
            }
        }
        return ids;
    }
    // 源 id → buildSnapshot 的 order 字符串（必须与 buildSnapshot 里的拼接规则逐字一致）。
    function sourceOrder(id) {
        if (id === 'localStorage') return '0';
        const cut = id.indexOf(':');
        const kind = id.slice(0, cut), rest = id.slice(cut + 1);
        const dbNames = Object.keys(C.STORES);
        if (kind === 'end') return '1:' + dbNames.indexOf(rest) + ':2';
        const [dbName, store, bucket] = rest.split('/');
        const dbIndex = dbNames.indexOf(dbName);
        if (kind === 'header') return '1:' + dbIndex + ':0';
        const storeIndex = C.STORES[dbName].indexOf(store);
        if (kind === 'footer') return '1:' + dbIndex + ':1:' + storeIndex + ':2';
        return '1:' + dbIndex + ':1:' + storeIndex + ':1:' + String(Number(bucket)).padStart(2, '0');
    }
    // 恢复完成后从根清单重建 sources 缓存：分片的 bucket 字段是 'source:' + sha256(源 id)，
    // 枚举全部候选源 id 反查即可精确还原 id 与 order；rawHashes 复用应用阶段算出的原始内容摘要。
    // 这样首轮自动上传走增量比较（零重压零请求），而不是把整库重新 canonical + gzip 一遍。
    // 任何一步对不上（未知源/同桶分片不连续/缺摘要）返回 null，调用方回退旧的清空行为。
    async function rebuildSources(root, rawHashes) {
        const idByBucket = new Map();
        for (const id of await candidateSourceIds()) idByBucket.set('source:' + await C.hash(id), id);
        const groups = new Map();
        let lastBucket = null;
        for (const p of root.packs) {
            if (p.bucket !== lastBucket) {
                if (groups.has(p.bucket)) return null;
                const id = idByBucket.get(p.bucket);
                if (!id) return null;
                groups.set(p.bucket, { id, order: sourceOrder(id), packs: [], rawHashes: [] });
                lastBucket = p.bucket;
            }
            const group = groups.get(p.bucket);
            const rawHash = rawHashes.get(p.checksum);
            if (!rawHash) return null;
            group.packs.push(p);
            group.rawHashes.push(rawHash);
        }
        return groups;
    }
    async function download() {
        const reply = await post({ action: 'status' });
        if (!reply.manifest) return '云端没有数据';
        const root = await C.validateManifest(reply.manifest), db = await cache();
        try {
            let completed = 0;
            await C.pool(root.packs, 6, async p => {
                let bytes = await readCache(db, 'packs', p.checksum);
                if (!bytes || bytes.length !== p.length || await C.hash(bytes) !== p.checksum) {
                    bytes = await C.bounded(await request('/api/rp-sync/pack?c=' + p.checksum, { timeoutMs: 600000 }), C.LIMIT.pack);
                    if (bytes.length !== p.length || await C.hash(bytes) !== p.checksum) throw C.fail('下载分片校验失败。');
                    const tx = db.transaction('packs', 'readwrite'); tx.objectStore('packs').put(bytes, p.checksum); await P.txDone(tx);
                }
                progress(10 + ++completed / root.packs.length * 50, '正在下载并校验…');
            });
            const get = async p => C.compress(await readCache(db, 'packs', p.checksum), true);
            // 一遍语义：下载阶段已完成全部分片 sha256 校验，结构/记录问题在应用中途
            // 爆出后直接重试即可（云端无损、重试只走本地缓存），不再预跑一遍全量
            // validateOnly 白费一遍解压+解析。冻结标记 + 写屏障仍防其他标签页并发写。
            const epoch = crypto.randomUUID();
            localStorage.setItem(K.active, epoch); localStorage.setItem(K.restoreEpoch, epoch);
            await P.flush();
            for (const name of await P.names()) {
                const app = await P.open(name);
                try { const stores = C.STORES[name].filter(s => app.objectStoreNames.contains(s)); if (stores.length) { const tx = app.transaction(stores, 'readwrite'); tx.objectStore(stores[0]).get('__barrier__'); await P.txDone(tx); } }
                finally { app.close(); }
            }
            const mark = await P.dirty();
            const rawHashes = new Map();
            const applyTotal = Math.max(1, root.packs.length);
            let applied = 0;
            progress(55, '正在应用云端数据…');
            await parse(root.packs, get, new Restore(), root.entryCount, async (p, raw) => {
                rawHashes.set(p.checksum, await C.hash(raw));
                progress(55 + Math.round(++applied / applyTotal * 40), '正在应用云端数据…');
            });
            await P.acknowledge(mark);
            // 恢复后本地与云端一致：重建 sources 缓存 + 预写 committed 记忆，
            // 首轮自动保存零请求且不重压（增量比较直接命中旧分片）。
            const after = await P.dirty();
            const rebuilt = await rebuildSources(root, rawHashes);
            const tx = db.transaction(['sources', 'state', 'packs'], 'readwrite');
            tx.objectStore('sources').clear();
            if (rebuilt) for (const group of rebuilt.values()) tx.objectStore('sources').put({ packs: group.packs, rawHashes: group.rawHashes, order: group.order }, group.id);
            tx.objectStore('state').put({
                layout: 2,
                epoch: localStorage.getItem(K.epoch),
                epochs: rebuilt ? after.epochs : {},
                watermark: rebuilt ? { databases: after.databases, intents: [] } : { databases: {}, intents: [] },
                packs: rebuilt ? root.packs : [],
                totalBytes: rebuilt ? root.totalBytes : 0,
                entryCount: rebuilt ? root.entryCount : 0,
                verifiedAt: Date.now(),
                committed: root.checksum,
                sweptAt: 0
            }, 'snapshot');
            const packStore = tx.objectStore('packs');
            const activePacks = new Set(root.packs.map(p => p.checksum));
            const packCursor = packStore.openKeyCursor();
            packCursor.onsuccess = () => {
                const cur = packCursor.result;
                if (!cur) return;
                if (!activePacks.has(cur.key)) packStore.delete(cur.key);
                cur.continue();
            };
            await P.txDone(tx);
            localStorage.removeItem(K.active);
            return '恢复完成';
        } finally { db.close(); }
    }
    function lastResult(ok) {
        localStorage.setItem('rp_hub_sync_last_result_v1', JSON.stringify({ at: Date.now(), ok }));
        renderLastSync();
    }
    async function operate(kind, automatic = false) {
        if (running) return running;
        ui.busy = true; ui.automatic = automatic;
        setActionsDisabled(true);
        if (modalRoot) modalRoot.classList.add('is-busy');
        progress(5, automatic ? '正在自动上传…' : '准备中…');
        if (modalRoot) modalRoot.classList.remove('is-error');
        running = (async () => {
            try {
                if (preparing) await preparing;
                const result = await exclusive(async () => kind === 'pull' ? download() : kind === 'rebuild' ? (await buildSnapshot(true), '本地索引已重建') : upload(automatic));
                lastAutoSaveError = '';
                progress(100, result); lastResult(true);
                if (kind === 'pull') location.replace('/');
            } catch (e) {
                if (automatic) lastAutoSaveError = e.message;
                progress(ui.progress, e.message); lastResult(false);
                if (modalRoot) modalRoot.classList.add('is-error');
                // 缓存损坏类错误亮出"重建本地索引"作为恢复入口。
                if (rebuildButton && /重建/.test(e.message)) rebuildButton.style.display = '';
                if (e.status === 401) { if (P.restorePage) openAccessGate('恢复需要访问密码。'); else openPasswordModal(); }
                throw e;
            } finally {
                running = null; ui.busy = false; setActionsDisabled(false);
                progress(ui.progress, ui.text); remaining = minutes() * 60000;
                syncAutoSaveUi();
            }
        })();
        return running;
    }

    /* ================= UI 层：v2 视觉体系（rp-sync-modal BEM + 全屏锁页） ================= */

    const enabled = () => localStorage.getItem('rp_hub_sync_auto_save_enabled_v1') === '1';
    const minutes = () => Math.max(1, Math.min(1440, Number(localStorage.getItem('rp_hub_sync_auto_save_minutes_v1')) || 5));
    let lastAutoSaveError = '';

    function schedulePrepare(delay = 8000) {
        clearTimeout(prepareTimer);
        if (P.restorePage) return;
        prepareTimer = setTimeout(() => { if (!running && document.visibilityState !== 'hidden') prepare().catch(e => progress(0, '后台准备：' + e.message)); }, delay);
    }
    function autoTick() {
        clearTimeout(autoTimer);
        const now = performance.now(), elapsed = now - lastActive;
        if (document.visibilityState !== 'hidden' && elapsed < 35000 && !running) remaining -= elapsed;
        lastActive = now;
        if (enabled() && remaining <= 0 && document.visibilityState !== 'hidden' && !running) operate('push', true).catch(() => {});
        syncAutoSaveUi();
        autoTimer = setTimeout(autoTick, 30000);
    }

    const SYNC_STYLE_TEXT = `
.rp-sync-modal {
  --rps-canvas:#f7f7f9;
  --rps-surface:#ffffff;
  --rps-surface-2:#f0f0f4;
  --rps-field:#ffffff;
  --rps-border:#e4e4ea;
  --rps-border-soft:#f0f0f4;
  --rps-border-strong:#ceced7;
  --rps-text:#1b1b23;
  --rps-text-2:#565667;
  --rps-text-3:#737384;
  --rps-text-4:#9d9dab;
  --rps-accent:#5a6ff0;
  --rps-accent-2:#4659e2;
  --rps-accent-3:#3a49c7;
  --rps-accent-soft:#f1f4ff;
  --rps-accent-edge:#cbd5fe;
  --rps-accent-text:#4659e2;
  --rps-teal:#7cc2b5;
  --rps-danger:#b9222a;
  --rps-danger-soft:#fef2f2;
  --rps-danger-border:#f9a7ab;
  --rps-green:#2f9e61;
  --rps-green-soft:#effaf4;
  --rps-overlay:rgba(17,17,28,.38);
  --rps-panel:#ffffff;
  --rps-panel-border:#e4e4ea;
  --rps-shadow-1:0 1px 2px rgba(22,22,44,.04), 0 2px 8px -2px rgba(22,22,44,.06);
  --rps-shadow-2:0 2px 4px -1px rgba(22,22,44,.05), 0 12px 28px -10px rgba(22,22,44,.16);
  --rps-shadow-panel:0 4px 10px -2px rgba(22,22,44,.06), 0 28px 64px -18px rgba(22,22,44,.26);
  --rps-shadow-accent:0 8px 20px -8px rgba(70,89,226,.55);
  --rps-ring:0 0 0 3px rgba(90,111,240,.22);
  --rps-font-sans:"Inter","PingFang SC","HarmonyOS Sans SC","MiSans","OPPO Sans","Alibaba PuHuiTi 3.0","Noto Sans SC","Source Han Sans SC","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;
  --rps-font-serif:"Lora","Noto Serif SC","Source Han Serif SC","Songti SC",STSong,Georgia,"Times New Roman",serif;
  --rps-ease-out:cubic-bezier(.22,1,.36,1);
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: none;
  color: var(--rps-text);
  font-family: var(--rps-font-sans);
  -webkit-font-smoothing: antialiased;
}
:root[data-app-theme="dark"] .rp-sync-modal {
  --rps-canvas:#16161a;
  --rps-surface:#232329;
  --rps-surface-2:#2d2d34;
  --rps-field:#232329;
  --rps-border:#3d3d47;
  --rps-border-soft:#2d2d34;
  --rps-border-strong:#545461;
  --rps-text:#f6f6f9;
  --rps-text-2:#c8c8d2;
  --rps-text-3:#acacb9;
  --rps-text-4:#90909e;
  --rps-accent:#6a7cf0;
  --rps-accent-2:#5f71ea;
  --rps-accent-3:#8495f7;
  --rps-accent-soft:#212646;
  --rps-accent-edge:#344374;
  --rps-accent-text:#93a2fa;
  --rps-teal:#5e9f94;
  --rps-danger:#ff9196;
  --rps-danger-soft:#361c20;
  --rps-danger-border:#58282e;
  --rps-green:#6ccf98;
  --rps-green-soft:#182c22;
  --rps-overlay:rgba(6,6,10,.56);
  --rps-panel:#232329;
  --rps-panel-border:#3d3d47;
  --rps-shadow-1:0 1px 2px rgba(0,0,0,.3), 0 2px 8px -2px rgba(0,0,0,.3);
  --rps-shadow-2:0 2px 4px -1px rgba(0,0,0,.3), 0 14px 32px -10px rgba(0,0,0,.5);
  --rps-shadow-panel:0 4px 10px -2px rgba(0,0,0,.35), 0 30px 70px -18px rgba(0,0,0,.7);
  --rps-shadow-accent:0 8px 22px -8px rgba(95,113,234,.6);
  --rps-ring:0 0 0 3px rgba(106,124,240,.3);
}
@media (prefers-color-scheme: dark) {
  html:not([data-app-theme]) .rp-sync-modal {
  --rps-canvas:#16161a;
  --rps-surface:#232329;
  --rps-surface-2:#2d2d34;
  --rps-field:#232329;
  --rps-border:#3d3d47;
  --rps-border-soft:#2d2d34;
  --rps-border-strong:#545461;
  --rps-text:#f6f6f9;
  --rps-text-2:#c8c8d2;
  --rps-text-3:#acacb9;
  --rps-text-4:#90909e;
  --rps-accent:#6a7cf0;
  --rps-accent-2:#5f71ea;
  --rps-accent-3:#8495f7;
  --rps-accent-soft:#212646;
  --rps-accent-edge:#344374;
  --rps-accent-text:#93a2fa;
  --rps-teal:#5e9f94;
  --rps-danger:#ff9196;
  --rps-danger-soft:#361c20;
  --rps-danger-border:#58282e;
  --rps-green:#6ccf98;
  --rps-green-soft:#182c22;
  --rps-overlay:rgba(6,6,10,.56);
  --rps-panel:#232329;
  --rps-panel-border:#3d3d47;
  --rps-shadow-1:0 1px 2px rgba(0,0,0,.3), 0 2px 8px -2px rgba(0,0,0,.3);
  --rps-shadow-2:0 2px 4px -1px rgba(0,0,0,.3), 0 14px 32px -10px rgba(0,0,0,.5);
  --rps-shadow-panel:0 4px 10px -2px rgba(0,0,0,.35), 0 30px 70px -18px rgba(0,0,0,.7);
  --rps-shadow-accent:0 8px 22px -8px rgba(95,113,234,.6);
  --rps-ring:0 0 0 3px rgba(106,124,240,.3);
  }
}

.rp-sync-modal *,
.rp-sync-modal *::before,
.rp-sync-modal *::after {
  box-sizing: border-box;
}

.rp-sync-modal.is-open {
  display: block;
}

.rp-sync-modal__backdrop {
  position: absolute;
  inset: 0;
  background: var(--rps-overlay);
  -webkit-backdrop-filter: blur(6px) saturate(120%);
  backdrop-filter: blur(6px) saturate(120%);
}

.rp-sync-modal__panel {
  position: absolute;
  left: 50%;
  top: 50%;
  width: min(92vw, 440px);
  max-height: min(86vh, 660px);
  overflow-y: auto;
  transform: translate(-50%, -50%);
  border: 1px solid var(--rps-panel-border);
  border-radius: 20px;
  background: linear-gradient(180deg, rgba(90, 111, 240, .06), transparent 72px), var(--rps-panel);
  box-shadow: var(--rps-shadow-panel);
  padding: 22px;
  color: var(--rps-text);
  animation: rp-sync-panel-in .26s var(--rps-ease-out);
}
@keyframes rp-sync-panel-in {
  from { opacity: 0; transform: translate(-50%, -48%) scale(.985); }
}

.rp-sync-modal__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 16px;
}

.rp-sync-modal__eyebrow {
  margin-bottom: 3px;
  color: var(--rps-accent-text);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: .02em;
}

.rp-sync-modal__title {
  margin: 0;
  color: var(--rps-text);
  font-family: var(--rps-font-serif);
  font-size: 22px;
  line-height: 1.25;
  font-weight: 600;
  letter-spacing: .01em;
}

.rp-sync-modal__title-main {
  display: block;
  color: var(--rps-text);
  font-family: var(--rps-font-serif);
  font-size: 22px;
  line-height: 1.25;
  font-weight: 600;
  letter-spacing: .01em;
}

.rp-sync-modal__close {
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  border: 1px solid var(--rps-border);
  border-radius: 999px;
  background: var(--rps-surface);
  color: var(--rps-text-3);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
  transition: background-color .2s ease, border-color .2s ease, color .2s ease;
}
.rp-sync-modal__close:hover {
  border-color: var(--rps-border-strong);
  background: var(--rps-surface-2);
  color: var(--rps-text);
}
.rp-sync-modal__close:focus-visible {
  outline: 2px solid var(--rps-accent);
  outline-offset: 2px;
}

.rp-sync-modal--restore .rp-sync-modal__panel {
  width: min(88vw, 360px);
  max-height: none;
  overflow: visible;
  border-radius: 20px;
  padding: 26px 24px;
}
.rp-sync-modal--restore .rp-sync-modal__title-main,
.rp-sync-modal--restore .rp-sync-modal__status {
  text-align: center;
}

.rp-sync-modal--notice .rp-sync-modal__panel {
  width: min(86vw, 340px);
  text-align: center;
}
.rp-sync-modal--notice .rp-sync-modal__actions {
  justify-content: center;
}

.rp-sync-restore-actions {
  display: none;
  justify-content: center;
  gap: 8px;
  margin-top: 16px;
}
.rp-sync-modal--restore.is-error .rp-sync-restore-actions {
  display: flex;
}

.rp-sync-modal.is-error .rp-sync-modal__status,
.rp-sync-modal.is-error .rp-sync-progress__value {
  color: var(--rps-danger);
}
.rp-sync-modal.is-error .rp-sync-progress__bar {
  background: var(--rps-danger);
}

.rp-sync-main-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.rp-sync-action-button[data-action="rebuild"] {
  grid-column: 1 / -1;
}

.rp-sync-modal__hint {
  margin: 12px 0 0;
  text-align: center;
  color: var(--rps-text-3);
  font-size: 12px;
  line-height: 1.55;
}

.rp-sync-auto-save {
  margin-top: 16px;
  padding: 13px;
  border: 1px solid var(--rps-border);
  border-radius: 14px;
  background: var(--rps-surface-2);
}
.rp-sync-auto-save__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.rp-sync-auto-save__toggle,
.rp-sync-auto-save__interval {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--rps-text-2);
  font-size: 12.5px;
  font-weight: 600;
}
.rp-sync-auto-save__toggle input {
  width: 16px;
  height: 16px;
  margin: 0;
  accent-color: var(--rps-accent);
}
.rp-sync-auto-save__interval input {
  width: 72px;
  border: 1px solid var(--rps-border);
  border-radius: 8px;
  background: var(--rps-field);
  color: var(--rps-text);
  font: inherit;
  padding: 7px 8px;
  outline: none;
  transition: border-color .2s ease, box-shadow .2s ease;
}
.rp-sync-auto-save__interval input:focus {
  border-color: var(--rps-accent);
  box-shadow: var(--rps-ring);
}
.rp-sync-auto-save__interval input[aria-invalid="true"] {
  border-color: var(--rps-danger);
  box-shadow: 0 0 0 3px rgba(220, 38, 38, .12);
}
.rp-sync-auto-save__status {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 18px;
  margin: 8px 0 0;
  color: var(--rps-text-3);
  font-size: 12px;
  line-height: 1.5;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.rp-sync-auto-save__footer {
  display: flex;
  align-items: baseline;
  gap: 12px;
}
.rp-sync-last-sync {
  flex: 0 0 auto;
  margin: 8px 0 0;
  padding-left: 12px;
  color: var(--rps-text-3);
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  white-space: nowrap;
}
.rp-sync-last-sync.is-ok { color: var(--rps-green); }
.rp-sync-last-sync.is-fail { color: var(--rps-danger); }

.rp-sync-action-button {
  min-width: 0;
  height: 44px;
  border: 1px solid var(--rps-border);
  border-radius: 12px;
  background: var(--rps-surface);
  color: var(--rps-text-2);
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: var(--rps-shadow-1);
  transition: border-color .2s ease, background-color .2s ease, color .2s ease, box-shadow .2s ease, transform .2s var(--rps-ease-out);
}
.rp-sync-action-button:hover {
  border-color: var(--rps-accent-edge);
  background: var(--rps-accent-soft);
  color: var(--rps-accent-text);
}
.rp-sync-action-button:active { transform: scale(.98); }
.rp-sync-action-button:focus-visible {
  outline: 2px solid var(--rps-accent);
  outline-offset: 2px;
}
.rp-sync-action-button.is-primary {
  border-color: transparent;
  background: linear-gradient(180deg, var(--rps-accent), var(--rps-accent-2));
  color: #fff;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18), var(--rps-shadow-accent);
}
.rp-sync-action-button.is-primary:hover {
  border-color: transparent;
  background: linear-gradient(180deg, var(--rps-accent-2), var(--rps-accent-3));
  color: #fff;
}
.rp-sync-action-button:disabled,
.rp-sync-modal__button:disabled {
  opacity: .62;
  cursor: wait;
}

/* 进度区只在操作进行后出现：空闲面板不摆一个无意义的 0%。 */
.rp-sync-modal:not(.is-busy) .rp-sync-progress,
.rp-sync-modal:not(.is-busy) .rp-sync-progress__value {
  display: none;
}
.rp-sync-modal__status {
  min-height: 22px;
  margin: 16px 0 10px;
  color: var(--rps-text-2);
  font-size: 13px;
  line-height: 1.55;
}
.rp-sync-progress {
  width: 100%;
  height: 6px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--rps-surface-2);
}
.rp-sync-progress__bar {
  width: 0;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, var(--rps-accent), var(--rps-teal));
  transition: width .28s ease;
}
.rp-sync-progress__value {
  margin-top: 6px;
  text-align: right;
  color: var(--rps-accent-text);
  font-size: 12px;
  font-weight: 600;
}
.rp-sync-modal__intro {
  margin: 0 0 10px;
  color: var(--rps-text-2);
  font-size: 13px;
  line-height: 1.6;
}
.rp-sync-password-field {
  display: grid;
  gap: 7px;
  margin-top: 14px;
  color: var(--rps-text-2);
  font-size: 12.5px;
  font-weight: 600;
}
.rp-sync-password-field input {
  width: 100%;
  border: 1px solid var(--rps-border);
  border-radius: 12px;
  background: var(--rps-field);
  color: var(--rps-text);
  font-size: 15px;
  line-height: 1.4;
  padding: 11px 12px;
  outline: none;
  transition: border-color .2s ease, box-shadow .2s ease;
}
.rp-sync-password-field input:focus {
  border-color: var(--rps-accent);
  box-shadow: var(--rps-ring);
}
.rp-sync-password-status {
  min-height: 20px;
  margin: 10px 0 0;
  color: var(--rps-text-2);
  font-size: 13px;
  line-height: 1.5;
}
.rp-sync-modal__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}
.rp-sync-modal__button {
  min-width: 78px;
  border: 1px solid var(--rps-border);
  border-radius: 10px;
  background: var(--rps-surface);
  color: var(--rps-text-2);
  font-size: 13px;
  font-weight: 600;
  padding: 9px 14px;
  cursor: pointer;
  transition: border-color .2s ease, background-color .2s ease, color .2s ease, box-shadow .2s ease, transform .2s var(--rps-ease-out);
}
.rp-sync-modal__button:hover {
  border-color: var(--rps-accent-edge);
  background: var(--rps-accent-soft);
  color: var(--rps-accent-text);
}
.rp-sync-modal__button:active { transform: scale(.98); }
.rp-sync-modal__button:focus-visible {
  outline: 2px solid var(--rps-accent);
  outline-offset: 2px;
}
.rp-sync-modal__button.is-primary {
  border-color: transparent;
  background: linear-gradient(180deg, var(--rps-accent), var(--rps-accent-2));
  color: #fff;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18), var(--rps-shadow-accent);
}
.rp-sync-modal__button.is-primary:hover {
  border-color: transparent;
  background: linear-gradient(180deg, var(--rps-accent-2), var(--rps-accent-3));
  color: #fff;
}

@media (max-width: 640px) {
  .rp-sync-modal__panel {
    left: 0;
    right: 0;
    bottom: 0;
    top: auto;
    width: 100%;
    max-height: min(82vh, 640px);
    transform: none;
    border-right: 0;
    border-bottom: 0;
    border-left: 0;
    border-radius: 20px 20px 0 0;
    padding: 18px 18px max(18px, env(safe-area-inset-bottom));
    animation-name: rp-sync-sheet-in;
  }
  @keyframes rp-sync-sheet-in {
    from { opacity: 0; transform: translateY(16px); }
  }
  .rp-sync-modal__header { margin-bottom: 14px; }
  .rp-sync-modal__title,
  .rp-sync-modal__title-main { font-size: 19px; }
  .rp-sync-main-actions { gap: 8px; }
  .rp-sync-auto-save__row { flex-wrap: wrap; row-gap: 10px; }
  .rp-sync-auto-save__interval { margin-left: auto; }
  .rp-sync-auto-save__footer { flex-wrap: wrap; row-gap: 2px; }
  .rp-sync-action-button { height: 42px; font-size: 13.5px; }
  .rp-sync-modal--restore .rp-sync-modal__panel {
    left: 50%;
    right: auto;
    bottom: auto;
    top: 50%;
    width: min(88vw, 360px);
    transform: translate(-50%, -50%);
    border: 1px solid var(--rps-panel-border);
    border-radius: 18px;
    padding: 26px 22px;
    animation-name: rp-sync-panel-in;
  }
}
@media (prefers-reduced-motion: reduce) {
  .rp-sync-modal__panel,
  .rp-sync-modal__backdrop { animation: none; transition: none; }
  .rp-sync-action-button,
  .rp-sync-modal__button,
  .rp-sync-modal__close { transition: none; }
}
`;
    const LOCK_STYLE_TEXT = `
.rp-sync-lock {
  --rps-canvas:#f7f7f9;
  --rps-surface:#ffffff;
  --rps-surface-2:#f0f0f4;
  --rps-field:#ffffff;
  --rps-border:#e4e4ea;
  --rps-border-soft:#f0f0f4;
  --rps-border-strong:#ceced7;
  --rps-text:#1b1b23;
  --rps-text-2:#565667;
  --rps-text-3:#737384;
  --rps-text-4:#9d9dab;
  --rps-accent:#5a6ff0;
  --rps-accent-2:#4659e2;
  --rps-accent-3:#3a49c7;
  --rps-accent-soft:#f1f4ff;
  --rps-accent-edge:#cbd5fe;
  --rps-accent-text:#4659e2;
  --rps-teal:#7cc2b5;
  --rps-danger:#b9222a;
  --rps-danger-soft:#fef2f2;
  --rps-danger-border:#f9a7ab;
  --rps-green:#2f9e61;
  --rps-green-soft:#effaf4;
  --rps-overlay:rgba(17,17,28,.38);
  --rps-panel:#ffffff;
  --rps-panel-border:#e4e4ea;
  --rps-shadow-1:0 1px 2px rgba(22,22,44,.04), 0 2px 8px -2px rgba(22,22,44,.06);
  --rps-shadow-2:0 2px 4px -1px rgba(22,22,44,.05), 0 12px 28px -10px rgba(22,22,44,.16);
  --rps-shadow-panel:0 4px 10px -2px rgba(22,22,44,.06), 0 28px 64px -18px rgba(22,22,44,.26);
  --rps-shadow-accent:0 8px 20px -8px rgba(70,89,226,.55);
  --rps-ring:0 0 0 3px rgba(90,111,240,.22);
  --rps-font-sans:"Inter","PingFang SC","HarmonyOS Sans SC","MiSans","OPPO Sans","Alibaba PuHuiTi 3.0","Noto Sans SC","Source Han Sans SC","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;
  --rps-font-serif:"Lora","Noto Serif SC","Source Han Serif SC","Songti SC",STSong,Georgia,"Times New Roman",serif;
  --rps-ease-out:cubic-bezier(.22,1,.36,1);
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  overflow: hidden;
  color: var(--rps-text);
  font-family: var(--rps-font-sans);
  -webkit-font-smoothing: antialiased;
  background:
    radial-gradient(60rem 42rem at 10% -12%, rgba(203, 213, 254, .5), transparent 62%),
    radial-gradient(50rem 36rem at 100% 108%, rgba(124, 194, 181, .18), transparent 58%),
    var(--rps-canvas);
  opacity: 1;
  transition: opacity .26s ease;
}
:root[data-app-theme="dark"] .rp-sync-lock {
  --rps-canvas:#16161a;
  --rps-surface:#232329;
  --rps-surface-2:#2d2d34;
  --rps-field:#232329;
  --rps-border:#3d3d47;
  --rps-border-soft:#2d2d34;
  --rps-border-strong:#545461;
  --rps-text:#f6f6f9;
  --rps-text-2:#c8c8d2;
  --rps-text-3:#acacb9;
  --rps-text-4:#90909e;
  --rps-accent:#6a7cf0;
  --rps-accent-2:#5f71ea;
  --rps-accent-3:#8495f7;
  --rps-accent-soft:#212646;
  --rps-accent-edge:#344374;
  --rps-accent-text:#93a2fa;
  --rps-teal:#5e9f94;
  --rps-danger:#ff9196;
  --rps-danger-soft:#361c20;
  --rps-danger-border:#58282e;
  --rps-green:#6ccf98;
  --rps-green-soft:#182c22;
  --rps-overlay:rgba(6,6,10,.56);
  --rps-panel:#232329;
  --rps-panel-border:#3d3d47;
  --rps-shadow-1:0 1px 2px rgba(0,0,0,.3), 0 2px 8px -2px rgba(0,0,0,.3);
  --rps-shadow-2:0 2px 4px -1px rgba(0,0,0,.3), 0 14px 32px -10px rgba(0,0,0,.5);
  --rps-shadow-panel:0 4px 10px -2px rgba(0,0,0,.35), 0 30px 70px -18px rgba(0,0,0,.7);
  --rps-shadow-accent:0 8px 22px -8px rgba(95,113,234,.6);
  --rps-ring:0 0 0 3px rgba(106,124,240,.3);
}
@media (prefers-color-scheme: dark) {
  html:not([data-app-theme]) .rp-sync-lock {
  --rps-canvas:#16161a;
  --rps-surface:#232329;
  --rps-surface-2:#2d2d34;
  --rps-field:#232329;
  --rps-border:#3d3d47;
  --rps-border-soft:#2d2d34;
  --rps-border-strong:#545461;
  --rps-text:#f6f6f9;
  --rps-text-2:#c8c8d2;
  --rps-text-3:#acacb9;
  --rps-text-4:#90909e;
  --rps-accent:#6a7cf0;
  --rps-accent-2:#5f71ea;
  --rps-accent-3:#8495f7;
  --rps-accent-soft:#212646;
  --rps-accent-edge:#344374;
  --rps-accent-text:#93a2fa;
  --rps-teal:#5e9f94;
  --rps-danger:#ff9196;
  --rps-danger-soft:#361c20;
  --rps-danger-border:#58282e;
  --rps-green:#6ccf98;
  --rps-green-soft:#182c22;
  --rps-overlay:rgba(6,6,10,.56);
  --rps-panel:#232329;
  --rps-panel-border:#3d3d47;
  --rps-shadow-1:0 1px 2px rgba(0,0,0,.3), 0 2px 8px -2px rgba(0,0,0,.3);
  --rps-shadow-2:0 2px 4px -1px rgba(0,0,0,.3), 0 14px 32px -10px rgba(0,0,0,.5);
  --rps-shadow-panel:0 4px 10px -2px rgba(0,0,0,.35), 0 30px 70px -18px rgba(0,0,0,.7);
  --rps-shadow-accent:0 8px 22px -8px rgba(95,113,234,.6);
  --rps-ring:0 0 0 3px rgba(106,124,240,.3);
  }
}
.rp-sync-lock::before {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  opacity: .035;
  mix-blend-mode: multiply;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.55'/%3E%3C/svg%3E");
}
:root[data-app-theme="dark"] .rp-sync-lock::before { opacity: .05; mix-blend-mode: soft-light; }
@media (prefers-color-scheme: dark) {
  html:not([data-app-theme]) .rp-sync-lock::before { opacity: .05; mix-blend-mode: soft-light; }
}
.rp-sync-lock.is-leaving { opacity: 0; pointer-events: none; }
.rp-sync-lock__card {
  position: relative;
  z-index: 1;
  width: min(100%, 400px);
  overflow: hidden;
  border: 1px solid var(--rps-panel-border);
  border-radius: 20px;
  background: var(--rps-panel);
  box-shadow: var(--rps-shadow-panel);
  padding: 34px 30px 24px;
  color: var(--rps-text);
  animation: rp-sync-lock-in .38s var(--rps-ease-out);
}
.rp-sync-lock__card::before {
  content: "";
  position: absolute;
  inset: 0 0 auto 0;
  height: 2px;
  background: linear-gradient(90deg, var(--rps-accent), var(--rps-teal));
}
.rp-sync-lock.is-leaving .rp-sync-lock__card {
  transform: translateY(8px) scale(.98);
  transition: transform .26s ease;
}
@keyframes rp-sync-lock-in {
  from { opacity: 0; transform: translateY(14px) scale(.97); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.rp-sync-lock.is-error .rp-sync-lock__card { animation: rp-sync-lock-shake .38s ease; }
@keyframes rp-sync-lock-shake {
  0%, 100% { transform: translateX(0); }
  20% { transform: translateX(-7px); }
  40% { transform: translateX(6px); }
  60% { transform: translateX(-4px); }
  80% { transform: translateX(3px); }
}
.rp-sync-lock__card,
.rp-sync-lock__card * { box-sizing: border-box; }
.rp-sync-lock__badge {
  width: 48px;
  height: 48px;
  margin: 0 auto 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 14px;
  background: linear-gradient(150deg, var(--rps-accent), var(--rps-accent-2));
  box-shadow: var(--rps-shadow-accent), inset 0 1px 0 rgba(255, 255, 255, .25);
}
.rp-sync-lock__badge svg { width: 23px; height: 23px; display: block; }
.rp-sync-lock__brand {
  margin: 0 0 6px;
  text-align: center;
  color: var(--rps-text-4);
  font-family: var(--rps-font-serif);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: .06em;
}
.rp-sync-lock__title {
  margin: 0 0 8px;
  text-align: center;
  color: var(--rps-text);
  font-family: var(--rps-font-serif);
  font-size: 24px;
  line-height: 1.25;
  font-weight: 600;
  letter-spacing: .01em;
}
.rp-sync-lock__intro {
  margin: 0 auto 20px;
  max-width: 280px;
  text-align: center;
  color: var(--rps-text-2);
  font-size: 13px;
  line-height: 1.65;
}
.rp-sync-lock__intro:empty { display: none; }
.rp-sync-lock__label {
  display: block;
  margin: 0 0 6px;
  color: var(--rps-text-2);
  font-size: 12.5px;
  font-weight: 600;
}
.rp-sync-lock__field { position: relative; display: block; }
.rp-sync-lock__field input {
  width: 100%;
  height: 48px;
  border: 1px solid var(--rps-border);
  border-radius: 12px;
  background: var(--rps-field);
  color: var(--rps-text);
  font-size: 15px;
  line-height: 1.4;
  padding: 0 46px 0 14px;
  outline: none;
  transition: border-color .2s ease, box-shadow .2s ease, background-color .2s ease;
}
.rp-sync-lock__field input:hover { border-color: var(--rps-border-strong); }
.rp-sync-lock__field input:focus {
  border-color: var(--rps-accent);
  box-shadow: var(--rps-ring);
}
.rp-sync-lock__field input::placeholder { color: var(--rps-text-4); }
.rp-sync-lock__toggle {
  position: absolute;
  top: 50%;
  right: 8px;
  transform: translateY(-50%);
  width: 34px;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--rps-text-4);
  cursor: pointer;
  transition: color .2s ease, background-color .2s ease;
}
.rp-sync-lock__toggle:hover {
  color: var(--rps-accent-text);
  background: var(--rps-accent-soft);
}
.rp-sync-lock__toggle:focus-visible {
  outline: 2px solid var(--rps-accent);
  outline-offset: 1px;
}
.rp-sync-lock__toggle svg { width: 18px; height: 18px; }
.rp-sync-lock__error {
  min-height: 18px;
  margin: 8px 2px 0;
  color: var(--rps-danger);
  font-size: 12.5px;
  line-height: 1.5;
}
.rp-sync-lock__submit {
  width: 100%;
  height: 46px;
  margin-top: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border: 0;
  border-radius: 12px;
  background: linear-gradient(180deg, var(--rps-accent), var(--rps-accent-2));
  color: #fff;
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: .01em;
  padding: 0 16px;
  cursor: pointer;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .18), var(--rps-shadow-accent);
  transition: background .2s ease, transform .2s var(--rps-ease-out), box-shadow .2s ease;
}
.rp-sync-lock__submit:hover { background: linear-gradient(180deg, var(--rps-accent-2), var(--rps-accent-3)); }
.rp-sync-lock__submit:active { transform: scale(.985); }
.rp-sync-lock__submit:focus-visible { outline: 2px solid var(--rps-accent); outline-offset: 2px; }
.rp-sync-lock__submit:disabled { opacity: .68; cursor: wait; box-shadow: none; transform: none; }
.rp-sync-lock__spinner {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(255, 255, 255, .45);
  border-top-color: #fff;
  border-radius: 50%;
  animation: rp-sync-lock-spin .7s linear infinite;
  display: none;
}
.rp-sync-lock__submit.is-busy .rp-sync-lock__spinner { display: block; }
@keyframes rp-sync-lock-spin { to { transform: rotate(360deg); } }
.rp-sync-lock__foot {
  margin: 16px 0 0;
  text-align: center;
  color: var(--rps-text-3);
  font-size: 11.5px;
  line-height: 1.5;
}
@media (max-width: 480px) {
  .rp-sync-lock { padding: 18px; }
  .rp-sync-lock__card { padding: 28px 22px 20px; border-radius: 18px; }
}
@media (prefers-reduced-motion: reduce) {
  .rp-sync-lock { transition: none; }
  .rp-sync-lock__card { animation: none; }
  .rp-sync-lock.is-leaving .rp-sync-lock__card { transition: none; }
  .rp-sync-lock__spinner { animation-duration: 1.2s; }
}
`;
    const LOCK_EYE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
    const LOCK_EYE_OFF_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
    const LOCK_BADGE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

    function ensureStyle(id, css) {
        if (document.getElementById(id)) return;
        const style = document.createElement('style');
        style.id = id;
        style.textContent = css;
        (document.head || document.documentElement).append(style);
    }

    let modalRoot = null, modalStatus = null, modalProgressBar = null, modalProgressValue = null;
    let pushButton = null, pullButton = null, rebuildButton = null;
    let autoSaveToggle = null, autoSaveMinutesInput = null, autoSaveStatus = null, lastSyncBadge = null;
    let passwordModalRoot = null, passwordInput = null, passwordStatus = null, passwordSubmitButton = null;
    let lockOverlay = null, lockIntro = null, lockFormInput = null, lockFormError = null, lockFormSubmit = null;
    let lockBody = null, lockBodyOverflow = '';
    let noticeModalRoot = null;
    let checkingPassword = false;
    let accessGateDone = Promise.resolve();

    function renderLastSync() {
        if (!lastSyncBadge) return;
        let record = null;
        try { record = JSON.parse(localStorage.getItem('rp_hub_sync_last_result_v1') || 'null'); } catch { /* 视为无记录 */ }
        if (!record || typeof record.at !== 'number') { lastSyncBadge.textContent = ''; lastSyncBadge.className = 'rp-sync-last-sync'; return; }
        const time = new Date(record.at);
        const clock = String(time.getHours()).padStart(2, '0') + ':' + String(time.getMinutes()).padStart(2, '0');
        const now = new Date();
        const sameDay = time.getFullYear() === now.getFullYear() && time.getMonth() === now.getMonth() && time.getDate() === now.getDate();
        lastSyncBadge.textContent = (sameDay ? clock : (time.getMonth() + 1) + '/' + time.getDate() + ' ' + clock) + ' ' + (record.ok ? '同步成功' : '同步失败');
        lastSyncBadge.className = 'rp-sync-last-sync ' + (record.ok ? 'is-ok' : 'is-fail');
    }
    function setActionsDisabled(disabled) {
        for (const button of [pushButton, pullButton, rebuildButton]) if (button) button.disabled = disabled;
    }
    function syncAutoSaveUi() {
        if (!autoSaveToggle) return;
        autoSaveToggle.checked = enabled();
        if (autoSaveMinutesInput.value === '' || document.activeElement !== autoSaveMinutesInput) autoSaveMinutesInput.value = minutes();
        autoSaveStatus.textContent = running && ui.automatic ? '正在自动上传…' : enabled() ? ((remaining <= 0 ? '即将自动保存' : '约 ' + Math.max(1, Math.ceil(remaining / 60000)) + ' 分钟后自动保存') + (lastAutoSaveError ? '；上次失败：' + lastAutoSaveError : '')) : '自动保存已关闭';
    }
    function ensureModal() {
        if (modalRoot) return;
        ensureStyle('rp-sync-style', SYNC_STYLE_TEXT);
        modalRoot = document.createElement('div');
        modalRoot.className = P.restorePage ? 'rp-sync-modal rp-sync-modal--restore' : 'rp-sync-modal';
        modalRoot.innerHTML = P.restorePage ? `
            <div class="rp-sync-modal__backdrop"></div>
            <main class="rp-sync-modal__panel" aria-live="polite">
                <h1 class="rp-sync-modal__title-main">恢复数据</h1>
                <p class="rp-sync-modal__status">正在恢复…</p>
                <div class="rp-sync-progress"><div class="rp-sync-progress__bar"></div></div>
                <div class="rp-sync-progress__value">0%</div>
                <div class="rp-sync-restore-actions">
                    <button type="button" class="rp-sync-modal__button is-primary" data-action="pull">重试</button>
                    <button type="button" class="rp-sync-modal__button" data-action="return">返回</button>
                </div>
            </main>
        ` : `
            <div class="rp-sync-modal__backdrop"></div>
            <div class="rp-sync-modal__panel">
                <div class="rp-sync-modal__header">
                    <h3 class="rp-sync-modal__title"><span class="rp-sync-modal__title-main">云同步</span></h3>
                    <button type="button" class="rp-sync-modal__close" aria-label="关闭">×</button>
                </div>
                <div class="rp-sync-main-actions">
                    <button type="button" class="rp-sync-action-button is-primary" data-action="push">上传到云端</button>
                    <button type="button" class="rp-sync-action-button" data-action="pull">从云端恢复</button>
                    <button type="button" class="rp-sync-action-button" data-action="rebuild">重建本地索引</button>
                </div>
                <p class="rp-sync-modal__hint">上传以本机为准，恢复以云端为准</p>
                <section class="rp-sync-auto-save" aria-label="自动保存">
                    <div class="rp-sync-auto-save__row">
                        <label class="rp-sync-auto-save__toggle"><input type="checkbox" data-action="auto-save-toggle"><span>自动保存</span></label>
                        <label class="rp-sync-auto-save__interval"><span>间隔（分钟）</span><input type="number" data-action="auto-save-minutes" inputmode="numeric"></label>
                    </div>
                    <div class="rp-sync-auto-save__footer">
                        <p class="rp-sync-auto-save__status" aria-live="polite"></p>
                        <span class="rp-sync-last-sync" aria-live="polite"></span>
                    </div>
                </section>
                <p class="rp-sync-modal__status">请选择同步方向。</p>
                <div class="rp-sync-progress"><div class="rp-sync-progress__bar"></div></div>
                <div class="rp-sync-progress__value">0%</div>
            </div>
        `;
        document.body.append(modalRoot);
        modalStatus = modalRoot.querySelector('.rp-sync-modal__status');
        modalProgressBar = modalRoot.querySelector('.rp-sync-progress__bar');
        modalProgressValue = modalRoot.querySelector('.rp-sync-progress__value');
        pullButton = modalRoot.querySelector('[data-action="pull"]');
        if (P.restorePage) {
            pullButton.addEventListener('click', () => { modalRoot.classList.remove('is-error'); operate('pull').catch(() => {}); });
            modalRoot.querySelector('[data-action="return"]').addEventListener('click', () => location.replace('/'));
            modalRoot.classList.add('is-open', 'is-busy');
            return;
        }
        pushButton = modalRoot.querySelector('[data-action="push"]');
        rebuildButton = modalRoot.querySelector('[data-action="rebuild"]');
        autoSaveToggle = modalRoot.querySelector('[data-action="auto-save-toggle"]');
        autoSaveMinutesInput = modalRoot.querySelector('[data-action="auto-save-minutes"]');
        autoSaveStatus = modalRoot.querySelector('.rp-sync-auto-save__status');
        lastSyncBadge = modalRoot.querySelector('.rp-sync-last-sync');
        // 重建默认隐藏：缓存损坏类错误出现时才作为恢复入口亮出。
        rebuildButton.style.display = 'none';
        autoSaveToggle.checked = enabled();
        autoSaveMinutesInput.value = minutes();
        autoSaveToggle.addEventListener('change', () => { localStorage.setItem('rp_hub_sync_auto_save_enabled_v1', autoSaveToggle.checked ? '1' : '0'); remaining = minutes() * 60000; syncAutoSaveUi(); });
        autoSaveMinutesInput.addEventListener('change', () => {
            const value = Number(autoSaveMinutesInput.value);
            if (!Number.isInteger(value) || value < 1 || value > 1440) { autoSaveMinutesInput.setAttribute('aria-invalid', 'true'); autoSaveMinutesInput.value = minutes(); return; }
            autoSaveMinutesInput.removeAttribute('aria-invalid');
            localStorage.setItem('rp_hub_sync_auto_save_minutes_v1', String(value));
            remaining = value * 60000;
            syncAutoSaveUi();
        });
        modalRoot.querySelector('.rp-sync-modal__close').addEventListener('click', () => modalRoot.classList.remove('is-open'));
        modalRoot.querySelector('.rp-sync-modal__backdrop').addEventListener('click', () => modalRoot.classList.remove('is-open'));
        pushButton.addEventListener('click', () => operate('push').catch(() => {}));
        pullButton.addEventListener('click', async () => {
            if (running && ui.automatic) { showSyncNotice('正在自动上传，请稍后。'); return; }
            if (running) return;
            let local = '';
            try { const dirty = await P.dirty(); if (dirty.stores.size || dirty.intents.length) local = '（本地有未上传的修改，恢复后会丢弃）'; }
            catch { /* 状态探测失败不阻塞恢复入口 */ }
            if (confirm('从云端恢复会替换本地数据' + local + '，继续吗？')) location.replace('/sync-restore');
        });
        rebuildButton.addEventListener('click', () => { if (!running && confirm('重建只读取本地数据，不会上传或覆盖云端。继续吗？')) operate('rebuild').catch(() => {}); });
        renderLastSync();
        syncAutoSaveUi();
    }
    function openSyncPanel() {
        ensureModal();
        if (!running) { progress(0, '请选择上传或恢复。'); modalRoot.classList.remove('is-busy'); modalRoot.classList.remove('is-error'); }
        if (rebuildButton) rebuildButton.style.display = 'none';
        renderLastSync();
        syncAutoSaveUi();
        modalRoot.classList.add('is-open');
    }
    // Esc 逐层关闭：提示框 → 密码框 → 主面板（恢复页的主面板不可关，误关会误导恢复状态）。
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        for (const root of [noticeModalRoot, passwordModalRoot, modalRoot]) {
            if (!root?.classList.contains('is-open')) continue;
            if (root === modalRoot && P.restorePage) return;
            root.classList.remove('is-open');
            return;
        }
    });
    function showSyncNotice(text) {
        ensureStyle('rp-sync-style', SYNC_STYLE_TEXT);
        if (!noticeModalRoot) {
            noticeModalRoot = document.createElement('div');
            noticeModalRoot.className = 'rp-sync-modal rp-sync-modal--notice';
            noticeModalRoot.innerHTML = `
                <div class="rp-sync-modal__backdrop"></div>
                <div class="rp-sync-modal__panel">
                    <h3 class="rp-sync-modal__title"><span class="rp-sync-modal__title-main">请稍后</span></h3>
                    <p class="rp-sync-modal__intro"></p>
                    <div class="rp-sync-modal__actions"><button type="button" class="rp-sync-modal__button is-primary" data-action="notice-ok">知道了</button></div>
                </div>
            `;
            document.body.append(noticeModalRoot);
            const close = () => noticeModalRoot.classList.remove('is-open');
            noticeModalRoot.querySelector('[data-action="notice-ok"]').addEventListener('click', close);
            noticeModalRoot.querySelector('.rp-sync-modal__backdrop').addEventListener('click', close);
        }
        noticeModalRoot.querySelector('.rp-sync-modal__intro').textContent = text;
        noticeModalRoot.classList.add('is-open');
    }
    function openPasswordModal() {
        ensureStyle('rp-sync-style', SYNC_STYLE_TEXT);
        if (!passwordModalRoot) {
            passwordModalRoot = document.createElement('div');
            passwordModalRoot.className = 'rp-sync-modal';
            passwordModalRoot.innerHTML = `
                <div class="rp-sync-modal__backdrop"></div>
                <form class="rp-sync-modal__panel">
                    <div class="rp-sync-modal__header">
                        <div><div class="rp-sync-modal__eyebrow">云端访问</div><h3 class="rp-sync-modal__title">访问密码</h3></div>
                        <button type="button" class="rp-sync-modal__close" aria-label="关闭">×</button>
                    </div>
                    <p class="rp-sync-modal__intro">请输入访问密码。</p>
                    <label class="rp-sync-password-field"><span>访问密码</span><input type="password" autocomplete="current-password" placeholder="请输入访问密码"></label>
                    <p class="rp-sync-password-status" aria-live="polite"></p>
                    <div class="rp-sync-modal__actions"><button type="submit" class="rp-sync-modal__button is-primary">继续</button></div>
                </form>
            `;
            document.body.append(passwordModalRoot);
            passwordInput = passwordModalRoot.querySelector('input');
            passwordStatus = passwordModalRoot.querySelector('.rp-sync-password-status');
            passwordSubmitButton = passwordModalRoot.querySelector('[type="submit"]');
            passwordModalRoot.querySelector('.rp-sync-modal__close').addEventListener('click', () => passwordModalRoot.classList.remove('is-open'));
            passwordModalRoot.addEventListener('submit', async event => {
                event.preventDefault();
                if (checkingPassword) return;
                const value = passwordInput.value;
                if (!value) { passwordStatus.textContent = '请输入访问密码。'; passwordInput.focus(); return; }
                checkingPassword = true;
                passwordSubmitButton.disabled = true;
                passwordStatus.textContent = '验证中…';
                const old = localStorage.getItem(K.password);
                localStorage.setItem(K.password, value);
                try {
                    const auth = await post({ action: 'auth-status' });
                    if (!auth.authenticated) throw C.fail('密码不正确。');
                    passwordStatus.textContent = '';
                    passwordModalRoot.classList.remove('is-open');
                    activate();
                } catch (error) {
                    if (old !== null) localStorage.setItem(K.password, old); else localStorage.removeItem(K.password);
                    passwordStatus.textContent = error.message;
                } finally { checkingPassword = false; passwordSubmitButton.disabled = false; }
            });
        }
        passwordModalRoot.classList.add('is-open');
        passwordInput.focus();
    }
    function submitLockPassword() {
        if (checkingPassword) return;
        const value = lockFormInput.value;
        if (!value) { lockFormError.textContent = '请输入访问密码。'; lockFormInput.focus(); return; }
        checkingPassword = true;
        lockFormSubmit.disabled = true;
        lockFormSubmit.classList.add('is-busy');
        lockFormError.textContent = '';
        const old = localStorage.getItem(K.password);
        localStorage.setItem(K.password, value);
        post({ action: 'auth-status' }).then(auth => {
            if (!auth.authenticated) throw C.fail('密码不正确。');
            lockOverlay.classList.add('is-leaving');
            const leaving = lockOverlay;
            lockOverlay = null;
            setTimeout(() => { leaving.remove(); if (lockBody) lockBody.style.overflow = lockBodyOverflow; }, 240);
            if (submitGateResolve) { submitGateResolve(); submitGateResolve = null; }
            activate();
        }).catch(error => {
            if (old !== null) localStorage.setItem(K.password, old); else localStorage.removeItem(K.password);
            lockFormError.textContent = error.message;
            lockOverlay.classList.remove('is-error');
            void lockOverlay.offsetWidth;
            lockOverlay.classList.add('is-error');
        }).finally(() => { checkingPassword = false; lockFormSubmit.disabled = false; lockFormSubmit.classList.remove('is-busy'); lockFormInput.focus(); });
    }
    let submitGateResolve = null;
    function openAccessGate(introText) {
        if (lockOverlay) { if (lockIntro) lockIntro.textContent = introText; return; }
        ensureStyle('rp-sync-lock-style', LOCK_STYLE_TEXT);
        const overlay = document.createElement('div');
        overlay.className = 'rp-sync-lock';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', '访问验证');
        overlay.innerHTML = `
            <div class="rp-sync-lock__card">
                <div class="rp-sync-lock__badge">${LOCK_BADGE_SVG}</div>
                <p class="rp-sync-lock__brand">RP-Hub</p>
                <h1 class="rp-sync-lock__title">访问验证</h1>
                <p class="rp-sync-lock__intro"></p>
                <form class="rp-sync-lock__form" novalidate>
                    <label class="rp-sync-lock__label">访问密码</label>
                    <div class="rp-sync-lock__field">
                        <input type="password" autocomplete="current-password" aria-label="访问密码" placeholder="请输入访问密码">
                        <button type="button" class="rp-sync-lock__toggle" aria-label="显示密码"></button>
                    </div>
                    <p class="rp-sync-lock__error" aria-live="polite"></p>
                    <button type="submit" class="rp-sync-lock__submit"><span class="rp-sync-lock__spinner"></span><span>解锁</span></button>
                </form>
                <p class="rp-sync-lock__foot">密码仅保存在本机浏览器，同步与图片管理共用</p>
            </div>
        `;
        lockIntro = overlay.querySelector('.rp-sync-lock__intro');
        lockIntro.textContent = introText || '';
        lockFormInput = overlay.querySelector('input');
        lockFormError = overlay.querySelector('.rp-sync-lock__error');
        lockFormSubmit = overlay.querySelector('.rp-sync-lock__submit');
        const toggle = overlay.querySelector('.rp-sync-lock__toggle');
        toggle.innerHTML = LOCK_EYE_SVG;
        toggle.addEventListener('click', () => {
            const reveal = lockFormInput.type === 'password';
            lockFormInput.type = reveal ? 'text' : 'password';
            toggle.innerHTML = reveal ? LOCK_EYE_OFF_SVG : LOCK_EYE_SVG;
            toggle.setAttribute('aria-label', reveal ? '隐藏密码' : '显示密码');
            lockFormInput.focus();
        });
        overlay.querySelector('form').addEventListener('submit', event => { event.preventDefault(); submitLockPassword(); });
        document.body.append(overlay);
        lockOverlay = overlay;
        lockBody = document.body;
        lockBodyOverflow = lockBody.style.overflow || '';
        lockBody.style.overflow = 'hidden';
        setTimeout(() => { try { lockFormInput.focus(); } catch { /* 焦点失败不致命 */ } }, 50);
        accessGateDone = new Promise(resolve => { submitGateResolve = resolve; });
    }
    async function handleSyncButtonClick() {
        await accessGateDone;
        openSyncPanel();
    }
    async function start() {
        ensureModal();
        try {
            const auth = await post({ action: 'auth-status' });
            if (auth.authRequired && !auth.authenticated) { openAccessGate('该站点已设置访问密码。'); return; }
        } catch {
            if (P.restorePage) { modalRoot.classList.add('is-open', 'is-error'); progress(0, '网络不可用，请刷新重试。'); return; }
        }
        activate();
    }
    function activate() {
        if (P.restorePage) { if (!running) operate('pull').catch(() => {}); return; }
        if (activated) return;
        activated = true;
        remaining = minutes() * 60000; autoTick(); schedulePrepare(3000);
        window.addEventListener('rphub:dirty', () => schedulePrepare());
        document.addEventListener('visibilitychange', () => { lastActive = performance.now(); if (document.visibilityState !== 'hidden') schedulePrepare(1000); });
    }
    // 确定性模拟直接使用正式入口，无源码改写或测试专用替身。
    globalThis.RPSync = Object.freeze({ prepare, operate, getState: () => ({ ...ui }) });
    window.RPH_R2_OPEN_SYNC = handleSyncButtonClick;
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { start().catch(e => progress(0, e.message)); }, { once: true });
    else start().catch(e => progress(0, e.message));
})();
