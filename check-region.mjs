#!/usr/bin/env node
/**
 * check-region.mjs — Antigravity 换号 / 换节点前的服务端判定自检
 *
 * 解决的问题：换账号后「又不行了」，但换哪个号都一样。原因通常不在账号，
 * 而在当时出口 IP 的地理位置判定 —— 服务端在 loadCodeAssist 里直接回
 * `400 FAILED_PRECONDITION: User location is not supported` 或
 * `ineligibleTiers[].reasonCode = UNSUPPORTED_LOCATION`，客户端表现为
 * 模型不可选 / 一直转圈 / 报错。换号是白换，换节点才对。
 *
 * 本脚本用客户端真实身份打一次 loadCodeAssist，把判定结果翻译成人话，
 * 并给出退出码，便于在换号流程里做闸门。
 *
 * 关键点（实测得出，别改）：
 *   1. metadata 必须同时带 pluginType + ideName + ideType。
 *      只发 pluginType 会被判成旧 Gemini Code Assist 客户端，回
 *      `UNSUPPORTED_CLIENT`（"请迁移到 Antigravity"），与账号无关，纯属误读。
 *   2. 客户端写死连 daily endpoint（resources/app.asar 里 lsArgs.js 的
 *      LS_CLOUD_CODE_ENDPOINT 常量），不是补丁产物。生产 endpoint 也一并探测
 *      以便对比。
 *   3. 位置判定与具体账号无关，所以「换号前用旧 token 测」是有效且推荐的做法。
 *
 * 用法：
 *   node check-region.mjs                  # 双 endpoint + 出口 IP（默认）
 *   node check-region.mjs --json           # 机器可读，便于脚本消费
 *   node check-region.mjs --endpoint daily # 只测 daily（与客户端一致）
 *   node check-region.mjs --no-ip          # 跳过出口 IP 查询（离线/省一次出网）
 *   node check-region.mjs --token <TOKEN>  # 手动给 token，不读 oauth_creds.json
 *
 * 退出码：
 *   0 = OK（可以换号）        2 = 位置被封（换节点，别换号）
 *   3 = token 缺失或失效      4 = 客户端身份不匹配（探针自身问题，非账号）
 *   5 = 网络不可达            6 = 其他 HTTP/协议错误
 *   7 = 无可用 tier
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = '1.0.0';
const UA = `antigravity-check-region/${VERSION}`;

const ENDPOINTS = {
  daily: 'https://daily-cloudcode-pa.googleapis.com',
  prod: 'https://cloudcode-pa.googleapis.com',
};

// 客户端真实身份。三者缺一，服务端会误判成旧客户端。
const CLIENT_METADATA = {
  pluginType: 'CLOUD_CODE',
  ideName: 'antigravity',
  ideType: 'ANTIGRAVITY',
};

// 退出码与结论 → 人话建议
const VERDICTS = {
  OK: {
    exit: 0,
    advice: '可以换号，直接换。',
  },
  LOCATION_BLOCKED: {
    exit: 2,
    advice: '别换号了 —— 这是出口 IP 的地区判定，换哪个号都一样。先换节点。',
  },
  TOKEN_INVALID: {
    exit: 3,
    advice: 'token 无效或已过期。先启动一次 Antigravity 让它刷新 oauth_creds.json，或加 --token 手动指定。',
  },
  CLIENT_MISMATCH: {
    exit: 4,
    advice: '服务端把本探针当成旧客户端了，与账号无关。检查 metadata 三个字段是否齐全。',
  },
  NETWORK: {
    exit: 5,
    advice: '连不上 endpoint。检查代理 / TUN / DNS 是否可用。',
  },
  HTTP_ERROR: {
    exit: 6,
    advice: '非预期响应，见上面的 HTTP 状态与响应体。',
  },
  NO_TIER: {
    exit: 7,
    advice: '响应正常但没有任何可用 tier，账号侧问题（换号或看订阅状态）。',
  },
  INELIGIBLE_OTHER: {
    exit: 7,
    advice: '有不合格项但不是位置原因，见 ineligibleTiers 内容。',
  },
};

// ------------------------------------------------------------------ 参数

function parseArgs(argv) {
  const o = { endpoint: 'both', json: false, ip: true, token: '', creds: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--no-ip') o.ip = false;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--token') o.token = argv[++i] || '';
    else if (a === '--creds') o.creds = argv[++i] || '';
    else if (a === '--endpoint') o.endpoint = (argv[++i] || 'both').toLowerCase();
    else if (a === '--version' || a === '-v') o.version = true;
    else {
      console.error(`unknown argument: ${a}`);
      o.help = true;
    }
  }
  return o;
}

function usage() {
  console.log(`check-region.mjs ${VERSION} — Antigravity 换号/换节点前的服务端判定自检

usage:
  node check-region.mjs [--endpoint daily|prod|both|<URL>] [--json] [--no-ip]
                        [--token <TOKEN>] [--creds <PATH>]

  --endpoint   探测哪个 endpoint（默认 both）
               也可给完整 URL（如 http://127.0.0.1:8080），用于自测或自定义网关）
  --json       输出机器可读 JSON
  --no-ip      跳过出口 IP 查询
  --token      手动指定 access token（默认读 ~/.gemini/oauth_creds.json）
  --creds      指定凭据文件路径

exit codes:
  0 OK            2 LOCATION_BLOCKED（换节点，别换号）
  3 TOKEN_INVALID 4 CLIENT_MISMATCH
  5 NETWORK       6 HTTP_ERROR       7 NO_TIER / 其他不合格

用旧账号的 token 也能测节点 —— 位置判定与具体账号无关。`);
}

// ------------------------------------------------------------------ 凭据

function home() {
  return process.env.USERPROFILE || process.env.HOME || os.homedir();
}

function credCandidates() {
  const h = home();
  const list = [
    path.join(h, '.gemini', 'oauth_creds.json'),
    path.join(h, '.gemini', 'antigravity-oauth-creds.json'),
  ];
  const appdata = process.env.APPDATA;
  if (appdata) list.push(path.join(appdata, 'Antigravity', 'oauth_creds.json'));
  return list;
}

function loadCreds(explicitPath) {
  const tried = [];
  const candidates = explicitPath ? [explicitPath] : credCandidates();
  for (const p of candidates) {
    tried.push(p);
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
      const j = JSON.parse(raw);
      const token = j.access_token || j.accessToken || '';
      if (!token) continue;
      return {
        path: p,
        token,
        expiry: Number(j.expiry_date || j.expiryDate || 0) || 0,
        idToken: j.id_token || j.idToken || '',
        tried,
      };
    } catch {
      /* 继续看下一个候选 */
    }
  }
  return { path: '', token: '', expiry: 0, idToken: '', tried };
}

function decodeEmail(idToken) {
  if (!idToken) return '';
  try {
    const part = idToken.split('.')[1];
    if (!part) return '';
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const j = JSON.parse(Buffer.from(pad, 'base64').toString('utf8'));
    return j.email || '';
  } catch {
    return '';
  }
}

function tokenState(expiry) {
  if (!expiry) return { text: '未记录过期时间', minutes: null };
  const left = Math.round((expiry - Date.now()) / 1000);
  if (left <= 0) return { text: `已过期 ${Math.abs(Math.round(left / 60))} 分钟`, minutes: left };
  const m = Math.floor(left / 60);
  return { text: `有效，剩余约 ${m} 分钟`, minutes: left };
}

// ------------------------------------------------------------------ 平台

function platformTag() {
  const p = process.platform;
  const a = process.arch;
  if (p === 'win32') return a === 'arm64' ? 'WINDOWS_AMD64' : 'WINDOWS_AMD64';
  if (p === 'darwin') return a === 'arm64' ? 'DARWIN_ARM64' : 'DARWIN_AMD64';
  return a === 'arm64' ? 'LINUX_ARM64' : 'LINUX_AMD64';
}

// ------------------------------------------------------------------ 探测

async function fetchEgressIp() {
  try {
    const ctl = AbortSignal.timeout(6000);
    const r = await fetch('https://ipinfo.io/json', { signal: ctl });
    if (!r.ok) return null;
    const j = await r.json();
    return { ip: j.ip || '', org: j.org || '', country: j.country || '', city: j.city || '', region: j.region || '' };
  } catch {
    return null;
  }
}

function resolveTargets(spec) {
  const s = String(spec || 'both').trim();
  if (s === 'both') return [ENDPOINTS.daily, ENDPOINTS.prod];
  if (/^https?:\/\//i.test(s)) return [s.replace(/\/+$/, '')];
  return [ENDPOINTS[s.toLowerCase()] || ENDPOINTS.daily];
}

async function probe(baseUrl, token) {
  const url = `${baseUrl}/v1internal:loadCodeAssist`;
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': UA,
      },
      body: JSON.stringify({ metadata: { ...CLIENT_METADATA, platform: platformTag() } }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    return {
      endpoint: baseUrl,
      http: 0,
      ms: Date.now() - started,
      verdict: 'NETWORK',
      error: e && e.message ? e.message : String(e),
      raw: '',
    };
  }

  const ms = Date.now() - started;
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* 空 body */
  }

  let j = null;
  try {
    j = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }

  const ineligible = j && Array.isArray(j.ineligibleTiers) ? j.ineligibleTiers : [];
  const reasons = ineligible.map((x) => ({
    code: x.reasonCode || '',
    tier: x.tierId || '',
    msg: x.reasonMessage || '',
  }));
  const allowed = j && Array.isArray(j.allowedTiers)
    ? j.allowedTiers.map((x) => ({ id: x.id || '', name: x.name || '', isDefault: !!x.isDefault }))
    : [];
  const current = (j && j.currentTier) || null;
  const paid = (j && j.paidTier) || null;
  const project = (j && j.cloudaicompanionProject) || '';
  const workspace = j ? !!j.isWorkspaceUser : false;

  let verdict = 'HTTP_ERROR';
  const errMsg = (j && j.error && j.error.message) || text || '';

  if (res.status === 200 && j) {
    if (reasons.some((r) => /LOCATION/i.test(r.code))) verdict = 'LOCATION_BLOCKED';
    else if (reasons.some((r) => /UNSUPPORTED_CLIENT/i.test(r.code))) verdict = 'CLIENT_MISMATCH';
    else if (reasons.length === 0 && allowed.length > 0) verdict = 'OK';
    else if (reasons.length === 0) verdict = 'NO_TIER';
    else verdict = 'INELIGIBLE_OTHER';
  } else if (res.status === 401) {
    verdict = 'TOKEN_INVALID';
  } else if (res.status === 403) {
    verdict = /location/i.test(errMsg) ? 'LOCATION_BLOCKED' : 'TOKEN_INVALID';
  } else if (res.status === 400) {
    verdict = /location/i.test(errMsg) ? 'LOCATION_BLOCKED' : 'HTTP_ERROR';
  } else if (res.status >= 500) {
    verdict = 'HTTP_ERROR';
  }

  return {
    endpoint: baseUrl,
    http: res.status,
    ms,
    verdict,
    reasons,
    allowed,
    current: current ? { id: current.id || '', name: current.name || '' } : null,
    paid: paid ? { id: paid.id || '', name: paid.name || '', upgrade: paid.upgradeSubscriptionUri || '' } : null,
    project,
    workspace,
    error: verdict === 'OK' ? '' : String(errMsg).slice(0, 600),
    raw: text.slice(0, 1200),
  };
}

// ------------------------------------------------------------------ 渲染

function fmtTiers(allowed) {
  if (!allowed.length) return '(空)';
  return allowed.map((x) => `${x.id}${x.name ? `(${x.name})` : ''}${x.isDefault ? ' [默认]' : ''}`).join(', ');
}

function fmtReasons(reasons) {
  if (!reasons.length) return '(空)';
  return reasons.map((r) => `${r.code}${r.tier ? `/${r.tier}` : ''}`).join(', ');
}

function renderText(report) {
  const L = [];
  L.push('=== 账号 ===');
  L.push(`  凭据  = ${report.creds.path || '(未找到)'}`);
  if (!report.creds.path) {
    L.push('         候选路径：');
    for (const p of report.creds.tried) L.push(`           ${p}`);
  }
  if (report.creds.email) L.push(`  邮箱  = ${report.creds.email}`);
  L.push(`  token = ${report.creds.tokenText}${report.creds.length ? ` (长度 ${report.creds.length})` : ''}`);
  if (report.egress) {
    const e = report.egress;
    L.push(`  出口  = ${e.ip} · ${e.org} · ${e.country}${e.city ? `/${e.city}` : ''}`);
  } else if (report.ipChecked) {
    L.push('  出口  = (查询失败)');
  }
  L.push('');

  for (const p of report.probes) {
    L.push(`=== ${p.endpoint.replace('https://', '')} ===`);
    L.push(`  HTTP ${p.http || '-'} · ${p.ms} ms`);
    L.push(`  判定：${p.verdict}`);
    if (p.allowed) L.push(`  allowedTiers    = ${fmtTiers(p.allowed)}`);
    if (p.reasons) L.push(`  ineligibleTiers = ${fmtReasons(p.reasons)}`);
    if (p.current) L.push(`  currentTier     = ${p.current.id}${p.current.name ? ` (${p.current.name})` : ''}`);
    if (p.paid) L.push(`  paidTier        = ${p.paid.id}${p.paid.name ? ` (${p.paid.name})` : ''}`);
    if (p.project) L.push(`  project         = ${p.project}`);
    if (p.error) L.push(`  详情            = ${p.error}`);
    L.push('');
  }

  L.push('=== 结论 ===');
  L.push(`  ${report.final} — ${VERDICTS[report.final].advice}`);

  // paidTier 与 currentTier 不一致时点出来，避免误读成「号废了」
  const anyProbe = report.probes.find((p) => p.verdict === 'OK');
  if (anyProbe && anyProbe.paid && anyProbe.current && anyProbe.paid.id !== anyProbe.current.id) {
    L.push('');
    L.push(`  注：currentTier(${anyProbe.current.id}) 与 paidTier(${anyProbe.paid.id}) 不一致 ——`);
    L.push('      位置/客户端判定都通过，属于账号侧档位语义，不影响连通性。');
  }
  return L.join('\n');
}

// ------------------------------------------------------------------ 主流程

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (opt.version) {
    console.log(VERSION);
    return 0;
  }
  if (opt.help) {
    usage();
    return 0;
  }

  const creds = opt.token
    ? { path: '(命令行 --token)', token: opt.token, expiry: 0, idToken: '', tried: [] }
    : loadCreds(opt.creds);

  const st = tokenState(creds.expiry);
  const credsInfo = {
    path: creds.path,
    email: decodeEmail(creds.idToken),
    tokenText: st.text,
    length: creds.token.length,
    tried: creds.tried || [],
  };

  if (!creds.token) {
    const report = {
      ok: false,
      version: VERSION,
      creds: credsInfo,
      probes: [],
      final: 'TOKEN_INVALID',
      egress: null,
      ipChecked: false,
    };
    if (opt.json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(renderText(report));
      console.log('');
      console.log('（找不到 access token，无法探测。先启动一次 Antigravity，或用 --token 指定。）');
    }
    return VERDICTS.TOKEN_INVALID.exit;
  }

  const targets = resolveTargets(opt.endpoint);

  const egress = opt.ip ? await fetchEgressIp() : null;
  const probes = [];
  for (const t of targets) {
    // 串行，避免瞬时并发触发风控
    // eslint-disable-next-line no-await-in-loop
    probes.push(await probe(t, creds.token));
  }

  // 最终结论：daily 优先（客户端实际用的就是这个），否则取第一个
  const primary = probes.find((p) => p.endpoint === ENDPOINTS.daily) || probes[0];
  const final = primary ? primary.verdict : 'HTTP_ERROR';

  const report = {
    ok: final === 'OK',
    version: VERSION,
    creds: credsInfo,
    egress,
    ipChecked: !!opt.ip,
    probes,
    final,
  };

  if (opt.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderText(report));
  }
  return VERDICTS[final] ? VERDICTS[final].exit : 6;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    console.error('check-region.mjs failed:', e && e.stack ? e.stack : e);
    process.exitCode = 6;
  });
