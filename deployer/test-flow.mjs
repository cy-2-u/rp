// 部署器 Worker 全流程离线测试：mock fetch（raw 文件读本地 page/，CF API 返回可控应答），
// 断言完整/更新两种模式的请求序列与载荷形状（对照 wrangler 源码），并覆盖主要错误路径。
// 运行：node deployer/test-flow.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const workerSrc = readFileSync(join(here, 'worker.js'), 'utf8');
const worker = (await import('data:text/javascript;base64,' + Buffer.from(workerSrc).toString('base64'))).default;
// 部署器内部的重试/轮询等待只影响真实网络节奏；离线流程测试用假时钟把等待
// 压到 0，并同步推进 Date.now，避免轮询截止时间仍按真实 30 秒空转。
const realSetTimeout = globalThis.setTimeout;
let fakeNow = Date.now();
Date.now = () => fakeNow;
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(() => {
  fakeNow += Math.max(0, Number(ms) || 0);
  fn(...args);
}, 0);

const pageDir = join(here, '..', 'page');
// docs/index.html 是部署器前端页（仓库 Pages 站点）；本地缺该文件时跳过对应 UI 断言而非崩掉
let docsHtml = '';
try { docsHtml = readFileSync(join(here, '..', 'docs', 'index.html'), 'utf8'); } catch { }
const RAW_PREFIX = 'https://raw.githubusercontent.com/cy-2-u/rp/main/page/';
const API_BASE = 'https://api.cloudflare.com/client/v4';
const TOKEN = 'tok-abc-123';
const PASSWORD = 'pw-123';

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; }
  else { fail++; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

// ---------- mock fetch ----------
const realFetch = globalThis.fetch;
let calls = [], saved = {}, mock = {}, uploaded = null;

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}

// 魔改版标记配置（对照 worker.js 的 isModProject：PASSWORD 变量 + R2 绑定）
function modProjectConfig(name) {
  return {
    name,
    subdomain: { name },
    deployment_configs: {
      production: {
        env_vars: { RP_SYNC_PASSWORD: { type: 'plain_text', value: 'irrelevant' } },
        r2_buckets: { RP_SYNC_R2: { name: 'rphub' } },
      },
    },
  };
}
function plainProjectConfig(name) {
  return {
    name,
    subdomain: { name },
    deployment_configs: { production: { env_vars: { OTHER: { type: 'plain_text', value: 'x' } } } },
  };
}
// 已有自建桶绑定、缺密码的存量项目（对照存量补齐时「只补缺失键、不重绑」的语义）
function bindOnlyProjectConfig(name) {
  return {
    name,
    subdomain: { name },
    deployment_configs: { production: { r2_buckets: { RP_SYNC_R2: { name: 'zhaox-custom' } } } },
  };
}

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = init.method || 'GET';
  const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || '';
  const short = u.startsWith(API_BASE) ? u.slice(API_BASE.length) : u;
  const ctHeader = (init.headers && (init.headers['Content-Type'] || init.headers['content-type'])) || '';
  calls.push({ short, method, auth, ct: ctHeader });

  if (u.startsWith(RAW_PREFIX)) {
    const rel = decodeURIComponent(u.slice(RAW_PREFIX.length).split('?')[0]);
    try { return new Response(readFileSync(join(pageDir, rel))); }
    catch { return new Response('not found', { status: 404 }); }
  }

  if (short === '/accounts' && method === 'GET') {
    if (mock.accountsFail) return jsonResponse({ success: false, errors: [{ message: 'Invalid Token' }] }, 403);
    return jsonResponse({ success: true, result: [{ id: 'acc1', name: 'tester' }] });
  }
  if (short === '/accounts/acc1/r2/buckets/rphub' && method === 'GET') {
    if (mock.r2Exists) return jsonResponse({ success: true, result: { name: 'rp' } });
    return jsonResponse({ success: false, errors: [{ code: 10006, message: 'bucket not found' }] }, 404);
  }
  if (short === '/accounts/acc1/r2/buckets' && method === 'POST') {
    saved.bucketBody = JSON.parse(init.body);
    if (mock.r2Fail) return jsonResponse({ success: false, errors: [{ code: 10005, message: mock.r2Fail }] });
    return jsonResponse({ success: true, result: { name: 'rp' } });
  }
  if (u.endsWith('/pages/projects') && method === 'POST') {
    saved.createCalls = (saved.createCalls || 0) + 1;
    const body = JSON.parse(init.body);
    if (mock.projectConflict && saved.createCalls === 1) {
      return jsonResponse({ success: false, errors: [{ code: 8000006, message: 'project already exists' }] });
    }
    if (mock.projectConflict) saved.secondName = body.name;
    saved.projectBody = body;
    return jsonResponse({ success: true, result: { name: body.name, subdomain: { name: body.name } } });
  }
  if (u.endsWith('/pages/projects') && method === 'GET') {
    // 项目列表：mock.projects 为空数组 → 空列表；未设置 → 视为令牌无权限
    if (!mock.projects) return jsonResponse({ success: false, errors: [{ message: 'Authentication error' }] }, 403);
    return jsonResponse({ success: true, result: mock.projects });
  }
  if (/\/pages\/projects\/[^/]+$/.test(short) && method === 'GET') {
    // 单项目探测：mock.probe 显式指定；否则按名前缀：mod-* 魔改版、plain-* 普通、
    // bindonly-* 只有自建桶绑定；其余一律 404（视为全新安装）。
    const name = short.split('/').pop();
    if (mock.probeFail) return jsonResponse({ success: false, errors: [{ message: 'Authentication error' }] }, 403);
    if (mock.missing && mock.missing.includes(name)) {
      return jsonResponse({ success: false, errors: [{ code: 8000007, message: 'project not found' }] }, 404);
    }
    let probe = mock.probe && Object.prototype.hasOwnProperty.call(mock.probe, name) ? mock.probe[name] : null;
    if (!probe) {
      if (name.startsWith('mod-')) probe = modProjectConfig(name);
      else if (name.startsWith('plain-')) probe = plainProjectConfig(name);
      else if (name.startsWith('bindonly-')) probe = bindOnlyProjectConfig(name);
    }
    if (!probe) return jsonResponse({ success: false, errors: [{ code: 8000007, message: 'project not found' }] }, 404);
    return jsonResponse({ success: true, result: probe });
  }
  if (/\/pages\/projects\/[^/]+$/.test(short) && method === 'PATCH') {
    saved.patches = saved.patches || [];
    saved.patches.push(JSON.parse(init.body));
    return jsonResponse({ success: true, result: {} });
  }
  if (/\/pages\/projects\/[^/]+\/upload-token$/.test(short)) return jsonResponse({ success: true, result: { jwt: 'jwt-123' } });
  if (short === '/pages/assets/check-missing' && method === 'POST') {
    saved.checkAuth = saved.checkAuth || [];
    saved.checkAuth.push(auth);
    const body = JSON.parse(init.body);
    const missing = body.hashes.filter(h => !uploaded.has(h));
    return jsonResponse({ success: true, result: missing });
  }
  if (short === '/pages/assets/upload' && method === 'POST') {
    saved.uploadAuth = saved.uploadAuth || [];
    saved.uploadAuth.push(auth);
    const payload = JSON.parse(init.body);
    saved.uploadPayloads = saved.uploadPayloads || [];
    saved.uploadPayloads.push(payload);
    for (const e of payload) uploaded.add(e.key);
    return jsonResponse({ success: true, result: null });
  }
  if (short === '/pages/assets/upsert-hashes' && method === 'POST') {
    if (mock.upsertFail) return jsonResponse({ success: false, errors: [{ message: 'upsert failed' }] }, 500);
    return jsonResponse({ success: true, result: null });
  }
  if (/\/pages\/projects\/[^/]+\/deployments$/.test(short) && method === 'POST') {
    saved.deployAuth = saved.deployAuth || [];
    saved.deployAuth.push(auth);
    saved.deployCalls = (saved.deployCalls || 0) + 1;
    if (mock.deployTransientFails) {
      mock.deployTransientFails -= 1;
      return jsonResponse({ success: false, errors: [{ code: 8000000, message: 'transient deployment error' }] }, 500);
    }
    const ct = (init.headers && (init.headers['Content-Type'] || init.headers['content-type'])) || '';
    const bm = /boundary=([^;\s]+)/.exec(ct);
    const text = new TextDecoder('utf8').decode(init.body);
    saved.deployRaw = text;
    const parts = text.split('--' + (bm ? bm[1] : '@@none@@'));
    const manifestPart = parts.find(p => p.includes('name="manifest"'));
    const branchPart = parts.find(p => p.includes('name="branch"'));
    const workerPart = parts.find(p => p.includes('name="_worker.bundle"'));
    saved.deployManifests = saved.deployManifests || [];
    saved.deployCommitDirty = saved.deployCommitDirty || [];
    saved.deployCommitDirty.push(parts.some(p => p.includes('name="commit_dirty"')) ? 'true' : null);
    saved.deployBranches = saved.deployBranches || [];
    saved.deployWorkers = saved.deployWorkers || [];
    try {
      saved.deployManifests.push(JSON.parse(manifestPart.split('\r\n\r\n')[1]));
    } catch { saved.deployManifests.push(null); }
    saved.deployBranches.push(branchPart ? branchPart.split('\r\n\r\n')[1].replace(/\r\n$/, '') : null);
    if (workerPart) {
      const seg = workerPart.split('\r\n\r\n');
      const innerText = seg.slice(1).join('\r\n\r\n').replace(/\r\n$/, '');
      const innerBoundary = /^--([^\r\n]+)/.exec(innerText);
      saved.deployMeta = saved.deployMeta || [];
      if (innerBoundary) {
        const innerParts = innerText.split('--' + innerBoundary[1]);
        const metaPart = innerParts.find(p => p.includes('name="metadata"'));
        const workerInner = innerParts.find(p => p.includes('name="_worker.js"'));
        try { saved.deployMeta.push(JSON.parse(metaPart.split('\r\n\r\n')[1])); } catch { saved.deployMeta.push(null); }
        const wSeg = workerInner.split('\r\n\r\n');
        saved.deployWorkers.push(wSeg.slice(1).join('\r\n\r\n').replace(/\r\n$/, ''));
      } else { saved.deployMeta.push(null); saved.deployWorkers.push(innerText); }
    } else { saved.deployMeta = saved.deployMeta || []; saved.deployWorkers.push(null); }
    return jsonResponse({ success: true, result: { id: 'dep' + saved.deployCalls, url: 'https://' + (short.split('/pages/projects/')[1] || '').split('/')[0] + '.pages.dev' } });
  }
  if (/\/deployments\/dep\d+$/.test(short)) {
    if (mock.pollFail) return jsonResponse({ success: false, errors: [{ message: 'Authentication error' }] }, 403);
    if (mock.deploymentPending) return jsonResponse({ success: true, result: { latest_stage: { name: 'deploy', status: 'running' } } });
    return jsonResponse({ success: true, result: { latest_stage: { name: 'deploy', status: 'success' } } });
  }

  return jsonResponse({ success: false, errors: [{ message: 'unexpected mock call: ' + method + ' ' + short }] }, 500);
};

async function oversizedBodyRequest(path, ip, contentLength) {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(4097)); },
    cancel() { cancelled = true; }
  }, { highWaterMark: 0 });
  const headers = { 'Content-Type': 'application/json', 'cf-connecting-ip': ip };
  if (contentLength) headers['Content-Length'] = contentLength;
  const request = new Request('http://deployer.local' + path, {
    method: 'POST', headers, body, duplex: 'half'
  });
  if (!contentLength) ok(request.headers.get('content-length') === null, `${path}: test request omits Content-Length`);
  const response = await worker.fetch(request);
  const data = await response.json();
  ok(response.status === 413 && /请求体过大/.test(data.error), `${path}: oversized streamed JSON is rejected`);
  ok(cancelled, `${path}: oversized request stream is cancelled`);
  ok(calls.length === 0, `${path}: oversized body rejected before external API calls`);
}

// ---------- 请求体上限覆盖无 Content-Length 的流式请求 ----------
for (const [path, ip] of [
  ['/api/deploy', 'ip-size-deploy'],
  ['/api/projects', 'ip-size-projects'],
  ['/api/project-check', 'ip-size-project-check'],
  ['/api/update', 'ip-size-update']
]) {
  calls = []; saved = {}; mock = {}; uploaded = new Set();
  await oversizedBodyRequest(path, ip);
  calls = []; saved = {}; mock = {}; uploaded = new Set();
  await oversizedBodyRequest(path, `${ip}-declared`, '4097');
}
{
  const baseBody = JSON.stringify({ token: '', padding: '' });
  const exactSizeBody = JSON.stringify({ token: '', padding: 'a'.repeat(4096 - new TextEncoder().encode(baseBody).byteLength) });
  ok(new TextEncoder().encode(exactSizeBody).byteLength === 4096, 'boundary fixture is exactly 4096 bytes');
  const request = new Request('http://deployer.local/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': 'ip-size-boundary' },
    body: exactSizeBody
  });
  const response = await worker.fetch(request);
  const data = await response.json();
  ok(response.status !== 413 && /令牌/.test(data.error), 'request at the 4096-byte boundary is accepted by the size guard');
}

async function deploy(body, ip, path = '/api/deploy', mockInit) {
  calls = []; saved = {}; mock = mockInit || {}; uploaded = new Set();
  const req = new Request('http://deployer.local' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip || ('ip-' + Math.random()) },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req);
  return { res, data: await res.json() };
}

// ---------- 1. 全新安装（账上无共享桶：先建桶再建项目，单次部署）----------
{
  const { res, data } = await deploy({ token: TOKEN, password: PASSWORD, projectName: 'test1' }, 'ip-main');
  ok(res.status === 200 && data.ok === true, '完整模式 ok', JSON.stringify(data));
  ok(data.url === 'https://test1.pages.dev' && data.projectName === 'test1', '返回网址与项目名');
  ok(data.mode === 'full', '模式标记 full');
  ok(data.passwordApplied === true && !data.password, '自定义密码：passwordApplied=true 且不回传密码');

  // 序列：探测账号 → 探测项目(404) → 探测桶 → 建桶 → 建项目 → PATCH → 单次部署
  ok(calls[0].short === '/accounts' && calls[0].method === 'GET', '第一步探测账号');
  const bucketIdx = calls.findIndex(c => c.method === 'POST' && c.short.endsWith('/r2/buckets'));
  const projectIdx = calls.findIndex(c => c.method === 'POST' && c.short === '/accounts/acc1/pages/projects');
  ok(bucketIdx > -1 && projectIdx > bucketIdx, '先建桶再建项目（R2 未开通时不留半成品）');
  const patchIdx = calls.findIndex(c => c.method === 'PATCH' && /\/pages\/projects\/test1$/.test(c.short));
  const deployIdx = calls.findIndex(c => c.method === 'POST' && c.short === '/accounts/acc1/pages/projects/test1/deployments');
  ok(patchIdx > -1 && patchIdx < deployIdx, 'PATCH 在部署之前');
  ok(saved.deployCalls === 1, '只部署一次', String(saved.deployCalls));
  ok(calls.some(c => c.short === '/accounts/acc1/r2/buckets/rphub'), '先探测固定桶 rphub');

  // 建桶固定名
  ok(saved.bucketBody && saved.bucketBody.name === 'rphub', '存储桶名固定为 rphub', JSON.stringify(saved.bucketBody));

  // PATCH 形状（全新项目密码与绑定都缺，一次写入）
  ok(saved.patches && saved.patches.length === 1, 'PATCH 一次');
  const pc = saved.patches[0].deployment_configs.production;
  ok(pc.env_vars.RP_SYNC_PASSWORD.value === PASSWORD && pc.env_vars.RP_SYNC_PASSWORD.type === 'plain_text', '文本密码变量');
  ok(pc.r2_buckets.RP_SYNC_R2.name === 'rphub', 'R2 绑定');

  // 资产一次上传到位
  ok(saved.uploadPayloads && saved.uploadPayloads.length === 1, '资产只上传一次', String(saved.uploadPayloads && saved.uploadPayloads.length));
  ok(saved.uploadPayloads[0].length === 10, '10 个资产文件（不含 _worker.js）');

  // 鉴权分离
  ok(saved.checkAuth.every(a => a === 'Bearer jwt-123') && saved.uploadAuth.every(a => a === 'Bearer jwt-123'), '资产端点用 upload JWT');
  ok(saved.deployAuth.every(a => a === 'Bearer ' + TOKEN), 'deployment 用 API 令牌');
  ok(!JSON.stringify(data).includes(TOKEN), '响应不回显令牌');

  // 第一次 deployment 的 multipart 形状（手动构造体）
  const manifest = saved.deployManifests[0];
  ok(!!manifest, 'deployment multipart 含 manifest');
  ok(saved.deployRaw.includes(JSON.stringify(manifest) + '\r\n--'), 'manifest 部件后有 CRLF（服务端 multipart 严格解析必需）');
  const keys = Object.keys(manifest).sort();
  ok(JSON.stringify(keys) === JSON.stringify(['/_headers', '/_routes.json', '/adapter/rp-hub-v2.js', '/client.js', '/config.json', '/core.js', '/gallery.html', '/gallery.js', '/images.js', '/sync.js']), 'manifest 键（含前导斜杠、无 _worker.js）');
  ok(Object.values(manifest).every(h => /^[0-9a-f]{32}$/.test(h)), 'manifest 哈希格式');
  ok(saved.deployBranches[0] === null, '不含 branch 字段（API 会拒绝）');
  ok(saved.deployCommitDirty && saved.deployCommitDirty[0] === 'true', '含 commit_dirty=true');
  ok(saved.deployMeta && saved.deployMeta[0] && saved.deployMeta[0].main_module === '_worker.js', '内层 metadata main_module');
  ok(saved.deployWorkers[0] === readFileSync(join(pageDir, '_worker.js'), 'utf8'), '_worker.bundle 内层模块与 page/_worker.js 一致');
  ok(calls.some(c => (c.ct || '').includes('multipart/form-data; boundary=')), 'deployment 带 multipart boundary');
  const byContent = saved.uploadPayloads[0].find(e => e.value === Buffer.from(readFileSync(join(pageDir, 'core.js'))).toString('base64'));
  ok(!!byContent, 'core.js 内容与仓库一致');
}

// ---------- 2. 新建项目 + 共享桶已存在：跳过建桶但仍写密码与绑定 ----------
{
  const { data } = await deploy({ token: TOKEN, password: PASSWORD, projectName: 'test2' }, 'ip-update', '/api/deploy', { r2Exists: true });
  ok(data.ok === true && data.mode === 'full', '新建+共享桶已存在：mode=full', JSON.stringify(data));
  ok(saved.deployCalls === 1, '新建+共享桶：只部署一次', String(saved.deployCalls));
  ok(!saved.bucketBody, '新建+共享桶：不创建存储桶');
  ok(saved.patches && saved.patches.length === 1, '新建项目必须 PATCH 密码与绑定');
  const pc = saved.patches[0].deployment_configs.production;
  ok(pc.env_vars.RP_SYNC_PASSWORD.value === PASSWORD && pc.r2_buckets.RP_SYNC_R2.name === 'rphub', 'PATCH 形状正确');
}

// ---------- 2b. 存量魔改版项目：零 PATCH 零建桶（自建桶项目重跑不被重绑）----------
{
  const { data } = await deploy({ token: TOKEN, password: PASSWORD, projectName: 'mod-exist' }, 'ip-update2', '/api/deploy', {});
  ok(data.ok === true && data.mode === 'update', '存量魔改版：mode=update', JSON.stringify(data));
  ok(data.passwordApplied === false && data.password === 'irrelevant', '存量魔改版：回传已有密码且不声称修改');
  ok(saved.deployCalls === 1, '存量魔改版：只部署一次', String(saved.deployCalls));
  ok(!saved.patches, '存量魔改版：不改配置（密码保持用户已设值）');
  ok(!calls.some(c => c.short.includes('/r2/buckets')), '存量魔改版：完全不碰 R2 桶（不探测不建桶）');
  ok(!calls.some(c => c.method === 'POST' && c.short === '/accounts/acc1/pages/projects'), '存量魔改版：不重建项目');
}

// ---------- 2c. 存量非魔改版项目：补齐密码与 R2 绑定后正常部署（修复「部署成功却没有 R2」）----------
{
  const { data } = await deploy({ token: TOKEN, password: PASSWORD, projectName: 'plain-fix' }, 'ip-update3', '/api/deploy', {});
  ok(data.ok === true && data.mode === 'full', '存量补齐：mode=full', JSON.stringify(data));
  ok(!calls.some(c => c.method === 'POST' && c.short === '/accounts/acc1/pages/projects'), '存量补齐：不重建项目');
  ok(saved.bucketBody && saved.bucketBody.name === 'rphub', '存量补齐：账上无共享桶时先建桶');
  ok(saved.patches && saved.patches.length === 1, '存量补齐：PATCH 一次');
  const pc = saved.patches[0].deployment_configs.production;
  ok(pc.env_vars && Object.keys(pc.env_vars).length === 1 && pc.env_vars.RP_SYNC_PASSWORD.value === PASSWORD, '存量补齐：只补密码键（不重写 OTHER）');
  ok(pc.r2_buckets && Object.keys(pc.r2_buckets).length === 1 && pc.r2_buckets.RP_SYNC_R2.name === 'rphub', '存量补齐：只补 R2 绑定键');
  ok(saved.deployCalls === 1, '存量补齐：部署一次', String(saved.deployCalls));
}

// ---------- 2d. 存量项目已有自建桶绑定、缺密码：只补密码、不重绑、不建桶 ----------
{
  const { data } = await deploy({ token: TOKEN, password: PASSWORD, projectName: 'bindonly-fix' }, 'ip-update5', '/api/deploy', {});
  ok(data.ok === true && data.mode === 'full', '自建桶补齐：mode=full', JSON.stringify(data));
  ok(!calls.some(c => c.short.includes('/r2/buckets')), '自建桶补齐：不探测也不建桶');
  const pc = saved.patches[0].deployment_configs.production;
  ok(Object.keys(pc.env_vars).length === 1 && pc.env_vars.RP_SYNC_PASSWORD.value === PASSWORD, '自建桶补齐：只补密码键');
  ok(!pc.r2_buckets, '自建桶补齐：不写 r2_buckets 键（绑定原样保留）');
  ok(saved.deployCalls === 1, '自建桶补齐：部署一次', String(saved.deployCalls));
}

// ---------- 2e. 存量魔改版项目留空密码重跑：成功且不改密码 ----------
{
  const { data } = await deploy({ token: TOKEN, projectName: 'mod-nopw' }, 'ip-update6', '/api/deploy', {});
  ok(data.ok === true && data.mode === 'update', '存量魔改版留空密码：mode=update', JSON.stringify(data));
  ok(data.passwordApplied === false && data.password === 'irrelevant', '存量魔改版留空密码：不声称设置密码并回传原密码');
  ok(!saved.patches, '存量魔改版留空密码：不改配置');
  ok(saved.deployCalls === 1, '存量魔改版留空密码：部署一次');
}

// ---------- 2e2. 加密变量不可读：更新成功但不回传密码 ----------
{
  const secretProj = modProjectConfig('mod-secret');
  secretProj.deployment_configs.production.env_vars.RP_SYNC_PASSWORD = { type: 'secret_text' };
  const { data } = await deploy({ token: TOKEN, projectName: 'mod-secret' }, 'ip-update7', '/api/update', { probe: { 'mod-secret': secretProj } });
  ok(data.ok === true && data.password === '', '加密变量：更新成功且不回传密码', JSON.stringify(data));
}

// ---------- 2f. 全新部署留空密码：自动生成并随响应回传 ----------
{
  const { data } = await deploy({ token: TOKEN, projectName: 'auto1' }, 'ip-autopw', '/api/deploy', { r2Exists: true });
  ok(data.ok === true && data.mode === 'full' && data.passwordApplied === true, '留空密码自动生成：ok + passwordApplied', JSON.stringify(data));
  ok(typeof data.password === 'string' && /^[abcdefghjkmnpqrstuvwxyz23456789]{14}$/.test(data.password), '自动密码格式', String(data.password));
  const pc = saved.patches[0].deployment_configs.production;
  ok(pc.env_vars.RP_SYNC_PASSWORD.value === data.password, 'PATCH 写入自动生成的密码');
  ok(!JSON.stringify(saved.uploadPayloads || []).includes(data.password), '自动密码不出现在资产内容');
}

// ---------- 2g. 探测项目非 404 错误：直接报错，不建项目 ----------
{
  const { data } = await deploy({ token: TOKEN, password: PASSWORD, projectName: 'test-probe' }, 'ip-probefail', '/api/deploy', { probeFail: true });
  ok(data.ok === false && /读取项目失败/.test(data.error), '探测非 404 错误直接报错', JSON.stringify(data));
  ok(/权限不足/.test(data.error), '探测权限错误附带中文提示');
  ok(!calls.some(c => c.method === 'POST' && c.short === '/accounts/acc1/pages/projects'), '探测失败：不创建项目');
  ok(saved.deployCalls === undefined, '探测失败：不部署');
}

// ---------- 2h. 轮询遇到 4xx：立即报错，不拖满 30 秒 ----------
{
  const { data } = await deploy({ token: TOKEN, projectName: 'mod-pollfail' }, 'ip-pollfail', '/api/update', { pollFail: true });
  ok(data.ok === false && /读取部署状态失败/.test(data.error), '轮询 4xx 直接报错', JSON.stringify(data));
  const polls = calls.filter(c => /\/deployments\/dep\d+$/.test(c.short));
  ok(polls.length === 1, '轮询 4xx 不继续轮询', String(polls.length));
}

// ---------- 2i. 资产登记失败：中止部署 ----------
{
  const { data } = await deploy({ token: TOKEN, password: PASSWORD, projectName: 'test-upsert' }, 'ip-upsert', '/api/deploy', { r2Exists: true, upsertFail: true });
  ok(data.ok === false && /登记资产失败/.test(data.error), 'upsert-hashes 失败被检查', JSON.stringify(data));
  ok(saved.deployCalls === undefined, 'upsert 失败不创建部署');
}

// ---------- 3. R2 未开通：建桶先于建项目，账号不留半成品 ----------
{
  calls = []; saved = {}; mock = { r2Fail: 'You must purchase the R2 plan before creating buckets' }; uploaded = new Set();
  const req = new Request('http://deployer.local/api/deploy', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': 'ip-r2' },
    body: JSON.stringify({ token: TOKEN, password: PASSWORD, projectName: 'test3' }),
  });
  const res = await worker.fetch(req);
  const data = await res.json();
  ok(data.ok === false && data.code === 'R2_NOT_ENABLED', 'R2 未开通 → R2_NOT_ENABLED', JSON.stringify(data));
  ok(!calls.some(c => c.method === 'POST' && c.short === '/accounts/acc1/pages/projects'), 'R2 未开通：项目未被创建');
  ok(saved.deployCalls === undefined, 'R2 未开通：没有任何部署');
}

// ---------- 4. 项目重名：本账号没有 → 自动换后缀 ----------
{
  calls = []; saved = {}; mock = { projectConflict: true }; uploaded = new Set();
  const req = new Request('http://deployer.local/api/deploy', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': 'ip-conflict' },
    body: JSON.stringify({ token: TOKEN, password: PASSWORD, projectName: 'name1' }),
  });
  const res = await worker.fetch(req);
  const data = await res.json();
  ok(data.ok === true && data.projectName === saved.secondName && data.projectName !== 'name1', '重名自动换后缀', JSON.stringify(data));
  ok(data.url === 'https://' + saved.secondName + '.pages.dev', '换后缀后网址一致');
}

// ---------- 5. 令牌无效 ----------
{
  calls = []; saved = {}; mock = { accountsFail: true }; uploaded = new Set();
  const req = new Request('http://deployer.local/api/deploy', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': 'ip-bad' },
    body: JSON.stringify({ token: TOKEN, password: PASSWORD, projectName: 'test4' }),
  });
  const data = await (await worker.fetch(req)).json();
  ok(data.ok === false && /令牌/.test(data.error), '令牌无效提示', JSON.stringify(data));
}

// ---------- 6. 缺参 ----------
{
  const req = new Request('http://deployer.local/api/deploy', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': 'ip-empty' },
    body: JSON.stringify({ token: '' }),
  });
  const data = await (await worker.fetch(req)).json();
  ok(data.ok === false && /令牌/.test(data.error), '缺参提示');
}

// ---------- 6b. 项目名必填 ----------
{
  const req = new Request('http://deployer.local/api/deploy', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': 'ip-noname' },
    body: JSON.stringify({ token: TOKEN, password: PASSWORD }),
  });
  const data = await (await worker.fetch(req)).json();
  ok(data.ok === false && /项目名/.test(data.error), '项目名必填提示', JSON.stringify(data));
}

// ---------- 7. OPTIONS CORS ----------
{
  const req = new Request('http://deployer.local/api/deploy', { method: 'OPTIONS', headers: { 'Origin': 'https://cy-2-u.github.io' } });
  const res = await worker.fetch(req);
  ok(res.status === 204 && res.headers.get('access-control-allow-origin') === 'https://cy-2-u.github.io', 'OPTIONS 预检');
}

// ---------- 8. 限速 ----------
{
  let hit429 = false;
  for (let i = 0; i < 12; i++) {
    const req = new Request('http://deployer.local/api/deploy', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': 'ip-rate' },
      body: JSON.stringify({ token: 'x', password: 'y' }),
    });
    const res = await worker.fetch(req);
    if (res.status === 429) { hit429 = true; break; }
  }
  ok(hit429, '同 IP 限速 429');
}

// ---------- 9. 部署 POST 瞬态错误自动重试（对齐 wrangler 8000000 重试语义） ----------
{
  calls = []; saved = {}; mock = { r2Exists: true, deployTransientFails: 1 }; uploaded = new Set();
  const req = new Request('http://deployer.local/api/deploy', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': 'ip-retry' },
    body: JSON.stringify({ token: TOKEN, password: PASSWORD, projectName: 'test9' }),
  });
  const res = await worker.fetch(req);
  const data = await res.json();
  ok(data.ok === true, '瞬态 500/8000000 重试后部署成功', JSON.stringify(data));
  ok(saved.deployCalls === 2, '部署 POST 共两次（1 失败 + 1 成功）', String(saved.deployCalls));
}

// ---------- 10. /api/projects 项目列表 ----------
{
  {
    const { data } = await deploy({ token: TOKEN }, 'ip-list1', '/api/projects', { accountsFail: true });
    ok(data.ok === false && /令牌/.test(data.error), '列表：令牌无效提示', JSON.stringify(data));
  }
  {
    calls = []; saved = {}; mock = {}; uploaded = new Set();
    const { data } = await deploy({ token: '' }, 'ip-list2', '/api/projects');
    ok(data.ok === false && /令牌/.test(data.error), '列表：缺令牌提示', JSON.stringify(data));
  }
  {
    // 混合列表：只有魔改版项目被标记
    const { data } = await deploy({ token: TOKEN }, 'ip-list3', '/api/projects',
      { projects: [modProjectConfig('mod-a'), plainProjectConfig('plain-b'), { name: 'nobind-c' }] });
    ok(data.ok === true && Array.isArray(data.projects) && data.projects.length === 3, '列表：返回全部项目', JSON.stringify(data));
    const byName = Object.fromEntries(data.projects.map(p => [p.name, p]));
    ok(byName['mod-a'].isMod === true && byName['mod-a'].domain === 'mod-a.pages.dev', '列表：魔改版标记 + 域名');
    ok(byName['plain-b'].isMod === false, '列表：非魔改版（有变量无 R2 绑定）');
    ok(byName['nobind-c'].isMod === false, '列表：空配置项目不算魔改版');
    ok(!JSON.stringify(data).includes('irrelevant'), '列表：不回传变量值');
    // 请求只打账号探测 + 列表两个端点
    ok(calls.length === 2 && calls.some(c => c.short === '/accounts') && calls.some(c => c.short.endsWith('/pages/projects') && c.method === 'GET'),
      '列表：请求序列为账号探测 + 项目列表');
  }
  {
    const { data } = await deploy({ token: TOKEN }, 'ip-list4', '/api/projects', { projects: [] });
    ok(data.ok === true && data.projects.length === 0, '列表：空列表 ok', JSON.stringify(data));
  }
}

// ---------- 11. /api/project-check 实时项目检查 ----------
{
  {
    const { data } = await deploy({ token: TOKEN, projectName: 'mod-check' }, 'ip-check1', '/api/project-check');
    ok(data.ok === true && data.isMod === true, '项目检查：魔改版项目返回 isMod=true', JSON.stringify(data));
    ok(calls.some(c => c.short === '/accounts/acc1/pages/projects/mod-check' && c.method === 'GET'), '项目检查：读取目标项目配置');
  }
  {
    const { data } = await deploy({ token: TOKEN, projectName: 'plain-check' }, 'ip-check2', '/api/project-check');
    ok(data.ok === true && data.isMod === false, '项目检查：普通项目返回 isMod=false', JSON.stringify(data));
  }
  {
    const { data } = await deploy({ token: TOKEN, projectName: 'missing-check' }, 'ip-check3', '/api/project-check', { missing: ['missing-check'] });
    ok(data.ok === false && /读取项目配置失败/.test(data.error), '项目检查：不存在项目返回错误', JSON.stringify(data));
  }
}

// ---------- 12. /api/update 更新流程 ----------
{
  {
    calls = []; saved = {}; uploaded = new Set();
    const { data } = await deploy({ token: TOKEN, projectName: 'mod-up' }, 'ip-up1', '/api/update');
    ok(data.ok === true && data.url === 'https://mod-up.pages.dev' && data.projectName === 'mod-up', '更新：ok + 网址', JSON.stringify(data));
    ok(data.password === 'irrelevant', '更新：回传已有访问密码', JSON.stringify(data));
    ok(saved.deployCalls === 1, '更新：只部署一次', String(saved.deployCalls));
    ok(!saved.bucketBody, '更新：不创建存储桶');
    ok(!saved.patches, '更新：不改配置（密码保持用户已设值）');
    ok(saved.deployWorkers[0] === readFileSync(join(pageDir, '_worker.js'), 'utf8'), '更新：_worker.js 与仓库一致');
    const manifest = saved.deployManifests[0];
    ok(!!manifest && JSON.stringify(Object.keys(manifest).sort()) === JSON.stringify(['/_headers', '/_routes.json', '/adapter/rp-hub-v2.js', '/client.js', '/config.json', '/core.js', '/gallery.html', '/gallery.js', '/images.js', '/sync.js']), '更新：manifest 键一致');
    ok(!JSON.stringify(data).includes(TOKEN), '更新：响应不回显令牌');
    ok(calls.some(c => c.short === '/accounts/acc1/pages/projects/mod-up' && c.method === 'GET'), '更新：先探测项目配置');
  }
  {
    // 非魔改版项目拒绝更新（服务端兜底）
    calls = []; saved = {}; uploaded = new Set();
    const { data } = await deploy({ token: TOKEN, projectName: 'plain-up' }, 'ip-up2', '/api/update');
    ok(data.ok === false && /不是魔改版/.test(data.error), '更新：非魔改版被拒', JSON.stringify(data));
    ok(saved.deployCalls === undefined, '更新：拒绝时不触发部署');
  }
  {
    // 项目不存在
    const { data } = await deploy({ token: TOKEN, projectName: 'zzz-missing' }, 'ip-up3', '/api/update',
      { missing: ['zzz-missing'] });
    ok(data.ok === false && /读取项目配置失败/.test(data.error), '更新：项目不存在报错', JSON.stringify(data));
  }
  {
    // 拉取 raw 文件失败
    calls = []; saved = {}; uploaded = new Set();
    mock = {};
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(RAW_PREFIX)) return new Response('nope', { status: 404 });
      return origFetch(url, init);
    };
    const { data } = await deploy({ token: TOKEN, projectName: 'mod-rawfail' }, 'ip-up4', '/api/update');
    globalThis.fetch = origFetch;
    ok(data.ok === false && /拉取部署文件失败/.test(data.error), '更新：raw 拉取失败提示', JSON.stringify(data));
  }
}

// ---------- 13. 部署轮询超时与页面按钮状态 ----------
{
  const { data } = await deploy({ token: TOKEN, projectName: 'mod-pending' }, 'ip-pending', '/api/update', { deploymentPending: true });
  const polls = calls.filter(c => /\/deployments\/dep\d+$/.test(c.short));
  ok(data.ok === false && /部署仍在进行中/.test(data.error), '更新：轮询超时提示仍在部署', JSON.stringify(data));
  ok(polls.length >= 6, '更新：截止前持续轮询部署状态', String(polls.length));
  if (docsHtml) ok(docsHtml.includes("document.querySelectorAll('.proj-item').forEach(b => { b.disabled = false; });"),
    '更新：失败或待确认后恢复项目列表按钮状态');
}

 globalThis.fetch = realFetch;
console.log(`test-flow: ${pass} pass, ${fail} fail`);
if (fail > 0) process.exit(1);
