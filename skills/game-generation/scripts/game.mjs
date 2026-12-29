#!/usr/bin/env node
/**
 * 游戏制作 helper —— 游戏模型区 / 工具检测 / 建项目 / 本地预览 / 打包
 * 用法: node game.mjs '<json args>'
 * Node 24+（桌面客户端已内置）
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(__dirname, '..');

function findCowRoot(start) {
  let d = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(d, 'system', 'game-models.json')) || fs.existsSync(path.join(d, 'system', 'models.json'))) return d;
    const p = path.dirname(d);
    if (p === d) return null;
    d = p;
  }
}

const COW_ROOT = findCowRoot(__dirname) || findCowRoot(process.cwd()) || '';

// 工作空间：优先 cwd（助理在自身工作空间里调用时），否则 agents/game
function pickWorkspace() {
  const cwd = process.cwd();
  if (cwd !== COW_ROOT && fs.existsSync(path.join(cwd, 'AGENT.md'))) return cwd;
  if (process.env.GAME_WORKSPACE) return process.env.GAME_WORKSPACE;
  return COW_ROOT ? path.join(COW_ROOT, 'agents', 'game') : cwd;
}
const WORKSPACE = pickWorkspace();
const GAMES_DIR = path.join(WORKSPACE, 'games');
const WEBSITES_DIR = path.join(WORKSPACE, 'websites');

// 游戏模型区数据：工作空间 system/game-models.json 优先，其次随技能分发的那份
const ZONE_CANDIDATES = [
  process.env.GAME_ZONE_FILE,
  COW_ROOT ? path.join(COW_ROOT, 'system', 'game-models.json') : '',
  path.join(SKILL_DIR, 'game-models.json'),
].filter(Boolean);
const ZONE_FILE = ZONE_CANDIDATES.find((p) => fs.existsSync(p)) || ZONE_CANDIDATES[ZONE_CANDIDATES.length - 1];

const out = (obj) => console.log(JSON.stringify(obj, null, 2));
const fail = (msg, extra) => { out({ ok: false, error: msg, ...(extra ? { detail: extra } : {}) }); process.exit(1); };
const slugOk = (s) => /^[a-z0-9][a-z0-9-]{1,40}$/.test(s || '');

function arg(name, def) {
  const v = process.argv[2] ? JSON.parse(process.argv[2])[name] : undefined;
  return v === undefined || v === null || v === '' ? def : v;
}
function args() {
  // 参数优先取命令行；Windows 下引号常被 shell 吃掉，可用环境变量 GAME_ARGS 传同一份 JSON
  const raw = process.argv[2] || process.env.GAME_ARGS || '';
  if (!raw) fail('用法: node game.mjs \'{"action":"zone"}\'（或设 GAME_ARGS 环境变量）');
  try { return JSON.parse(raw); } catch (e) { fail('参数不是合法 JSON', String(e.message || e)); }
}

/* ---------------- zone：游戏模型区 ---------------- */
function loadZone() {
  if (!fs.existsSync(ZONE_FILE)) fail('找不到游戏模型区数据 game-models.json', ZONE_CANDIDATES);
  const raw = fs.readFileSync(ZONE_FILE, 'utf8');
  return JSON.parse(raw);
}

function cmdZone() {
  const zone = loadZone();
  const det = detectClis();
  let total = 0, available = 0;
  const sections = zone.sections.map(sec => ({
    id: sec.id,
    title: sec.title,
    items: sec.items.map(it => {
      total++;
      const cli = it.bin && it.bin !== 'game.mjs' ? det.clis[it.bin] : null;
      const installed = cli ? !!cli.installed : (it.id === 'game-builtin');
      let status = it.status || 'unknown';
      if (it.id === 'game-builtin') status = 'available';
      else if (cli && installed) status = 'installed';
      else if (status === 'available') status = 'available';
      if (status === 'available' || status === 'installed') available++;
      return {
        id: it.id, name: it.name, vendor: it.vendor, kind: it.kind,
        access: it.access, install: it.install, bin: it.bin,
        price: it.price, price_known: !!it.price_known, pay: it.pay,
        status, installed: !!installed, verified: it.verified, note: it.note
      };
    })
  }));
  out({
    ok: true,
    updated: zone.updated,
    note: zone.note,
    total, available,
    sections
  });
}

/* ---------------- detect：本机工具检测 ---------------- */
function which(bin) {
  if (!bin) return null;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('where', [bin], { encoding: 'utf8', windowsHide: true });
      if (r.status === 0) {
        const first = (r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
        return first || null;
      }
      return null;
    }
    const r = spawnSync('sh', ['-lc', `command -v ${bin}`], { encoding: 'utf8' });
    return r.status === 0 ? (r.stdout || '').trim().split('\n')[0] : null;
  } catch (_) { return null; }
}

function detectClis() {
  const bins = ['qwen', 'cbc', 'codebuddy', 'kimi', 'iflow', 'taro', 'tma', 'coze', 'miniprogram-ci', 'hf', 'blender'];
  const clis = {};
  for (const b of bins) {
    let p = which(b);
    // Blender on Windows usually installs to Program Files, off PATH.
    if (!p && b === 'blender' && process.platform === 'win32') {
      for (const base of ['C:\\Program Files\\Blender Foundation', 'D:\\Program Files\\Blender Foundation']) {
        try {
          for (const ver of fs.readdirSync(base)) {
            const exe = path.join(base, ver, 'blender.exe');
            if (fs.existsSync(exe)) { p = exe; break; }
          }
        } catch (_) {}
        if (p) break;
      }
    }
    clis[b] = { installed: !!p, path: p };
  }
  let gpu = null;
  try {
    const r = spawnSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0 && (r.stdout || '').trim()) gpu = r.stdout.trim().split(/\r?\n/)[0];
  } catch (_) {}
  return { clis, gpu, node: process.version, platform: process.platform };
}

function cmdDetect() {
  const d = detectClis();
  out({
    ok: true,
    node: d.node,
    platform: d.platform,
    gpu: d.gpu || '未检测到 NVIDIA 显卡（本地 3D 生成不可用，走云 API）',
    clis: d.clis,
    workspace: WORKSPACE,
    games_dir: GAMES_DIR,
    templates: listTemplates()
  });
}

/* ---------------- templates / new ---------------- */
function listTemplates() {
  const dir = path.join(SKILL_DIR, 'templates');
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  } catch (_) { return []; }
}

function cmdNew() {
  const a = args();
  const slug = a.slug;
  const template = a.template || 'puzzle-2048';
  if (!slugOk(slug)) fail('slug 要小写字母/数字/短横线，2–41 位，如 my-first-game');
  const tplDir = path.join(SKILL_DIR, 'templates', template);
  if (!fs.existsSync(tplDir)) fail(`没有模板 ${template}，可选：${listTemplates().join(' / ')}`);
  const dest = path.join(GAMES_DIR, slug);
  if (fs.existsSync(dest) && !a.force) fail(`游戏目录已存在：${dest}（换一个 slug，或传 "force":true 覆盖）`);
  fs.mkdirSync(dest, { recursive: true });
  const title = String(a.title || slug).slice(0, 40);
  for (const f of fs.readdirSync(tplDir)) {
    const src = path.join(tplDir, f);
    const tar = path.join(dest, f);
    if (fs.statSync(src).isFile()) {
      let content = fs.readFileSync(src, 'utf8');
      content = content.replaceAll('{{TITLE}}', title).replaceAll('{{SLUG}}', slug);
      fs.writeFileSync(tar, content, 'utf8');
    }
  }
  out({
    ok: true, slug, template, title,
    dir: dest,
    entry: path.join(dest, 'index.html'),
    next: `用 serve 起本地预览，或直接改 index.html 继续做`
  });
}

function cmdList() {
  if (!fs.existsSync(GAMES_DIR)) { out({ ok: true, games: [] }); return; }
  const games = [];
  for (const e of fs.readdirSync(GAMES_DIR, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = path.join(GAMES_DIR, e.name);
    const idx = path.join(dir, 'index.html');
    const st = fs.existsSync(idx) ? fs.statSync(idx) : null;
    games.push({
      slug: e.name,
      entry: fs.existsSync(idx) ? idx : null,
      size_bytes: st ? st.size : 0,
      modified: st ? st.mtime.toISOString() : null
    });
  }
  games.sort((x, y) => String(y.modified || '').localeCompare(String(x.modified || '')));
  out({ ok: true, games_dir: GAMES_DIR, count: games.length, games });
}

/* ---------------- lint：交付前自检 ---------------- */
function cmdLint() {
  const a = args();
  const slug = a.slug;
  if (!slugOk(slug)) fail('需要 slug');
  const dir = path.join(GAMES_DIR, slug);
  const idx = path.join(dir, 'index.html');
  if (!fs.existsSync(idx)) fail(`找不到 ${idx}`);
  const html = fs.readFileSync(idx, 'utf8');
  const warnings = [];
  if (!/<meta[^>]+name=["']viewport["']/i.test(html)) warnings.push('缺 viewport meta（手机上会缩成小字）');
  // 3D 模板允许从常用 CDN 引 three.js 等库；其他外链仍算 warning。
  const CDN_OK = /(cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/i;
  const extUrls = html.match(/https?:\/\/[^\s"'<>)]+/gi) || [];
  if (extUrls.some(u => !CDN_OK.test(u) && !/^https?:\/\/www\.w3\.org/i.test(u)))
    warnings.push('引用了外部 URL（离线/内网会打不开，尽量内联；three.js 常用 CDN 除外）');
  if (!/<title>[^<]*<\/title>/i.test(html)) warnings.push('缺 <title>');
  if (/\{\{[A-Z_]+\}\}/.test(html)) warnings.push('还有未替换的模板占位符 {{...}}');
  if (fs.statSync(idx).size > 600 * 1024) warnings.push('index.html 超过 600KB，手机加载会慢');
  out({
    ok: true, slug,
    bytes: fs.statSync(idx).size,
    warnings,
    passed: warnings.length === 0,
    hint: warnings.length ? '修完 warnings 再打包' : '可以打包了'
  });
}

/* ---------------- pack：打成 zip 放进 websites/ ---------------- */
function cmdPack() {
  const a = args();
  const slug = a.slug;
  if (!slugOk(slug)) fail('需要 slug');
  const dir = path.join(GAMES_DIR, slug);
  if (!fs.existsSync(path.join(dir, 'index.html'))) fail(`找不到 ${slug}/index.html`);
  fs.mkdirSync(WEBSITES_DIR, { recursive: true });
  const zip = path.join(WEBSITES_DIR, `${slug}.zip`);
  try { fs.rmSync(zip, { force: true }); } catch (_) {}
  let r;
  if (process.platform === 'win32') {
    const cmd = `Compress-Archive -Path '${dir}\\*' -DestinationPath '${zip}' -Force`;
    r = spawnSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', windowsHide: true });
  } else {
    r = spawnSync('zip', ['-r', '-q', zip, '.'], { cwd: dir, encoding: 'utf8' });
  }
  if (r.status !== 0 || !fs.existsSync(zip)) fail('打包失败', (r.stderr || r.stdout || '').slice(0, 400));
  out({ ok: true, slug, zip, bytes: fs.statSync(zip).size, dir });
}

/* ---------------- serve：本地预览 ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };

function cmdServe() {
  const a = args();
  const slug = a.slug;
  const port = Number(a.port || 8777);
  if (!slugOk(slug)) fail('需要 slug');
  const dir = path.join(GAMES_DIR, slug);
  if (!fs.existsSync(path.join(dir, 'index.html'))) fail(`找不到 ${slug}/index.html`);
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    let file = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
    if (!path.resolve(file).startsWith(path.resolve(dir))) { res.writeHead(403); res.end('forbidden'); return; }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  server.listen(port, '127.0.0.1', () => {
    out({ ok: true, slug, url: `http://127.0.0.1:${port}/`, dir, note: '按 Ctrl+C 停止预览' });
  });
  server.on('error', (e) => fail('端口被占用或启动失败', String(e.message || e)));
}

/* ---------------- 3d：3D 资产（腾讯混元生3D 云 API） ---------------- */
const AI3D = {
  host: 'ai3d.tencentcloudapi.com',
  service: 'ai3d',
  version: '2025-05-13',
  region: 'ap-guangzhou',
  product_page: 'https://cloud.tencent.com/product/ai3d',
  console: 'https://console.cloud.tencent.com/ai3d/packages',
  buy: 'https://buy.cloud.tencent.com/ai3d',
  docs: {
    overview: 'https://cloud.tencent.com/document/product/1804/120696',
    quickstart: 'https://cloud.tencent.com/document/product/1804/120757',
    api: 'https://cloud.tencent.com/document/product/1804/120838',
    pricing: 'https://cloud.tencent.com/document/product/1804/123461'
  }
};

function ai3dEntry() {
  const cfg = loadTencentCloudCfg();
  return {
    ok: true,
    feature: '3D 资产生成（文生 3D / 图生 3D / 八视图生 3D，输出 GLB + OBJ + 预览图）',
    provider: '腾讯混元生3D（Tencent HY 3D），人民币结算，腾讯云账号（支付宝/微信可付）',
    entry: {
      product_page: AI3D.product_page,
      console: AI3D.console,
      buy: AI3D.buy,
      docs: AI3D.docs,
      api_endpoint: AI3D.host,
      api_version: AI3D.version,
      region: AI3D.region
    },
    pricing: {
      free: '新用户开通后赠 100 积分（0 元体验）',
      packs: [
        { credits: 1000, price_cny: 100, per_credit: 0.1 },
        { credits: 10000, price_cny: 980, per_credit: 0.098 },
        { credits: 50000, price_cny: 4750, per_credit: 0.095 },
        { credits: 100000, price_cny: 9000, per_credit: 0.09 }
      ],
      pay_as_you_go: '0.12 元/积分（按量后付费，月结）',
      resource_validity: '积分包自购买起 1 年内有效',
      per_job_cost: '单次生成消耗多少积分：未查到（官网未公布，以账单为准）'
    },
    actions_available: [
      'SubmitHunyuanTo3DProJob / QueryHunyuanTo3DProJob（专业版）',
      'SubmitHunyuanTo3DRapidJob / QueryHunyuanTo3DRapidJob（极速版）',
      'SubmitTextureTo3DJob（纹理生成）',
      'SubmitReduceFaceJob（智能拓扑）',
      'SubmitHunyuan3DPartJob（组件化生成）',
      'SubmitHunyuanTo3DUVJob（自动 UV 展开）',
      'SubmitHunyuanTo3DMotionJob（文生动作）',
      'SubmitAutoRiggingJob（绑骨蒙皮）',
      'SubmitProfileTo3DJob（3D 人物生成）',
      'Convert3DFormat（模型格式转换）'
    ],
    key_configured: !!cfg,
    key_setup: cfg ? '已配置密钥，直接跑 {"action":"3d","prompt":"..."} 即可生成' :
      '未配置密钥：①腾讯云实名认证后开通混元生3D（可用免费 100 积分）②在 console.cloud.tencent.com/cam/capi 拿 SecretId/SecretKey ③写到 <工作空间>/config/tencentcloud.json（{"secret_id":"...","secret_key":"..."}）或环境变量 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY',
    usage: {
      show_entry: '{"action":"3d"}',
      generate: '{"action":"3d","prompt":"一只低多边形风格的狐狸","mode":"pro","slug":"my-game"}',
      image_to_3d: '{"action":"3d","prompt":"可选描述","image_base64":"<图片 base64>"}',
      note: '异步任务：提交后轮询直到 DONE，自动下载 GLB + 预览图到 games/<slug>/assets/3d/'
    }
  };
}

function loadTencentCloudCfg() {
  const envId = process.env.TENCENTCLOUD_SECRET_ID;
  const envKey = process.env.TENCENTCLOUD_SECRET_KEY;
  if (envId && envKey) return { secret_id: envId, secret_key: envKey, region: process.env.TENCENTCLOUD_REGION || AI3D.region };
  for (const p of [
    path.join(WORKSPACE, 'config', 'tencentcloud.json'),
    path.join(WORKSPACE, 'tencentcloud.json')
  ]) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (j.secret_id && j.secret_key) return { secret_id: j.secret_id, secret_key: j.secret_key, region: j.region || AI3D.region };
    } catch (_) {}
  }
  return null;
}

function tc3Sign(secretKey, service, payload) {
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const hashPayload = crypto.createHash('sha256').update(payload).digest('hex');
  const canonicalRequest = [
    'POST', '/', '',
    `content-type:application/json; charset=utf-8\nhost:${AI3D.host}\n`,
    'content-type;host', hashPayload
  ].join('\n');
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), credentialScope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  const kDate = crypto.createHmac('sha256', 'TC3' + secretKey).update(date).digest();
  const kService = crypto.createHmac('sha256', kDate).update(service).digest();
  const kSigning = crypto.createHmac('sha256', kService).update('tc3_request').digest();
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    timestamp,
    authorization: `TC3-HMAC-SHA256 Credential=${'%SECRET_ID%'}/${credentialScope}, SignedHeaders=content-type;host, Signature=${signature}`,
    _k: kSigning
  };
}

async function ai3dCall(cfg, action, params) {
  const payload = JSON.stringify(params);
  const s = tc3Sign(cfg.secret_key, AI3D.service, payload);
  const authorization = s.authorization.replace('%SECRET_ID%', cfg.secret_id);
  const res = await fetch(`https://${AI3D.host}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-TC-Action': action,
      'X-TC-Version': AI3D.version,
      'X-TC-Timestamp': String(s.timestamp),
      'X-TC-Region': cfg.region || AI3D.region,
      Authorization: authorization
    },
    body: payload
  });
  const j = await res.json();
  return j;
}

async function cmd3d() {
  const a = args();
  const hasJob = a.prompt || a.image_base64;
  if (!hasJob) { out(ai3dEntry()); return; }
  const cfg = loadTencentCloudCfg();
  if (!cfg) {
    const e = ai3dEntry();
    out({ ...e, generated: false, error: '未配置腾讯云密钥，先按 key_setup 配置；配置好后重跑本命令即可直接生成' });
    return;
  }
  const mode = String(a.mode || 'pro').toLowerCase();
  const submitAction = mode === 'rapid' ? 'SubmitHunyuanTo3DRapidJob' : 'SubmitHunyuanTo3DProJob';
  const queryAction = mode === 'rapid' ? 'QueryHunyuanTo3DRapidJob' : 'QueryHunyuanTo3DProJob';
  const submitParams = { Prompt: String(a.prompt || '') };
  if (a.image_base64) { submitParams.ImageBase64 = String(a.image_base64); }
  const sub = await ai3dCall(cfg, submitAction, submitParams);
  if (sub.Response && sub.Response.Error) fail(`${submitAction} 失败：${sub.Response.Error.Code} ${sub.Response.Error.Message}`, sub.Response.Error);
  const jobId = sub.Response && sub.Response.JobId;
  if (!jobId) fail(`${submitAction} 未返回 JobId`, sub);
  // 轮询（异步任务，最长约 5 分钟）
  let result = null;
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 5000));
    const q = await ai3dCall(cfg, queryAction, { JobId: jobId });
    const st = q.Response && q.Response.Status;
    if (st === 'DONE') { result = q.Response; break; }
    if (st === 'FAIL') fail(`任务失败：${q.Response.ErrorCode} ${q.Response.ErrorMessage}`, q.Response);
  }
  if (!result) { out({ ok: false, error: '轮询超时（任务可能仍在跑）', detail: { jobId, query: queryAction } }); return; }
  // 下载到 games/<slug>/assets/3d/ 或 <workspace>/assets/3d/
  const slug = slugOk(a.slug) ? a.slug : 'generic';
  const dir = a.slug ? path.join(GAMES_DIR, slug, 'assets', '3d') : path.join(WORKSPACE, 'assets', '3d');
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (const f of result.ResultFile3Ds || []) {
    try {
      const src = f.Type === 'GLB' ? f.Url : (f.Type === 'OBJ' ? f.Url : (f.PreviewImageUrl || f.Url));
      const ext = f.Type === 'GLB' ? '.glb' : (f.Type === 'OBJ' ? '.zip' : '.png');
      const dest = path.join(dir, `${slug}-${f.Type.toLowerCase()}${ext}`);
      const r = await fetch(src);
      if (r.ok) { fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer())); files.push({ type: f.Type, file: dest }); }
    } catch (_) {}
  }
  out({ ok: true, job_id: jobId, mode, status: 'DONE', files, dir,
    hint: files.some(f => f.type === 'GLB') ? 'GLB 可直接用 three.js / <model-viewer> 加载进游戏' : '已下载结果文件' });
}

/* ---------------- main ---------------- */
const a = args();
switch (a.action) {
  case 'zone': case 'models': cmdZone(); break;
  case 'detect': cmdDetect(); break;
  case 'new': cmdNew(); break;
  case 'list': cmdList(); break;
  case 'lint': cmdLint(); break;
  case 'pack': cmdPack(); break;
  case 'serve': cmdServe(); break;
  case '3d': cmd3d().catch((e) => fail('3D 生成出错', String(e && e.message || e))); break;
  default:
    fail(`未知 action: ${a.action}。可用：zone | detect | new | list | lint | pack | serve | 3d`);
}
