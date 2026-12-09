#!/usr/bin/env node
// agpatch-watch.mjs — Antigravity 补丁守门（自建，等价于 auto_patch）
//
// 职责：Antigravity 自更新会把 language_server / main.js / agy.exe 覆盖回原版，
//       这里做「指纹变化 → 重打 → 复核 → 原来在跑就重开」。
//
// 与 agpatch.mjs 的分工：
//   agpatch.mjs        = 补丁引擎（幂等、只读优先、等长替换）
//   agpatch-watch.mjs  = 守门（指纹、循环、日志、状态文件、单实例锁）
//
// 指纹先判：size + mtimeMs 未变 → 直接跳过，不读 450MB 文件（这是能常驻的前提）。
//
// 用法：
//   node agpatch-watch.mjs --once     # 检查一次并修正（开机 / 手动）
//   node agpatch-watch.mjs --watch    # 常驻循环（默认 90s）
//   node agpatch-watch.mjs --status   # 只打印状态
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.join(HERE, 'agpatch.mjs');
const NODE = process.execPath;

const HOME = process.env.USERPROFILE || os.homedir();
const STATE_DIR = path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData/Local'), 'AGPatch');
const STATE = path.join(STATE_DIR, 'state.json');
const LOG = path.join(STATE_DIR, 'watch.log');
const PIDFILE = path.join(STATE_DIR, 'watcher.pid');

const WATCHED = [
  path.join(HOME, 'AppData/Local/Programs/antigravity/resources/bin/language_server.exe'),
  path.join(HOME, 'AppData/Local/Programs/Antigravity IDE/resources/app/out/main.js'),
  path.join(HOME, '.gemini/bin/agy.exe'),
];

const INTERVAL = Number(process.env.AGPATCH_INTERVAL_MS || 90000);

// ------------------------------------------------------------------- helpers
function ensureDir() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  } catch {}
}

function log(line) {
  ensureDir();
  try {
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch {}
}

function readJson(f, dflt) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return dflt;
  }
}

function writeJson(f, o) {
  ensureDir();
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(o, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, f);
  } catch {
    fs.writeFileSync(f, JSON.stringify(o, null, 2), 'utf8');
  }
}

function fingerprint() {
  const fp = {};
  for (const f of WATCHED) {
    try {
      const s = fs.statSync(f);
      fp[f] = `${s.size}:${Math.round(s.mtimeMs)}`;
    } catch {
      fp[f] = 'missing';
    }
  }
  return fp;
}

function sameFp(a, b) {
  if (!a || !b) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
}

function engine(args) {
  // args 必须是数组：传 'apply --force' 会被当成单个 argv，引擎只认 process.argv[2]
  const out = execFileSync(NODE, [ENGINE, ...args], { encoding: 'utf8', timeout: 300000 });
  return out;
}

function engineJson() {
  try {
    return JSON.parse(engine(['json']));
  } catch (e) {
    return { error: String(e && e.message) };
  }
}

function appRunning() {
  for (const img of ['Antigravity.exe', 'Antigravity IDE.exe']) {
    try {
      const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${img}`, '/NH'], { encoding: 'utf8' });
      if (!/无运行中的任务|No tasks are running/i.test(out) && new RegExp(img.replace(/\./g, '\\.'), 'i').test(out)) {
        return true;
      }
    } catch {}
  }
  return false;
}

// ------------------------------------------------------------------ singleton
function acquireLock() {
  ensureDir();
  try {
    const pid = Number(fs.readFileSync(PIDFILE, 'utf8').trim());
    if (pid && pid !== process.pid) {
      try {
        process.kill(pid, 0); // 活着
        return false;
      } catch {}
    }
  } catch {}
  fs.writeFileSync(PIDFILE, String(process.pid), 'utf8');
  return true;
}

function releaseLock() {
  try {
    if (Number(fs.readFileSync(PIDFILE, 'utf8').trim()) === process.pid) fs.unlinkSync(PIDFILE);
  } catch {}
}

// ------------------------------------------------------------------- one pass
function pass(reason) {
  const prev = readJson(STATE, {}) || {};
  const fp = fingerprint();

  // 指纹没变 → 跳过（不读大文件）
  if (reason !== 'forced' && sameFp(prev.fp, fp) && prev.lastState === 'all-patched') {
    return { skipped: 'fingerprint-unchanged' };
  }

  const snap = engineJson();
  if (snap.error) {
    log(`engine error: ${snap.error}`);
    writeJson(STATE, { ...prev, fp, lastCheck: Date.now(), lastState: 'engine-error', lastError: snap.error });
    return { error: snap.error };
  }

  const todo = (snap.targets || []).filter((t) => t.state === 'unpatched');
  const bad = (snap.targets || []).filter((t) => t.state === 'unsupported' || t.state === 'missing');

  if (!todo.length) {
    const state = bad.length ? 'partial' : 'all-patched';
    if (prev.lastState !== state) log(`state → ${state} (no work)`);
    writeJson(STATE, {
      ...prev,
      fp,
      lastCheck: Date.now(),
      lastState: state,
      patched: Date.now(),
      unsupported: bad.map((b) => b.id),
    });
    return { state, patchedCount: 0 };
  }

  // 需要重打：记录原本是否在跑，用完重开
  const wasRunning = appRunning();
  log(`drift detected → repatch (${todo.map((t) => t.id).join(',')}), appRunning=${wasRunning}`);

  let res;
  try {
    res = engine(['apply', '--force']);
  } catch (e) {
    log(`apply failed: ${e && e.message}`);
    writeJson(STATE, { ...prev, fp, lastCheck: Date.now(), lastState: 'apply-error', lastError: String(e && e.message) });
    return { error: String(e && e.message) };
  }

  const after = engineJson();
  const stillTodo = (after.targets || []).filter((t) => t.state === 'unpatched');
  const fpAfter = fingerprint();
  const state = stillTodo.length ? 'incomplete' : 'all-patched';

  // 只有本次真的结束过进程才重开：仅在依赖 wasRunning 会造成双开
  const killed = /\[killed\]/.test(res);
  log(`repatch done → ${state}${killed ? ' (killed app)' : ' (no kill needed)'}${stillTodo.length ? ' (still: ' + stillTodo.map((t) => t.id).join(',') + ')' : ''}`);

  writeJson(STATE, {
    ...prev,
    fp: fpAfter,
    lastCheck: Date.now(),
    lastState: state,
    lastRepatch: Date.now(),
    repatchCount: (prev.repatchCount || 0) + (stillTodo.length ? 0 : 1),
    failedFingerprint: stillTodo.length ? fp : '',
    lastOutput: res.split('\n').filter(Boolean).slice(-6),
  });

  if (killed && !stillTodo.length) {
    log('app was killed by patcher → relaunching');
    relaunch();
  }

  return { state, patchedCount: todo.length, output: res };
}

function relaunch() {
  const exe = path.join(HOME, 'AppData/Local/Programs/antigravity/Antigravity.exe');
  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch (e) {
    log(`relaunch failed: ${e && e.message}`);
  }
}

// ------------------------------------------------------------------------ main
function main() {
  const argv = process.argv.slice(2);

  if (argv.includes('--status')) {
    const st = readJson(STATE, {});
    const snap = engineJson();
    console.log(
      JSON.stringify(
        {
          state: st,
          targets: (snap.targets || []).map((t) => ({ id: t.id, state: t.state, sites: t.sites })),
          procs: snap.procs,
        },
        null,
        2
      )
    );
    return;
  }

  if (argv.includes('--once')) {
    const r = pass('forced');
    console.log(JSON.stringify(r));
    return;
  }

  if (argv.includes('--watch')) {
    if (!acquireLock()) {
      console.log('another watcher is running');
      return;
    }
    log(`watcher start pid=${process.pid} interval=${INTERVAL}ms`);
    const tick = () => {
      try {
        pass('tick');
      } catch (e) {
        log(`tick error: ${e && e.message}`);
      }
    };
    tick();
    const timer = setInterval(tick, INTERVAL);
    const bye = () => {
      log('watcher stop');
      clearInterval(timer);
      releaseLock();
      process.exit(0);
    };
    process.on('SIGINT', bye);
    process.on('SIGTERM', bye);
    process.on('exit', releaseLock);
    return;
  }

  console.log('usage: agpatch-watch.mjs --once | --watch | --status');
}

main();
