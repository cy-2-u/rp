/* blake3-begin */
const IV = new Int32Array([
  0x6a09e667 | 0, 0xbb67ae85 | 0, 0x3c6ef372 | 0, 0xa54ff53a | 0,
  0x510e527f | 0, 0x9b05688c | 0, 0x1f83d9ab | 0, 0x5be0cd19 | 0,
]);
const PERM = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const F_CHUNK_START = 1, F_CHUNK_END = 2, F_PARENT = 4, F_ROOT = 8;

function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) | 0; }

function g(s, a, b, c, d, mx, my) {
  s[a] = (s[a] + s[b] + mx) | 0; s[d] = rotr(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) | 0;      s[b] = rotr(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b] + my) | 0; s[d] = rotr(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) | 0;      s[b] = rotr(s[b] ^ s[c], 7);
}

function compress(cv, blockWords, counter, blockLen, flags) {
  const s = new Int32Array(16);
  for (let i = 0; i < 8; i++) { s[i] = cv[i]; s[i + 8] = IV[i]; }
  s[12] = counter | 0;
  s[13] = Math.floor(counter / 4294967296) | 0;
  s[14] = blockLen | 0;
  s[15] = flags | 0;
  for (let r = 0; r < 7; r++) {
    g(s, 0, 4, 8, 12, blockWords[0], blockWords[1]);
    g(s, 1, 5, 9, 13, blockWords[2], blockWords[3]);
    g(s, 2, 6, 10, 14, blockWords[4], blockWords[5]);
    g(s, 3, 7, 11, 15, blockWords[6], blockWords[7]);
    g(s, 0, 5, 10, 15, blockWords[8], blockWords[9]);
    g(s, 1, 6, 11, 12, blockWords[10], blockWords[11]);
    g(s, 2, 7, 8, 13, blockWords[12], blockWords[13]);
    g(s, 3, 4, 9, 14, blockWords[14], blockWords[15]);
    if (r < 6) {
      const nm = new Int32Array(16);
      for (let i = 0; i < 16; i++) nm[i] = blockWords[PERM[i]];
      blockWords = nm;
    }
  }
  for (let i = 0; i < 8; i++) { s[i] ^= s[i + 8]; s[i + 8] ^= cv[i]; }
  return s;
}

function blockWordsFrom(bytes, off, len) {
  const w = new Uint32Array(16);
  for (let i = 0; i < len; i++) w[i >> 2] |= bytes[off + i] << ((i & 3) * 8);
  return w;
}

function chunkCV(input, start, len, counter) {
  let cv = IV;
  const nBlocks = Math.ceil(len / 64);
  for (let b = 0; b < nBlocks; b++) {
    const off = start + b * 64;
    const bl = Math.min(64, len - b * 64);
    let f = 0;
    if (b === 0) f |= F_CHUNK_START;
    if (b === nBlocks - 1) f |= F_CHUNK_END;
    cv = compress(cv, blockWordsFrom(input, off, bl), counter, bl, f).slice(0, 8);
  }
  return cv;
}

function parentCV(left, right) {
  const block = new Uint32Array(16);
  for (let i = 0; i < 8; i++) { block[i] = left[i] >>> 0; block[i + 8] = right[i] >>> 0; }
  return compress(IV, block, 0, 64, F_PARENT).slice(0, 8);
}

function blake3Hex(input) {
  const total = input.length;
  const chunkCount = Math.max(1, Math.ceil(total / 1024));

  const stack = [];
  for (let i = 0; i < chunkCount - 1; i++) {
    const cv = chunkCV(input, i * 1024, 1024, i);
    let t = i + 1;
    let cur = cv;
    while ((t & 1) === 0) { cur = parentCV(stack.pop(), cur); t >>>= 1; }
    stack.push(cur);
  }

  const lastIdx = chunkCount - 1;
  const start = lastIdx * 1024;
  const len = total - start;
  let cv = IV.slice();
  let lastState;
  if (len === 0) {
    lastState = { cv, block: new Uint32Array(16), blockLen: 0, flags: F_CHUNK_START | F_CHUNK_END };
  } else {
    const nBlocks = Math.ceil(len / 64);
    for (let b = 0; b < nBlocks; b++) {
      const off = start + b * 64;
      const bl = Math.min(64, len - b * 64);
      const words = blockWordsFrom(input, off, bl);
      let f = 0;
      if (b === 0) f |= F_CHUNK_START;
      if (b === nBlocks - 1) f |= F_CHUNK_END;
      if (b === nBlocks - 1) {
        lastState = { cv, block: words, counter: lastIdx, blockLen: bl, flags: f };
      } else {
        cv = compress(cv, words, lastIdx, bl, f).slice(0, 8);
      }
    }
  }

  let state = lastState;
  while (stack.length) {
    const left = stack.pop();
    const right = compress(state.cv, state.block, state.counter, state.blockLen, state.flags).slice(0, 8);
    const pb = new Uint32Array(16);
    for (let i = 0; i < 8; i++) { pb[i] = left[i] >>> 0; pb[i + 8] = right[i] >>> 0; }
    state = { cv: IV.slice(), block: pb, counter: 0, blockLen: 64, flags: F_PARENT };
  }

  const out = compress(state.cv, state.block, state.counter, state.blockLen, state.flags | F_ROOT);
  let hex = '';
  for (let i = 0; i < 8; i++) {
    const w = out[i] >>> 0;
    for (let k = 0; k < 4; k++) hex += ((w >>> (8 * k)) & 0xff).toString(16).padStart(2, '0');
  }
  return hex;
}
/* blake3-end */

const REPO_OWNER = 'cy-2-u';
const REPO_REPO = 'rp';
const REPO_BRANCH = 'main';
const REPO_DIR = 'page';
const ASSETS = [
  { path: 'core.js', ext: 'js', type: 'application/javascript' },
  { path: 'client.js', ext: 'js', type: 'application/javascript' },
  { path: 'sync.js', ext: 'js', type: 'application/javascript' },
  { path: 'images.js', ext: 'js', type: 'application/javascript' },
  { path: 'gallery.js', ext: 'js', type: 'application/javascript' },
  { path: 'adapter/rp-hub-v2.js', ext: 'js', type: 'application/javascript' },
  { path: 'config.json', ext: 'json', type: 'application/json' },
  { path: 'gallery.html', ext: 'html', type: 'text/html; charset=utf-8' },
  { path: '_routes.json', ext: 'json', type: 'application/json' },
  { path: '_headers', ext: 'txt', type: 'text/plain; charset=utf-8' },
];
const WORKER_FILE = '_worker.js';
const R2_NAME = 'rphub';
const R2_BINDING = 'RP_SYNC_R2';
const PASSWORD_VAR = 'RP_SYNC_PASSWORD';
const API = 'https://api.cloudflare.com/client/v4';
const RAW_BASE = `https://raw.githubusercontent.com/${REPO_OWNER}/${REPO_REPO}/${REPO_BRANCH}/${REPO_DIR}/`;
const FRONTEND_URL = 'https://cy-2-u.github.io/rp/';
const REQUEST_MAX_BYTES = 4096;
const CF_REQUEST_TIMEOUT_MS = 15 * 1000;
const DEPLOY_POLL_DEADLINE_MS = 30 * 1000;
const DEPLOY_POLL_INTERVAL_MS = 1500;

function json(data, status, origin) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return new Response(JSON.stringify(data), { status: status || 200, headers });
}

async function readJsonBody(request) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > REQUEST_MAX_BYTES) {
    try { await request.body?.cancel(); } catch (_) { }
    const error = new Error('请求体过大。');
    error.status = 413;
    throw error;
  }
  const reader = request.body?.getReader();
  if (!reader) throw new Error('请求格式错误。');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > REQUEST_MAX_BYTES) {
        const error = new Error('请求体过大。');
        error.status = 413;
        throw error;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    try { await reader.cancel(); } catch (_) { }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function requestBodyError(error, origin) {
  const tooLarge = error?.status === 413;
  return json(
    { ok: false, error: tooLarge ? '请求体过大。' : '请求格式错误。' },
    tooLarge ? 413 : 200,
    origin
  );
}

function bytesToBase64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
  }
  return btoa(s);
}

function pageHash(bytes, ext) {
  const input = new TextEncoder().encode(bytesToBase64(bytes) + ext);
  return blake3Hex(input).slice(0, 32);
}

async function cfApi(token, path, init) {
  init = init || {};
  let r;
  try {
    r = await fetch(API + path, {
      ...init,
      headers: { Authorization: 'Bearer ' + token, ...(init.headers || {}) },
      signal: AbortSignal.timeout(CF_REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    return { ok: false, status: 0, errors: [{ message: '网络异常' }] };
  }
  let data = null;
  try { data = await r.json(); } catch (e) {  }
  const ok = r.ok && data && data.success === true;
  return { ok, status: r.status, result: data ? data.result : undefined, errors: (data && data.errors) || [] };
}

function cfErrorText(errors) {
  const text = errors.map(e => (e && e.message) ? String(e.message) : JSON.stringify(e)).join('; ') || '未知错误';
  return /authentication error|unauthorized|not authorized|forbidden|permission/i.test(text)
    ? text + '（令牌权限不足：请按「创建令牌」教程用「编辑 Cloudflare Workers」模板重新创建令牌）'
    : text;
}

async function resolveAccount(token) {
  const acc = await cfApi(token, '/accounts');
  if (!acc.ok || !Array.isArray(acc.result) || acc.result.length === 0) {
    const detail = cfErrorText(acc.errors);
    return { error: '令牌无效或没有可访问的账号。' + (detail && detail !== '未知错误' ? ' ' + detail : '') };
  }
  return { accountId: acc.result[0].id };
}

// 自动生成的访问密码：去掉 0/o/1/l/i 等易混淆字符，31 字符表无重复，14 位约 69 bit 熵。
function generatePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < 14) {
    const bytes = new Uint8Array(14);
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (b < limit && out.length < 14) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

function randomSuffix(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  let s = '';
  for (const b of a) s += 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36];
  return s;
}

function sanitizeProjectName(name) {
  return String(name || '').toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/g, '');
}

function projectDomain(projectResult, fallbackName) {
  const r = projectResult || {};
  let s = r.subdomain;
  if (s && typeof s === 'object' && typeof s.name === 'string') s = s.name;
  if (typeof s === 'string' && s.includes('.pages.dev')) return s;
  if (Array.isArray(r.domains) && r.domains.length) return r.domains[0];
  return fallbackName + '.pages.dev';
}

// 魔改版标记：生产配置里同时有同步密码变量与 R2 绑定（只有本部署器会写入，
// 手搭项目没有）。只检查键名是否存在；密码值由 projectPassword 单独读取。
function isModProject(projectResult) {
  const prod = projectResult && projectResult.deployment_configs && projectResult.deployment_configs.production;
  return Boolean(prod
    && prod.env_vars && prod.env_vars[PASSWORD_VAR]
    && prod.r2_buckets && prod.r2_buckets[R2_BINDING]);
}

// 读取已有访问密码：只认部署器写入的 plain_text 变量，secret_text 或缺失返回空。
function projectPassword(projectResult) {
  const prod = projectResult && projectResult.deployment_configs && projectResult.deployment_configs.production;
  const v = prod && prod.env_vars && prod.env_vars[PASSWORD_VAR];
  return v && v.type === 'plain_text' && typeof v.value === 'string' ? v.value : '';
}

async function fetchDeployFiles() {
  try {
    const fetched = await Promise.all([
      fetch(RAW_BASE + WORKER_FILE, { signal: AbortSignal.timeout(CF_REQUEST_TIMEOUT_MS) }),
      ...ASSETS.map(a => fetch(RAW_BASE + a.path, { signal: AbortSignal.timeout(CF_REQUEST_TIMEOUT_MS) })),
    ]);
    const bad = fetched.find(r => !r.ok);
    if (bad) return { error: `拉取部署文件失败（HTTP ${bad.status}），请稍后再试。` };
    const workerBytes = new Uint8Array(await fetched[0].arrayBuffer());
    if (!workerBytes.length) return { error: '拉取 _worker.js 为空。' };
    const assetFiles = await Promise.all(ASSETS.map(async (a, i) => {
      const bytes = new Uint8Array(await fetched[i + 1].arrayBuffer());
      if (!bytes.length) throw new Error(`拉取 ${a.path} 为空。`);
      return { path: a.path, ext: a.ext, type: a.type, bytes };
    }));
    return { workerBytes, assetFiles };
  } catch (e) {
    return { error: e && e.message ? e.message : '拉取部署文件失败。' };
  }
}

async function uploadDeployment(token, accountId, projectName, workerBytes, assetFiles) {
  const assetHashes = new Map(assetFiles.map(f => ['/' + f.path, pageHash(f.bytes, f.ext)]));

  const jwtRes = await cfApi(token, `/accounts/${accountId}/pages/projects/${projectName}/upload-token`);
  if (!jwtRes.ok || !jwtRes.result || !jwtRes.result.jwt) {
    return { error: '获取上传令牌失败：' + cfErrorText(jwtRes.errors) };
  }
  const jwt = jwtRes.result.jwt;
  const check = await cfApi(token, `/pages/assets/check-missing`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [...assetHashes.values()] }),
  });
  if (!check.ok) return { error: '检查资产失败：' + cfErrorText(check.errors) };
  const missing = new Set(Array.isArray(check.result) ? check.result : []);
  const needUpload = assetFiles.filter(f => missing.has(assetHashes.get('/' + f.path)));
  if (needUpload.length) {
    const up = await cfApi(token, `/pages/assets/upload`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
      body: JSON.stringify(needUpload.map(f => ({
        key: assetHashes.get('/' + f.path),
        value: bytesToBase64(f.bytes),
        metadata: { contentType: f.type },
        base64: true,
      }))),
    });
    if (!up.ok) return { error: '上传资产失败：' + cfErrorText(up.errors) };
  }
  const upsert = await cfApi(token, `/pages/assets/upsert-hashes`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [...assetHashes.values()] }),
  });
  if (!upsert.ok) return { error: '登记资产失败：' + cfErrorText(upsert.errors) };
  const boundary = '----rphubdeploy' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const enc = new TextEncoder();
  const chunks = [];
  const pushText = (s) => chunks.push(enc.encode(s));
  pushText(`--${boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n`);
  pushText(JSON.stringify(Object.fromEntries(assetHashes)) + '\r\n');
  pushText(`--${boundary}\r\nContent-Disposition: form-data; name="commit_dirty"\r\n\r\ntrue\r\n`);
  const innerBoundary = '----rphubbundle' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  pushText(`--${boundary}\r\nContent-Disposition: form-data; name="_worker.bundle"; filename="_worker.bundle"\r\nContent-Type: multipart/form-data; boundary=${innerBoundary}\r\n\r\n`);
  pushText(`--${innerBoundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n{"main_module":"_worker.js"}\r\n`);
  pushText(`--${innerBoundary}\r\nContent-Disposition: form-data; name="_worker.js"; filename="_worker.js"\r\nContent-Type: application/javascript+module\r\n\r\n`);
  chunks.push(workerBytes);
  pushText(`\r\n--${innerBoundary}--\r\n`);
  pushText(`--${boundary}--\r\n`);
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const body = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { body.set(c, off); off += c.byteLength; }
  let dep = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 2000));
    dep = await cfApi(token, `/accounts/${accountId}/pages/projects/${projectName}/deployments`, {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
      body,
    });
    if (dep.ok && dep.result && dep.result.id) break;
    // 与 wrangler 一致：仅对瞬态错误重试（网络失败/5xx/8000000 UNKNOWN_ERROR）
    const code = dep.errors && dep.errors[0] && dep.errors[0].code;
    if (dep.status !== 0 && dep.status < 500 && code !== 8000000) break;
  }
  if (!dep.ok || !dep.result || !dep.result.id) return { error: '创建部署失败：' + cfErrorText(dep.errors) };
  return { id: dep.result.id };
}

async function pollDeployment(token, accountId, projectName, depId) {
  const deadline = Date.now() + DEPLOY_POLL_DEADLINE_MS;
  while (Date.now() < deadline) {
    const wait = Math.min(DEPLOY_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()));
    await new Promise(r => setTimeout(r, wait));
    const st = await cfApi(token, `/accounts/${accountId}/pages/projects/${projectName}/deployments/${depId}`);
    // 4xx（429 除外）是权限/参数错误，继续轮询只会拖满 30 秒
    if (!st.ok && st.status >= 400 && st.status < 500 && st.status !== 429) {
      return '读取部署状态失败：' + cfErrorText(st.errors);
    }
    if (!st.ok || !st.result || !st.result.latest_stage) continue;
    const ls = st.result.latest_stage;
    if (ls.name === 'deploy' && ls.status === 'success') return null;
    if (ls.status === 'failure') return '部署未能上线，请到 dashboard 查看该项目日志。';
  }
  return '部署仍在进行中，请稍后在 Pages 控制台确认状态。';
}

const RATE = new Map();
function rateLimited(ip) {
  const now = Date.now();
  // 超限时只清过期条目：整表清空会把正在限流中的合法 IP 一并归零。
  if (RATE.size > 10000) for (const [k, v] of RATE) if (now - v.start > 60000) RATE.delete(k);
  const rec = RATE.get(ip);
  if (!rec || now - rec.start > 60000) { RATE.set(ip, { start: now, n: 1 }); return false; }
  rec.n += 1;
  return rec.n > 10;
}

// 确保共享桶存在（只为会写入 R2 绑定的部署调用）。返回 null 表示就绪，否则返回 { error, code? }。
async function ensureBucket(token, accountId) {
  const detect = await cfApi(token, `/accounts/${accountId}/r2/buckets/${R2_NAME}`);
  if (detect.ok) return null;
  const created = await cfApi(token, `/accounts/${accountId}/r2/buckets`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: R2_NAME }),
  });
  if (created.ok) return null;
  const msg = cfErrorText(created.errors);
  if (/exist/i.test(msg)) return null;
  if (/r2|object storage|subscri|not.*enabl|activat|purchase/i.test(msg)) {
    return { error: 'R2 尚未在该账号开通：' + msg, code: 'R2_NOT_ENABLED' };
  }
  return { error: '创建 R2 存储桶失败：' + msg };
}

async function deployAndPoll(token, accountId, projectName, files, deployDomain) {
  const dep = await uploadDeployment(token, accountId, projectName, files.workerBytes, files.assetFiles);
  if (dep.error) return { error: dep.error };
  const pollErr = await pollDeployment(token, accountId, projectName, dep.id);
  if (pollErr) return { error: pollErr };
  return { url: `https://${deployDomain}` };
}

async function handleDeploy(request, origin) {
  let body;
  try { body = await readJsonBody(request); } catch (e) { return requestBodyError(e, origin); }
  const token = String((body && body.token) || '').trim();
  const passwordInput = String((body && body.password) || '');
  const projectName = sanitizeProjectName(body && body.projectName);
  if (!token) return json({ ok: false, error: '请填写令牌。' }, 200, origin);
  if (!projectName) return json({ ok: false, error: '请填写项目名。' }, 200, origin);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(projectName)) {
    return json({ ok: false, error: '项目名只能包含小写字母、数字和连字符。' }, 200, origin);
  }

  const account = await resolveAccount(token);
  if (account.error) return json({ ok: false, error: account.error }, 200, origin);
  const accountId = account.accountId;

  // 与项目/桶探测并行拉取部署文件（账号解析完成后启动，保证第一步始终是 /accounts）
  const filesPromise = fetchDeployFiles();

  let projectNameFinal = projectName;
  // 先探测：项目是否已存在。全新安装在建项目之前先确保 R2 就绪，
  // R2 未开通时直接报错，不在账号里留下半成品项目。
  let project = null;
  let fresh = false;
  const probe = await cfApi(token, `/accounts/${accountId}/pages/projects/${projectNameFinal}`);
  if (probe.ok) {
    project = probe.result;
  } else if (probe.status !== 404) {
    // 探测失败 ≠ 项目不存在：权限/网络错误直接报，避免继续建项目留下垃圾
    return json({ ok: false, error: '读取项目失败：' + cfErrorText(probe.errors) }, 200, origin);
  } else {
    const bucketErr = await ensureBucket(token, accountId);
    if (bucketErr) return json({ ok: false, error: bucketErr.error, code: bucketErr.code }, 200, origin);
    const created = await cfApi(token, `/accounts/${accountId}/pages/projects`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: projectNameFinal, production_branch: 'main' }),
    });
    if (created.ok) {
      project = created.result;
      fresh = true;
    } else {
      const msg = cfErrorText(created.errors);
      if (!/exist/i.test(msg)) {
        return json({ ok: false, error: '创建项目失败：' + msg }, 200, origin);
      }
      const recheck = await cfApi(token, `/accounts/${accountId}/pages/projects/${projectNameFinal}`);
      if (recheck.ok) {
        // 竞态：探测失败后项目又被看到（并发创建等），按存量处理
        project = recheck.result;
      } else {
        let retried = null;
        for (let attempt = 0; attempt < 3 && !retried; attempt++) {
          projectNameFinal = projectName.slice(0, 25).replace(/-+$/g, '') + '-' + randomSuffix(4);
          const retry = await cfApi(token, `/accounts/${accountId}/pages/projects`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: projectNameFinal, production_branch: 'main' }),
          });
          if (retry.ok) retried = retry;
          else if (!/exist/i.test(cfErrorText(retry.errors))) {
            return json({ ok: false, error: '创建项目失败：' + cfErrorText(retry.errors) }, 200, origin);
          }
        }
        if (!retried) return json({ ok: false, error: '项目名多次重名，请换个项目名再试。' }, 200, origin);
        project = retried.result;
        fresh = true;
      }
    }
  }

  const files = await filesPromise;
  if (files.error) return json({ ok: false, error: files.error }, 200, origin);

  const deployDomain = projectDomain(project, projectNameFinal);
  const finish = async (mode, passwordApplied, passwordToReturn) => {
    const deployed = await deployAndPoll(token, accountId, projectNameFinal, files, deployDomain);
    if (deployed.error) return json({ ok: false, error: deployed.error }, 200, origin);
    const payload = {
      ok: true,
      url: deployed.url,
      projectName: projectNameFinal,
      subdomain: deployDomain,
      mode,
      passwordApplied,
    };
    if (passwordToReturn) payload.password = passwordToReturn;
    return json(payload, 200, origin);
  };

  const prod = (project && project.deployment_configs && project.deployment_configs.production) || {};
  const hasPw = Boolean(prod.env_vars && prod.env_vars[PASSWORD_VAR]);
  const hasR2 = Boolean(prod.r2_buckets && prod.r2_buckets[R2_BINDING]);
  const existingPassword = projectPassword(project);

  // 存量魔改版项目（部署页对已存在项目重跑）：只重新上传文件，零 PATCH 零建桶——
  // 密码与绑定保持用户已设值（如自建桶项目 zhao/zhaox），与 /api/update 语义一致。
  if (!fresh && hasPw && hasR2) return finish('update', false, existingPassword);

  // 全新安装，或存量项目缺密码/R2 绑定（半失败残留、手动建过的项目）：补齐缺失项。
  // PATCH 为深合并（只补缺失键，不覆盖已有键值），避免「部署成功却没有 R2」的静默残废。
  if (!fresh && !hasR2) {
    const bucketErr = await ensureBucket(token, accountId);
    if (bucketErr) return json({ ok: false, error: bucketErr.error, code: bucketErr.code }, 200, origin);
  }
  const production = {};
  let generatedPassword = '';
  if (!hasPw) {
    // 密码留空时自动生成随机密码并随响应回传一次，新手只需填令牌与项目名
    const password = passwordInput || (generatedPassword = generatePassword());
    production.env_vars = { [PASSWORD_VAR]: { type: 'plain_text', value: password } };
  }
  if (!hasR2) production.r2_buckets = { [R2_BINDING]: { name: R2_NAME } };
  const patched = await cfApi(token, `/accounts/${accountId}/pages/projects/${projectNameFinal}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deployment_configs: { production } }),
  });
  if (!patched.ok) return json({ ok: false, error: '配置绑定失败：' + cfErrorText(patched.errors) }, 200, origin);

  return finish('full', !hasPw, generatedPassword || (hasPw ? existingPassword : ''));
}

async function handleProjectConfig(request, origin) {
  let body;
  try { body = await readJsonBody(request); } catch (e) { return requestBodyError(e, origin); }
  const token = String((body && body.token) || '').trim();
  const projectName = sanitizeProjectName(body && body.projectName);
  if (!token) return json({ ok: false, error: '请填写令牌。' }, 200, origin);
  if (!projectName) return json({ ok: false, error: '缺少项目名。' }, 200, origin);

  const account = await resolveAccount(token);
  if (account.error) return json({ ok: false, error: account.error }, 200, origin);
  const accountId = account.accountId;

  const probe = await cfApi(token, `/accounts/${accountId}/pages/projects/${projectName}`);
  if (!probe.ok) return json({ ok: false, error: '读取项目配置失败：' + cfErrorText(probe.errors) }, 200, origin);
  return json({ ok: true, isMod: isModProject(probe.result) }, 200, origin);
}

async function handleProjects(request, origin) {
  let body;
  try { body = await readJsonBody(request); } catch (e) { return requestBodyError(e, origin); }
  const token = String((body && body.token) || '').trim();
  if (!token) return json({ ok: false, error: '请填写令牌。' }, 200, origin);

  const account = await resolveAccount(token);
  if (account.error) return json({ ok: false, error: account.error }, 200, origin);
  const accountId = account.accountId;

  const list = await cfApi(token, `/accounts/${accountId}/pages/projects`);
  if (!list.ok || !Array.isArray(list.result)) {
    return json({ ok: false, error: '读取项目列表失败：' + cfErrorText(list.errors) }, 200, origin);
  }
  const projects = list.result.map(p => ({
    name: p && p.name ? String(p.name) : '',
    domain: projectDomain(p, p && p.name ? String(p.name) : ''),
    isMod: isModProject(p),
  })).filter(p => p.name);
  return json({ ok: true, projects }, 200, origin);
}

async function handleUpdate(request, origin) {
  let body;
  try { body = await readJsonBody(request); } catch (e) { return requestBodyError(e, origin); }
  const token = String((body && body.token) || '').trim();
  const projectName = sanitizeProjectName(body && body.projectName);
  if (!token) return json({ ok: false, error: '请填写令牌。' }, 200, origin);
  if (!projectName) return json({ ok: false, error: '缺少项目名。' }, 200, origin);

  const account = await resolveAccount(token);
  if (account.error) return json({ ok: false, error: account.error }, 200, origin);
  const accountId = account.accountId;

  const probe = await cfApi(token, `/accounts/${accountId}/pages/projects/${projectName}`);
  if (!probe.ok) return json({ ok: false, error: '读取项目配置失败：' + cfErrorText(probe.errors) }, 200, origin);
  // 更新前再校验一次魔改版标记，防止前端绕过确认直接刷非魔改版项目
  if (!isModProject(probe.result)) {
    return json({ ok: false, error: '该项目不是魔改版部署，已停止更新。' }, 200, origin);
  }

  const files = await fetchDeployFiles();
  if (files.error) return json({ ok: false, error: files.error }, 200, origin);

  const deployDomain = projectDomain(probe.result, projectName);
  const deployed = await deployAndPoll(token, accountId, projectName, files, deployDomain);
  if (deployed.error) return json({ ok: false, error: deployed.error }, 200, origin);
  return json({ ok: true, url: deployed.url, projectName, password: projectPassword(probe.result) }, 200, origin);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin || '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '')) {
      return Response.redirect(FRONTEND_URL, 302);
    }

    if (request.method === 'POST' && url.pathname === '/api/deploy') {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (rateLimited(ip)) return json({ ok: false, error: '请求太频繁，稍后再试。' }, 429, origin);
      try {
        return await handleDeploy(request, origin);
      } catch (e) {
        return json({ ok: false, error: '部署器内部错误，请稍后再试。' }, 500, origin);
      }
    }

    if (request.method === 'POST' && (url.pathname === '/api/projects' || url.pathname === '/api/project-check' || url.pathname === '/api/update')) {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (rateLimited(ip)) return json({ ok: false, error: '请求太频繁，稍后再试。' }, 429, origin);
      try {
        const path = url.pathname;
        return path === '/api/projects'
          ? await handleProjects(request, origin)
          : path === '/api/project-check'
            ? await handleProjectConfig(request, origin)
            : await handleUpdate(request, origin);
      } catch (e) {
        return json({ ok: false, error: '部署器内部错误，请稍后再试。' }, 500, origin);
      }
    }

    return json({ ok: false, error: 'Not found.' }, 404, origin);
  },
};
