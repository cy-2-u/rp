import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import worker from '../page/_worker.js';
import { Bucket, Cache, FixedLengthStream, HTMLRewriter, context } from './platform.mjs';
import '../page/core.js';
const C = globalThis.RPCore;
globalThis.FixedLengthStream = FixedLengthStream;
globalThis.HTMLRewriter = HTMLRewriter;
globalThis.caches = { default: new Cache() };
const bucket = new Bucket(), ctx = context();
const adapter = await readFile(new URL('../page/adapter/rp-hub-v2.js', import.meta.url), 'utf8');
const env = { RP_SYNC_PASSWORD: 'test-password', RP_SYNC_R2: bucket, ASSETS: { async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/config.json') return Response.json({ adapter: { externalUrl: '' }, image: {} });
    return path === '/adapter/rp-hub-v2.js' ? new Response(adapter) : new Response('', { status: 404 });
} } };
const outbound = [];
const cdnScripts = '<script src="https://unpkg.com/vue@3/dist/vue.global.prod.js"></script><script src="https://cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js"></script><script src="https://cdn.jsdelivr.net/npm/sortablejs@latest/Sortable.min.js"></script><script src="https://cdn.tailwindcss.com"></script>';
const authorHtml = '<html><head>' + cdnScripts + '<script src="vue.js"></script><link href="https://fonts.googleapis.com/css2?family=Inter"></head><body>author</body></html>';
const workshopHtml = '<html><head><script src="https://cdn.tailwindcss.com"></script><link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/daisyui@4.7.2/dist/full.min.css"><script src="https://unpkg.com/vue@3/dist/vue.global.prod.js"></script><script src="https://cdn.jsdelivr.net/npm/localforage@1.10.0/dist/localforage.min.js"></script><script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script><script src="https://cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js"></script></head><body>workshop</body></html>';
globalThis.fetch = async (input, init) => {
    outbound.push({ url: String(input), init });
    const path = new URL(String(input)).pathname.replace(/^\/RP-Hub\//, '');
    const html = path === 'character/index.html' || path === 'novel/index.html' ? workshopHtml : authorHtml;
    return new Response(html, { headers: { 'content-type': 'text/html' } });
};
const call = (path, init = {}, auth = true) => worker.fetch(new Request('https://test.local' + path, { ...init, headers: { ...(auth ? { 'x-rp-sync-password': 'test-password' } : {}), ...init.headers } }), env, ctx);
const post = body => call('/api/rp-sync', { method: 'POST', body: JSON.stringify(body) });
const bytes = await C.compress(new TextEncoder().encode('{"type":"localStorage","key":"rp_hub_test","value":"yes"}\n'));
const checksum = await C.hash(bytes);
const pack = { bucket: 'test', checksum, length: bytes.length, entries: 1 };
const root = { format: C.FORMAT, compression: 'gzip', version: 1, updatedAt: Date.now(), packs: [pack], totalBytes: bytes.length, entryCount: 1 };
root.checksum = await C.hash(C.checksumSource(root));
let checks = 0;
const check = (condition, label) => { assert.ok(condition, label); checks++; };
check((await call('/api/rp-sync', { method: 'POST', body: '{"action":"status"}' }, false)).status === 401, 'auth required');
const missing = await post({ action: 'commit', manifest: root });
check(missing.status === 409 && (await missing.json()).missing.includes(checksum), 'missing pack returned');
const path = '/api/rp-sync/pack?' + new URLSearchParams({ checksum, length: String(bytes.length), entries: '1' });
check((await call(path, { method: 'PUT', body: bytes })).status === 204, 'known-length upload');
check((await call(path, { method: 'PUT', body: bytes })).status === 204, 'conditional duplicate upload');
check((await post({ action: 'commit', manifest: root })).status === 200, 'commit');
check((await post({ action: 'commit', manifest: root })).status === 200, 'idempotent commit');
// 真实 R2 的 list 默认省略 customMetadata；新增分片超过 6 个时 commit 走 list 分支，
// 必须显式 include，否则每个新分片都会被误判为缺失，客户端补传三轮后失败。
{
    const extra = [];
    for (let i = 0; i < 7; i++) {
        const data = await C.compress(new TextEncoder().encode(JSON.stringify({ type: 'localStorage', key: 'rp_hub_extra_' + i, value: String(i) }) + '\n'));
        const sum = await C.hash(data);
        extra.push({ data, pack: { bucket: 'test', checksum: sum, length: data.length, entries: 1 } });
    }
    const packs = [pack, ...extra.map(x => x.pack)];
    const root2 = { format: C.FORMAT, compression: 'gzip', version: 2, updatedAt: Date.now(), packs, totalBytes: packs.reduce((n, p) => n + p.length, 0), entryCount: packs.reduce((n, p) => n + p.entries, 0) };
    root2.checksum = await C.hash(C.checksumSource(root2));
    const missingMore = await post({ action: 'commit', manifest: root2 });
    check(missingMore.status === 409 && (await missingMore.json()).missing.length === 7, 'more than six changed packs reported missing');
    for (const item of extra) {
        const uploadPath = '/api/rp-sync/pack?' + new URLSearchParams({ checksum: item.pack.checksum, length: String(item.pack.length), entries: '1' });
        check((await call(uploadPath, { method: 'PUT', body: item.data })).status === 204, 'upload extra pack');
    }
    check((await post({ action: 'commit', manifest: root2 })).status === 200, 'commit with more than six changed packs uses list metadata');
}
const download = await call('/api/rp-sync/pack?c=' + checksum);
check(download.headers.get('cache-control').startsWith('private'), 'private fresh download');
check(await C.hash(await download.arrayBuffer()) === checksum, 'download checksum');
await ctx.drain();
const cached = await call('/api/rp-sync/pack?c=' + checksum);
check(cached.headers.get('cache-control').startsWith('private'), 'private cache hit');
check((await call('/api/rp-sync/pack?c=' + checksum, {}, false)).status === 401, 'cache remains authenticated');
const wrong = new Uint8Array(bytes); wrong[0] ^= 1;
const wrongChecksum = await C.hash(wrong);
const wrongPath = '/api/rp-sync/pack?' + new URLSearchParams({ checksum: wrongChecksum, length: String(bytes.length + 1), entries: '1' });
check((await call(wrongPath, { method: 'PUT', body: wrong })).status === 409, 'length mismatch');
const imageKey = 'rp-images/characters/test/' + 'a'.repeat(64);
await bucket.put(imageKey, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: 'image/png' } });
const image = await call('/image/api/image?key=' + imageKey, {}, false);
check(image.status === 200 && (await image.arrayBuffer()).byteLength === 3, 'gallery image reads without password (direct <img>)');
check((await call('/image/api/image?key=' + imageKey, { headers: { 'if-none-match': image.headers.get('etag') } })).status === 304, 'R2 conditional get');
const thumbPath = '/image/api/thumb?key=' + imageKey;
check((await call(thumbPath, { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: new Uint8Array([4, 5]) }, false)).status === 401, 'thumbnail upload requires password');
check((await call(thumbPath, { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: new Uint8Array([4, 5]) })).status === 200, 'authenticated thumbnail upload');
check((await call(thumbPath, {}, false)).status === 200, 'thumbnail reads without password');
// 免费版每请求 50 个子请求上限（R2 操作计入）：一批 15 张 × 3 操作 + list 才稳在限内。
check((await call('/image/api/delete', { method: 'POST', body: JSON.stringify({ keys: Array.from({ length: 16 }, () => imageKey) }) })).status === 400, 'delete batch above 15 is rejected to stay under the free-plan subrequest cap');
const deleteKeys = [imageKey, 'rp-images/thumbs/test/' + 'a'.repeat(64) + '.webp'];
bucket.faults.set('delete:' + deleteKeys.join(','), new Error('injected physical delete failure'));
const removed = await (await call('/image/api/delete', { method: 'POST', body: JSON.stringify({ keys: [imageKey] }) })).json();
check(removed.acceptedKeys.includes(imageKey) && removed.pendingCleanup.includes(imageKey), 'tombstone success reported despite physical deletion failure');
const afterDelete = await call('/image/api/image?key=' + imageKey, {}, false);
check(afterDelete.headers.get('content-type').includes('svg'), 'deleted original is hidden');
check((await call(thumbPath, {}, false)).status === 404, 'deleted thumbnail is hidden');
check((await (await call('/image/api/library')).json()).characters.length === 0, 'library hides tombstoned objects');
await bucket.put('rp-images/characters/broken/not-a-hash', new Uint8Array([1]), { httpMetadata: { contentType: 'image/png' } });
const libRobust = await call('/image/api/library');
check(libRobust.status === 200 && (await libRobust.json()).characters.length === 0, 'library skips malformed keys instead of failing the whole list');
const sortOld = 'rp-images/characters/sortchar/' + 'b'.repeat(64), sortNew = 'rp-images/characters/sortchar/' + 'c'.repeat(64);
await bucket.put(sortOld, new Uint8Array([1]), { httpMetadata: { contentType: 'image/png' } });
await bucket.put(sortNew, new Uint8Array([1]), { httpMetadata: { contentType: 'image/png' } });
bucket.objects.get(sortOld).uploaded = new Date('2026-01-01T00:00:00Z');
bucket.objects.get(sortNew).uploaded = new Date('2026-02-01T00:00:00Z');
const libSort = await (await call('/image/api/library')).json();
const sortGroup = libSort.characters.find(group => group.name === 'sortchar');
check(sortGroup && sortGroup.images.length === 2 && sortGroup.images[0].key === sortNew, 'library sorts images newest first');
check(typeof sortGroup.images[0].uploaded === 'string' && sortGroup.images[0].uploaded.startsWith('2026-02-01'), 'library exposes upload time');
check((await call('/image/api/library', {}, false)).status === 401, 'library listing requires password');
check((await call(thumbPath, { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: new Uint8Array([4, 5]) })).status === 404, 'deleted image rejects thumbnail backfill');
const home = await call('/');
const html = await home.text();
check(html.indexOf('/client.js') < html.indexOf('src="/cdn/unpkg.com/vue@3'), 'tracker before author');
check(html.includes("Object.defineProperty(window, 'Vue'"), 'late Vue installation');
check(html.includes(adapter.replace(/<\/script/gi, '<\\/script')), 'HTML injection preserves adapter source exactly');
check(html.includes('<link rel="icon" href="data:image/svg+xml'), 'favicon inlined on home');
// CDN 白名单代理：jsdelivr 间歇 RST 不再杀死 Vue 挂载（白屏根因）。改写为同源 /cdn/，
// 回源走 Worker 出站（Cloudflare 骨干到 CDN 不经本地网络），边缘缓存吸收重复拉取。
check(html.includes('<script src="/cdn/unpkg.com/vue@3/dist/vue.global.prod.js">'), 'vue src rewritten to same-origin /cdn/');
check(html.includes('<script src="/cdn/cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js">'), 'purify src rewritten to same-origin /cdn/');
check(html.includes('<script src="/cdn/cdn.jsdelivr.net/npm/sortablejs@latest/Sortable.min.js">'), 'sortable src rewritten to same-origin /cdn/');
check(html.includes('<script src="/cdn/cdn.tailwindcss.com/">'), 'tailwind src rewritten to same-origin /cdn/');
check(html.includes('https://fonts.googleapis.com'), 'non-script CDN links untouched');
check(!outbound.some(({ url }) => url.startsWith('https://cdn.jsdelivr.net')), 'html render itself never fetches CDN');
// 工坊页：注入仍只限主页（那边没有聊天数据），但 CDN 改写必须覆盖——jsdelivr RST 在
// /character、/novel 同样白屏。stylesheet link 也要改写（daisyui 同在 jsdelivr）。
const workshop = await (await call('/character')).text();
check(!workshop.includes('/client.js') && !workshop.includes('/core.js'), 'workshop page keeps author app untouched (no injection)');
check(!workshop.includes('https://cdn.jsdelivr.net') && !workshop.includes('https://unpkg.com') && !workshop.includes('https://cdn.tailwindcss.com'), 'workshop page has zero absolute CDN refs');
check(workshop.includes('<script src="/cdn/unpkg.com/vue@3/dist/vue.global.prod.js">'), 'workshop vue rewritten');
check(workshop.includes('<link rel="stylesheet" href="/cdn/cdn.jsdelivr.net/npm/daisyui@4.7.2/dist/full.min.css">'), 'workshop stylesheet rewritten');
check(workshop.includes('<script src="/cdn/cdn.jsdelivr.net/npm/localforage@1.10.0/dist/localforage.min.js">'), 'workshop localforage rewritten');
check(workshop.includes('<script src="/cdn/cdn.jsdelivr.net/npm/marked/marked.min.js">'), 'workshop marked rewritten');
check(!workshop.includes('rel="icon"'), 'favicon only on home');
const workshopSlash = await (await call('/character/')).text();
check(workshopSlash.includes('<script src="/cdn/unpkg.com/vue@3/dist/vue.global.prod.js">') && !workshopSlash.includes('https://cdn.jsdelivr.net'), '/character/ trailing slash gets CDN rewrite');
const novelSlash = await (await call('/novel/')).text();
check(novelSlash.includes('<script src="/cdn/unpkg.com/vue@3/dist/vue.global.prod.js">') && !novelSlash.includes('https://cdn.jsdelivr.net'), '/novel/ trailing slash gets CDN rewrite');
const cdnRes = await call('/cdn/cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js');
await ctx.drain(); // 等边缘缓存 put 落盘，下一次请求才可能命中。
check(cdnRes.status === 200, 'cdn passthrough fetches whitelisted host');
check(outbound.at(-1).url === 'https://cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js', 'cdn route maps to whitelisted upstream');
check(cdnRes.headers.get('cache-control') === 'public, max-age=86400', 'cdn floating version cached 24h');
const cdnHit = await call('/cdn/cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js');
check(cdnHit.headers.get('cache-control') === 'public, max-age=86400' && outbound.filter(({ url }) => url === 'https://cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js').length === 1, 'cdn edge cache absorbs repeat fetch');
check((await call('/cdn/evil.github.com/x.js')).status === 404, 'cdn route rejects non-whitelisted hosts');
check((await call('/cdn/cdn.jsdelivr.net/npm/dompurify@3.0.6/dist/purify.min.js', { method: 'POST' })).status === 405, 'cdn route is GET/HEAD only');
const tailwindRes = await call('/cdn/cdn.tailwindcss.com');
check(tailwindRes.headers.get('cache-control') === 'public, max-age=300', 'tailwind dynamic JIT cached 5min');
await call('/head-only.js', { method: 'HEAD' });
check(outbound.at(-1).init.method === 'HEAD', 'proxy forwards HEAD without downloading the body');
await ctx.drain();
const started = performance.now();
for (let i = 0; i < 100; i++) await post({ action: 'status' });
// 适配脚本链：external → last-good → bundled。last-good 必须压过随部署发布的 bundled，
// 否则一次旧版内置脚本就会覆盖掉线上已验证的新脚本。
const extScript = '// external\nwindow.RPHubExternal = { version: 2 };';
const goodScript = '// last-good\nwindow.RPHubExternal = { version: 2 };';
const bundledScript = '// bundled\nwindow.RPHubExternal = { version: 2 };';
async function adapterProbe({ external = '', failExternal = false, bundled = '', lastGood = '' } = {}) {
    const r2 = new Bucket();
    if (lastGood) await r2.put('rp-adapter/last-good-script-v2.js', lastGood);
    const assets = [];
    const env2 = {
        RP_SYNC_R2: r2,
        ASSETS: { async fetch(request) {
            const p = new URL(request.url).pathname;
            if (p === '/config.json') return Response.json({ adapter: { externalUrl: external || failExternal ? 'https://adapter.test/rp-hub-v2.js' : '' }, image: {} });
            assets.push(p);
            return p === '/adapter/rp-hub-v2.js' && bundled ? new Response(bundled) : new Response('', { status: 404 });
        } }
    };
    const previous = globalThis.fetch;
    if (external || failExternal) {
        globalThis.fetch = async input => {
            if (String(input) !== 'https://adapter.test/rp-hub-v2.js') throw new Error('unexpected adapter fetch: ' + input);
            return failExternal ? new Response('', { status: 502 }) : new Response(external);
        };
    }
    try {
        const ctx2 = context();
        const response = await worker.fetch(new Request('https://test.local/__rphub/adapter.json'), env2, ctx2);
        const body = await response.json();
        await ctx2.drain();
        const saved = r2.objects.get('rp-adapter/last-good-script-v2.js');
        return { status: response.status, body, saved: saved ? new TextDecoder().decode(saved.bytes) : null, assets };
    } finally { globalThis.fetch = previous; }
}
const extProbe = await adapterProbe({ external: extScript, bundled: bundledScript, lastGood: goodScript });
check(extProbe.status === 200 && extProbe.body.origin === 'external', 'adapter external wins when available');
check(extProbe.saved === extScript, 'successful external refreshes R2 last-good');
const goodProbe = await adapterProbe({ failExternal: true, bundled: bundledScript, lastGood: goodScript });
check(goodProbe.status === 200 && goodProbe.body.origin === 'last-good', 'adapter falls back to last-good before bundled');
check(!goodProbe.assets.includes('/adapter/rp-hub-v2.js'), 'bundled asset is not fetched when last-good works');
check(goodProbe.saved === goodScript, 'last-good fallback does not rewrite itself');
const noExternalProbe = await adapterProbe({ bundled: bundledScript, lastGood: goodScript });
check(noExternalProbe.body.origin === 'last-good', 'empty externalUrl still prefers last-good over bundled');
const seedProbe = await adapterProbe({ failExternal: true, bundled: bundledScript, lastGood: '// corrupt' });
check(seedProbe.status === 200 && seedProbe.body.origin === 'bundled', 'adapter falls back to bundled when last-good is invalid');
check(seedProbe.saved === bundledScript, 'successful bundled seeds R2 last-good');
const noneProbe = await adapterProbe({ failExternal: true });
check(noneProbe.status === 503 && noneProbe.body.ok === false, 'all adapter sources failing returns 503');
console.log(JSON.stringify({ checks, status100WallMs: Math.round((performance.now() - started) * 100) / 100, r2: bucket.calls, outbound: outbound.length, note: 'Local wall time includes simulator work; not Cloudflare CPU.' }));
