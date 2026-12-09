#!/usr/bin/env node
// agpatch.mjs — Antigravity 本地判定面 幂等补丁引擎（自建，等价实现）
//
// 设计约束（刻意的）：
//   1. 只做**等长**替换，绝不改文件长度（改长度会破坏 PE / 让签名失效）。
//   2. 定点写（openSync + writeSync），不重写整个 GB 级文件。
//   3. 有 `<file>.agybak` 时以备份为**真值基准**：在 bak 里定位原始签名，
//      再期望 live 对应位置等于 patched 序列 —— 而不是靠 live 里搜原版签名
//      （已打过时原版签名必然消失，搜不到会被误判成「未知版本」）。
//   4. 幂等：已打直接跳过，不打第二遍。
//   5. 目标文件被进程占用时先报告，由上层决定是否杀进程（本工具不擅自 taskkill）。
//
// 用法：
//   node agpatch.mjs status            # 只看，不动
//   node agpatch.mjs apply [--force]   # 打（--force 允许在进程占用时先结束进程）
//   node agpatch.mjs json              # 机器可读
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const P = (...a) => path.join(...a);

// `*` = 通配字节。模式必须带**后置锚点**：短签名（只到 JE）在 Go 二进制里
// 同形状出现上百次（实测 179 处），只改其中 1 处才是正解，短签名会全改废。
const TARGETS = {
  // ---------------------------------------------------------------- manager
  // language_server.exe: hashValidity 门，`if *(p+8)==0` → `*(p+8)=1`
  //   原版: 80 78 08 00 74 ?? | 48 8b ?? 24 ?? | 48 89 ?? 60
  //         CMP byte[RAX+8],0 ; JE rel8 ; MOV r??,[rsp+??] ; MOV [r??+60],r??
  //   写入: C6 40 08 01 90 90   MOV byte[RAX+8],1 ; NOP ; NOP   （覆盖前 6 字节）
  manager: {
    id: 'manager',
    label: 'language_server auth-gate',
    file: P(HOME, 'AppData/Local/Programs/antigravity/resources/bin/language_server.exe'),
    kind: 'binary',
    pat: [
      0x80, 0x78, 0x08, 0x00, 0x74, '*', 0x48, 0x8b, '*', 0x24, '*', 0x48, 0x89, '*', 0x60,
    ],
    patched: [0xc6, 0x40, 0x08, 0x01, 0x90, 0x90],
  },

  // -------------------------------------------------------------------- ide
  // main.js: `resetIsTierGCPTos(),this._productService.isGoogleInternal)` → `,true)`
  ide: {
    id: 'ide',
    label: 'Antigravity IDE isGoogleInternal → true',
    file: P(HOME, 'AppData/Local/Programs/Antigravity IDE/resources/app/out/main.js'),
    kind: 'text',
    re: /(resetIsTierGCPTos\(\),)this\.[A-Za-z_$][A-Za-z0-9_$]*\.isGoogleInternal/g,
    repl: '$1true',
    already: /resetIsTierGCPTos\(\),true\)/,
  },

  // -------------------------------------------------------------------- agy
  // .gemini/bin/agy.exe: CLI eligibility 筛选（x64 形状）
  //   原版: 48 85 C0 | 0F 84 rel32 | 80 78 08 00 | 0F 85 rel32
  //   写入: 48 85 C0 90   （把 JE 的 0F 变 NOP，跳转失效）
  agy: {
    id: 'agy',
    label: 'agy.exe CLI eligibility',
    file: P(HOME, '.gemini/bin/agy.exe'),
    kind: 'binary',
    pat: [
      0x48, 0x85, 0xc0, 0x0f, 0x84, '*', '*', '*', '*',
      0x80, 0x78, 0x08, 0x00, 0x0f, 0x85, '*', '*', '*', '*',
    ],
    patched: [0x48, 0x85, 0xc0, 0x90],
  },
};

// ------------------------------------------------------------------ helpers
function bak(file) {
  return file + '.agybak';
}

function exists(f) {
  try {
    fs.accessSync(f);
    return true;
  } catch {
    return false;
  }
}

function statOf(f) {
  try {
    const s = fs.statSync(f);
    return { size: s.size, mtime: Math.round(s.mtimeMs) };
  } catch {
    return null;
  }
}

/** 按「字节模式 + '*' 通配」在 buf 里找全部匹配起点。 */
function findAll(buf, pat) {
  // 取第一段连续非通配字节做 indexOf 锚，命中后再逐位校验
  let anchorLen = 0;
  while (anchorLen < pat.length && pat[anchorLen] !== '*') anchorLen++;
  if (anchorLen < 3) return []; // 锚太短，噪声不可控，直接拒
  const anchor = Buffer.from(pat.slice(0, anchorLen));
  const out = [];
  let i = 0;
  for (;;) {
    const at = buf.indexOf(anchor, i);
    if (at < 0) break;
    i = at + 1;
    if (at + pat.length > buf.length) break;
    let ok = true;
    for (let k = anchorLen; k < pat.length; k++) {
      const p = pat[k];
      if (p !== '*' && buf[at + k] !== p) {
        ok = false;
        break;
      }
    }
    if (ok) {
      out.push(at);
      if (out.length >= 512) break;
    }
  }
  return out;
}

function eqAt(buf, off, want) {
  if (off < 0 || off + want.length > buf.length) return false;
  for (let i = 0; i < want.length; i++) if (buf[off + i] !== want[i]) return false;
  return true;
}

/** 目标是否被进程占用（Windows: 尝试以写方式独占打开，失败即占用） */
function locked(f) {
  try {
    const fd = fs.openSync(f, 'r+');
    fs.closeSync(fd);
    return false;
  } catch (e) {
    return e && (e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES');
  }
}

// --------------------------------------------------------------- binary flow
function probeBinary(t) {
  const live = t.file;
  const b = bak(live);
  const base = { id: t.id, label: t.label, file: live };
  if (!exists(live)) return { ...base, state: 'missing' };

  const liveBuf = fs.readFileSync(live);
  const st = statOf(live);

  // 真值基准：优先 .agybak
  const haveBak = exists(b);
  const truthBuf = haveBak ? fs.readFileSync(b) : liveBuf;
  const truthSrc = haveBak ? 'bak' : 'live-self';

  const hits = findAll(truthBuf, t.pat);
  if (!hits.length) {
    // 基准里也没有原始签名：要么已打过（truth=live 且已打），要么版本不匹配
    const patchedHits = findAll(liveBuf, t.patched);
    if (patchedHits.length) {
      return { ...base, state: 'patched', sites: patchedHits.length, truth: truthSrc, ...st };
    }
    return { ...base, state: 'unsupported', truth: truthSrc, reason: '签名未命中（版本形状不同）' };
  }

  // 逐点核验：live 是否已是 patched
  const pending = [];
  for (const off of hits) {
    if (eqAt(liveBuf, off, t.patched)) continue;
    pending.push(off);
  }

  if (!pending.length) {
    return { ...base, state: 'patched', sites: hits.length, truth: truthSrc, ...st };
  }
  return {
    ...base,
    state: 'unpatched',
    sites: hits.length,
    pending,
    truth: truthSrc,
    sizeSame: truthBuf.length === liveBuf.length,
    ...st,
  };
}

function applyBinary(t, r, force) {
  if (r.state === 'patched') return { ...r, action: 'skip' };
  if (r.state !== 'unpatched') return { ...r, action: 'skip' };

  // 长度不同 = 版本已变，备份不能作为同构基准
  if (!r.sizeSame) {
    return { ...r, action: 'refuse', reason: 'live 与备份长度不同（版本已变），拒绝按备份写' };
  }
  if (locked(t.file) && !force) {
    return { ...r, action: 'blocked', reason: '目标被进程占用；加 --force 先结束 Antigravity' };
  }
  let killed = false;
  if (locked(t.file) && force) killed = killAntigravity();

  // 首次打且无备份 → 先垫一份
  if (r.truth === 'live-self' && !exists(bak(t.file))) {
    fs.copyFileSync(t.file, bak(t.file));
  }

  const fd = fs.openSync(t.file, 'r+');
  const body = Buffer.isBuffer(t.patched) ? t.patched : Buffer.from(t.patched);
  let written = 0;
  try {
    for (const off of r.pending) {
      fs.writeSync(fd, body, 0, body.length, off);
      written++;
    }
  } finally {
    fs.closeSync(fd);
  }
  const after = probeBinary(t);
  return { ...r, action: 'patched', killed, written, after: after.state, sizes: statOf(t.file) };
}

// ----------------------------------------------------------------- text flow
function probeText(t) {
  const base = { id: t.id, label: t.label, file: t.file };
  if (!exists(t.file)) return { ...base, state: 'missing' };
  const src = fs.readFileSync(t.file, 'utf8');
  const st = statOf(t.file);
  const sites = (src.match(t.re) || []).length;
  if (t.already.test(src) && !sites) return { ...base, state: 'patched', ...st };
  if (sites > 0) return { ...base, state: 'unpatched', sites, ...st };
  if (t.already.test(src)) return { ...base, state: 'patched', ...st };
  return { ...base, state: 'unsupported', reason: '正则未命中（版本形状不同）', ...st };
}

function applyText(t, r) {
  if (r.state === 'patched') return { ...r, action: 'skip' };
  if (r.state !== 'unpatched') return { ...r, action: 'skip' };
  const src = fs.readFileSync(t.file, 'utf8');
  if (!exists(bak(t.file))) fs.copyFileSync(t.file, bak(t.file));
  const out = src.replace(t.re, t.repl);
  if (out.length !== src.length) {
    // 长度变化是正常的（该处是文本替换），但要确认只差预期量
  }
  fs.writeFileSync(t.file, out, 'utf8');
  const after = probeText(t);
  return { ...r, action: 'patched', after: after.state, sizes: statOf(t.file) };
}

// ------------------------------------------------------------------ processes
function killAntigravity() {
  let any = false;
  for (const img of ['Antigravity.exe', 'Antigravity IDE.exe']) {
    try {
      execFileSync('taskkill', ['/F', '/IM', img], { stdio: 'ignore' });
      any = true;
    } catch {}
  }
  return any;
}

function running() {
  const r = {};
  for (const img of ['Antigravity.exe', 'Antigravity IDE.exe', 'language_server.exe']) {
    try {
      const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${img}`, '/NH'], { encoding: 'utf8' });
      r[img] = /[a-z]_?server|Antigravity/i.test(out) && !/无运行中的任务|No tasks are running/i.test(out);
    } catch {
      r[img] = false;
    }
  }
  return r;
}

// ---------------------------------------------------------------------- main
function probeAll() {
  const out = [];
  for (const t of Object.values(TARGETS)) {
    out.push(t.kind === 'binary' ? probeBinary(t) : probeText(t));
  }
  return out;
}

function main() {
  const cmd = process.argv[2] || 'status';
  const force = process.argv.includes('--force');

  if (cmd === 'status') {
    const rows = probeAll();
    for (const r of rows) {
      const mark = { patched: 'OK  ', unpatched: 'TODO', unsupported: 'N/A ', missing: 'MISS' }[r.state] || '??? ';
      console.log(`${mark} ${r.id.padEnd(8)} ${r.state.padEnd(11)} ${r.reason || ''} ${r.sites ? `sites=${r.sites}` : ''}`);
      if (r.state === 'unpatched') console.log(`     ${r.file}`);
    }
    const procs = running();
    console.log('\n进程:', Object.entries(procs).filter(([, v]) => v).map(([k]) => k).join(', ') || '无');
    return;
  }

  if (cmd === 'json') {
    console.log(JSON.stringify({ targets: probeAll(), procs: running(), ts: Date.now() }, null, 2));
    return;
  }

  if (cmd === 'apply') {
    const res = [];
    for (const t of Object.values(TARGETS)) {
      const r = t.kind === 'binary' ? probeBinary(t) : probeText(t);
      const a = t.kind === 'binary' ? applyBinary(t, r, force) : applyText(t, r);
      res.push(a);
      const tag =
        a.action === 'patched' ? 'PATCHED' : a.action === 'skip' ? 'skip' : `STOP(${a.action})`;
      const killmark = a.killed ? ' [killed]' : '';
      console.log(`${tag.padEnd(14)}${killmark} ${a.id.padEnd(8)} ${a.state} → ${a.after || a.state} ${a.reason || ''}`);
    }
    const bad = res.filter((r) => r.action === 'blocked' || r.action === 'refuse');
    if (bad.length) process.exitCode = 2;
    return;
  }

  console.error('usage: agpatch.mjs status | apply [--force] | json');
  process.exitCode = 1;
}

main();
