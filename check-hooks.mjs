#!/usr/bin/env node
/**
 * check-hooks.mjs — Antigravity 插件 hooks 加载前置自检
 *
 * 解决的问题：插件装好了、面板里却在、但它的钩子完全不生效（防漂移锚点 /
 * 锁守卫 / 提交门禁全静默失效）。语言服务器启动时会解析每份 hooks.json，
 * **只要有一个事件形态写错，整份文件被丢弃**，该插件四类钩子全部不加载，
 * 客户端只留一行容易被忽略的日志：
 *
 *   hooks.go:350] failed to parse hooks for plugin at <dir>: invalid hook "<组名>":
 *                 PreInvocation[0]: command hook must specify 'command'
 *
 * 真因不是缺 command，而是 `PreInvocation` 被多包了一层 `{"hooks":[...]}` 外壳 ——
 * 语言服务器把外壳当成 hook 本体去读 command，读不到就整份作废。
 *
 * 形态规则（实测得出，别改）：
 *   GROUP 形态（必须带 matcher 外壳）: PreToolUse / PostToolUse
 *         [ { "matcher": "run_command|edit_file", "hooks": [ {type,command,timeout} ] } ]
 *   FLAT 形态（必须扁平，禁止外壳）: SessionStart / SessionEnd / PreInvocation /
 *         PostInvocation / Stop / SubagentStop / UserPromptSubmit / Notification / PreCompact
 *         [ { "type": "command", "command": "...", "timeout": 5 } ]
 *
 * 本脚本只读：不修改任何插件文件，不执行任何 hook 命令，只做静态前置校验。
 *
 * 用法：
 *   node check-hooks.mjs                     # 扫用户插件目录
 *   node check-hooks.mjs --all               # 用户插件 + 内置插件一起扫
 *   node check-hooks.mjs --dir <PATH>        # 指定插件根目录（可重复）
 *   node check-hooks.mjs --json              # 机器可读
 *   node check-hooks.mjs --strict            # 警告与提示也算失败（CI 用）
 *   node check-hooks.mjs --verbose           # 列出每个事件的形态与判定
 *
 * 退出码：
 *   0 = 全部插件可加载（可能带 INFO，如缺 version）
 *   2 = 有致命问题 —— 该插件 hooks 会被整份丢弃
 *   3 = 插件目录不存在 / 里面没有插件
 *   4 = 没有致命问题，但有警告（command 路径不存在、未知事件名等）
 *   5 = 参数错误
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = '1.0.0';
const HOME = process.env.USERPROFILE || os.homedir();

const DEFAULT_DIRS = [path.join(HOME, '.gemini', 'config', 'plugins')];
const BUILTIN_DIRS = [path.join(HOME, '.gemini', 'antigravity', 'builtin', 'plugins')];

// 需要 matcher 外壳的事件（工具调用类：一个 matcher 匹配多个工具，再挂多个 hook）
const GROUP_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

// 必须扁平的事件（生命周期类：没有 matcher 概念，外壳会直接让整份文件解析失败）
const FLAT_EVENTS = new Set([
  'SessionStart',
  'SessionEnd',
  'PreInvocation',
  'PostInvocation',
  'Stop',
  'SubagentStop',
  'UserPromptSubmit',
  'Notification',
  'PreCompact',
  'PostCompact',
]);

const SCRIPT_EXT = /\.(mjs|cjs|js|ts|ps1|exe|bat|cmd|py)$/i;

// ------------------------------------------------------------------ 参数

function parseArgs(argv) {
  const o = { dirs: [], all: false, json: false, strict: false, verbose: false, help: false, version: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--all') o.all = true;
    else if (a === '--strict') o.strict = true;
    else if (a === '--verbose' || a === '-v') o.verbose = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--version') o.version = true;
    else if (a === '--dir') {
      const v = argv[++i];
      if (!v) {
        console.error('--dir 需要一个路径');
        o.bad = true;
      } else o.dirs.push(v);
    } else {
      console.error(`unknown argument: ${a}`);
      o.bad = true;
    }
  }
  if (!o.dirs.length) o.dirs = o.all ? [...DEFAULT_DIRS, ...BUILTIN_DIRS] : [...DEFAULT_DIRS];
  return o;
}

function usage() {
  console.log(`check-hooks.mjs ${VERSION} — Antigravity 插件 hooks 加载前置自检

usage:
  node check-hooks.mjs [--all] [--dir <PATH>]... [--json] [--strict] [--verbose]

  --all        同时扫用户插件目录与内置插件目录
  --dir <PATH> 指定插件根目录（可重复传）
  --json       机器可读输出
  --strict     警告（WARN）与提示（INFO）也算失败，便于接 CI
  --verbose    列出每个插件的每个事件形态与判定

默认扫描目录：
  ${path.join(HOME, '.gemini', 'config', 'plugins')}
${BUILTIN_DIRS.map((d) => `  ${d}`).join('\n')}

形态规则：
  GROUP（必须 {matcher, hooks:[...]} 外壳）: ${[...GROUP_EVENTS].join(', ')}
  FLAT（必须扁平，禁止外壳）: ${[...FLAT_EVENTS].join(', ')}

退出码：0 全通过 / 2 有致命（hooks 会被整份丢弃）/ 3 目录或插件不存在 / 4 仅警告 / 5 参数错误`);
}

// ------------------------------------------------------------------ 工具

function issue(level, code, message, extra) {
  return { level, code, message, ...(extra || {}) };
}

function tokenizeCommand(cmd) {
  const out = [];
  let cur = '';
  let quote = '';
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ' ' || ch === '\t') {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function isAbsolutePath(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('/');
}

// 校验 command 里出现的脚本/可执行文件是否存在（PATH 里的裸命令不判）
function checkCommandPaths(command, pluginDir) {
  const missing = [];
  for (const tok of tokenizeCommand(command)) {
    if (!SCRIPT_EXT.test(tok)) continue;
    let target;
    if (isAbsolutePath(tok)) target = tok;
    else if (tok.includes('/') || tok.includes('\\')) target = path.resolve(pluginDir, tok);
    else continue; // 裸文件名，交给 PATH 查找，不判
    if (!fs.existsSync(target)) missing.push(target);
  }
  return missing;
}

// 单个 hook 项的结构校验（GROUP 内层与 FLAT 项共用）
function validateHookItem(item, where, pluginDir, issues) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    issues.push(issue('FATAL', 'HOOK_NOT_OBJECT', `${where} 不是对象`, { where }));
    return;
  }
  const type = typeof item.type === 'string' ? item.type : '';
  if (!type) {
    issues.push(issue('FATAL', 'HOOK_NO_TYPE', `${where}: 缺 type 字段`, { where }));
  } else if (type !== 'command') {
    issues.push(issue('WARN', 'HOOK_TYPE_UNKNOWN', `${where}: type="${type}" 不是已知的 "command"`, { where }));
  }
  if (typeof item.command !== 'string' || !item.command.trim()) {
    issues.push(issue('FATAL', 'HOOK_NO_COMMAND', `${where}: command hook must specify 'command'`, { where }));
    return;
  }
  if (item.timeout !== undefined && (typeof item.timeout !== 'number' || !Number.isFinite(item.timeout))) {
    issues.push(issue('WARN', 'HOOK_BAD_TIMEOUT', `${where}: timeout 不是数字（${JSON.stringify(item.timeout)}）`, { where }));
  }
  for (const miss of checkCommandPaths(item.command, pluginDir)) {
    issues.push(issue('WARN', 'HOOK_CMD_PATH_MISSING', `${where}: command 引用的文件不存在 -> ${miss}`, { where }));
  }
}

// 判定一份 hooks.json（只做静态结构校验，不执行）
function checkHooksDoc(doc, pluginName, pluginDir, issues) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    issues.push(issue('FATAL', 'HOOKS_NOT_OBJECT', 'hooks.json 顶层不是对象'));
    return { events: [] };
  }

  // 顶层两种形态：
  //   A) 包一层组名  { "<plugin-name>": { "PreToolUse": [...] } }   ← 实际安装的都是这种
  //   B) 直接事件表  { "PreToolUse": [...] }
  const topKeys = Object.keys(doc);
  if (!topKeys.length) {
    issues.push(issue('FATAL', 'HOOKS_EMPTY', 'hooks.json 是空对象'));
    return { events: [] };
  }
  let groupName = '';
  let eventsObj = doc;
  const hasKnownEvent = topKeys.some((k) => GROUP_EVENTS.has(k) || FLAT_EVENTS.has(k));
  if (!hasKnownEvent) {
    // 顶层不含任何已知事件名 → 认为顶层是组名层
    groupName = topKeys[0];
    const inner = doc[groupName];
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
      issues.push(issue('FATAL', 'HOOKS_BAD_GROUP', `hooks.json 组 "${groupName}" 的内容不是对象`));
      return { events: [] };
    }
    eventsObj = inner;
    if (pluginName && groupName !== pluginName) {
      issues.push(
        issue('INFO', 'GROUP_NAME_MISMATCH', `hooks.json 外层组名 "${groupName}" 与 plugin.json 的 name "${pluginName}" 不一致（实测不影响加载）`)
      );
    }
  }

  const seen = [];
  for (const ev of Object.keys(eventsObj)) {
    const entries = eventsObj[ev];
    if (!Array.isArray(entries)) {
      issues.push(issue('FATAL', 'EVENT_NOT_ARRAY', `${ev}: 值不是数组`, { event: ev }));
      continue;
    }
    if (!entries.length) {
      issues.push(issue('WARN', 'EVENT_EMPTY', `${ev}: 空数组`, { event: ev }));
      continue;
    }

    const expectGroup = GROUP_EVENTS.has(ev);
    const expectFlat = FLAT_EVENTS.has(ev);
    const shapes = entries.map((e) =>
      e && typeof e === 'object' && !Array.isArray(e) && ('hooks' in e || 'matcher' in e) ? 'GROUP' : 'FLAT'
    );
    const shape = shapes.every((s) => s === shapes[0]) ? shapes[0] : 'MIXED';
    seen.push({ event: ev, shape, expect: expectGroup ? 'GROUP' : expectFlat ? 'FLAT' : '?' });

    if (!expectGroup && !expectFlat) {
      issues.push(issue('WARN', 'EVENT_UNKNOWN', `${ev}: 未知事件名，按实际形态（${shape}）只做单项校验`, { event: ev }));
    } else if (shape === 'MIXED') {
      issues.push(issue('FATAL', 'EVENT_SHAPE_MIXED', `${ev}: 同一事件里混用了 GROUP 与 FLAT 两种条目`, { event: ev }));
    } else if (expectGroup && shape === 'FLAT') {
      issues.push(
        issue('FATAL', 'EVENT_NEEDS_GROUP', `${ev}: 需要 {matcher, hooks:[...]} 外壳，现在是扁平条目`, { event: ev })
      );
    } else if (expectFlat && shape === 'GROUP') {
      // 复刻语言服务器原文，方便与日志对照
      issues.push(
        issue(
          'FATAL',
          'EVENT_NEEDS_FLAT',
          `${ev}: 多了 {"hooks":[...]} 外壳 -> 语言服务器报 "${ev}[0]: command hook must specify 'command'" 并丢弃整份 hooks.json`,
          { event: ev }
        )
      );
    }

    entries.forEach((entry, i) => {
      const where = `${ev}[${i}]`;
      if (shapes[i] === 'GROUP') {
        if (!Array.isArray(entry.hooks) || !entry.hooks.length) {
          issues.push(issue('FATAL', 'GROUP_NO_HOOKS', `${where}: hooks 不是非空数组`, { where, event: ev }));
          return;
        }
        if (typeof entry.matcher !== 'string' || !entry.matcher.trim()) {
          issues.push(issue('WARN', 'GROUP_NO_MATCHER', `${where}: 缺 matcher（会匹配不到任何工具）`, { where, event: ev }));
        }
        entry.hooks.forEach((h, j) => validateHookItem(h, `${where}.hooks[${j}]`, pluginDir, issues));
      } else {
        validateHookItem(entry, where, pluginDir, issues);
      }
    });
  }

  return { events: seen, groupName };
}

// 扫描一个插件根目录
function scanRoot(root, opts) {
  const plugins = [];
  if (!fs.existsSync(root)) return { root, exists: false, plugins };

  const names = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();

  for (const name of names) {
    const dir = path.join(root, name);
    const issues = [];
    const result = { name, dir, pluginJson: null, hooksFile: null, events: [], issues, hasHooks: false };

    // plugin.json
    const pjPath = path.join(dir, 'plugin.json');
    if (!fs.existsSync(pjPath)) {
      issues.push(issue('WARN', 'NO_PLUGIN_JSON', '缺 plugin.json（语言服务器靠它识别插件）'));
    } else {
      let raw = fs.readFileSync(pjPath, 'utf8').replace(/^\uFEFF/, '');
      try {
        const pj = JSON.parse(raw);
        result.pluginJson = pj;
        if (!pj || typeof pj !== 'object') throw new Error('not an object');
        if (!pj.name) issues.push(issue('WARN', 'PLUGIN_NO_NAME', 'plugin.json 缺 name'));
        if (!pj.version) issues.push(issue('INFO', 'PLUGIN_NO_VERSION', 'plugin.json 缺 version'));
        if (!pj.displayName) {
          issues.push(issue('INFO', 'PLUGIN_NO_DISPLAYNAME', 'plugin.json 缺 displayName（UI 可能只显示 name，官方模板也这样）'));
        }
      } catch (err) {
        issues.push(issue('FATAL', 'PLUGIN_JSON_BAD', `plugin.json 不是合法 JSON: ${err.message}`));
      }
    }

    // hooks.json
    const hkPath = path.join(dir, 'hooks.json');
    if (fs.existsSync(hkPath)) {
      result.hasHooks = true;
      result.hooksFile = hkPath;
      const raw = fs.readFileSync(hkPath, 'utf8').replace(/^\uFEFF/, '');
      let doc;
      try {
        doc = JSON.parse(raw);
      } catch (err) {
        issues.push(issue('FATAL', 'HOOKS_JSON_BAD', `hooks.json 不是合法 JSON: ${err.message}`));
        doc = null;
      }
      if (doc) {
        const r = checkHooksDoc(doc, result.pluginJson?.name || name, dir, issues);
        result.events = r.events || [];
      }
    }

    result.fatal = issues.filter((x) => x.level === 'FATAL').length;
    result.warn = issues.filter((x) => x.level === 'WARN').length;
    result.info = issues.filter((x) => x.level === 'INFO').length;
    result.ok = result.fatal === 0;
    plugins.push(result);
  }

  return { root, exists: true, plugins };
}

// ------------------------------------------------------------------ 输出

const COLOR = process.stdout.isTTY
  ? { r: '\u001b[31m', g: '\u001b[32m', y: '\u001b[33m', b: '\u001b[36m', d: '\u001b[2m', z: '\u001b[0m' }
  : { r: '', g: '', y: '', b: '', d: '', z: '' };

function printReport(report, opts) {
  console.log(`check-hooks.mjs ${VERSION} — Antigravity 插件 hooks 加载前置自检`);
  console.log('');

  for (const r of report.roots) {
    if (!r.exists) {
      console.log(`${COLOR.y}目录不存在${COLOR.z}  ${r.root}`);
      continue;
    }
    console.log(`${COLOR.b}[${r.root}]${COLOR.z}  ${r.plugins.length} 个插件`);
  }
  console.log('');

  const pad = (s, n) => {
    const w = [...s].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0);
    return s + ' '.repeat(Math.max(0, n - w));
  };

  for (const p of report.plugins) {
    const tag = p.fatal ? `${COLOR.r}FATAL${COLOR.z}` : p.warn ? `${COLOR.y}WARN ${COLOR.z}` : `${COLOR.g}OK   ${COLOR.z}`;
    const hooksNote = p.hasHooks ? `${p.events.length} 个事件` : '无 hooks.json';
    console.log(`  ${tag}  ${pad(p.name, 22)} ${hooksNote}`);
    for (const it of p.issues) {
      const c = it.level === 'FATAL' ? COLOR.r : it.level === 'WARN' ? COLOR.y : COLOR.d;
      console.log(`         ${c}${it.level}${COLOR.z}  ${it.message}`);
    }
    if (opts.verbose && p.events.length) {
      for (const e of p.events) {
        const mark = e.expect === '?' ? COLOR.d + '?' + COLOR.z : e.shape === e.expect ? COLOR.g + '✓' + COLOR.z : COLOR.r + '✗' + COLOR.z;
        console.log(`         ${mark} ${pad(e.event, 18)} 实际=${pad(e.shape, 6)} 期望=${e.expect}`);
      }
    }
  }

  const s = report.summary;
  console.log('');
  console.log(
    `汇总: 插件 ${s.plugins} 个 | FATAL ${s.fatal} | WARN ${s.warn} | INFO ${s.info} | 有 hooks 的 ${s.withHooks} 个`
  );
  console.log('');
  if (s.fatal) {
    console.log(`${COLOR.r}结论: ${s.fatalPlugins} 个插件的 hooks 会被语言服务器整份丢弃 —— 修好 JSON 形态后无需重启，重读即生效。${COLOR.z}`);
  } else if (s.warn) {
    console.log(`${COLOR.y}结论: 都能加载，但有 ${s.warn} 条警告，建议看一眼。${COLOR.z}`);
  } else {
    console.log(`${COLOR.g}结论: 全部插件可正常加载。${COLOR.z}`);
  }
}

// ------------------------------------------------------------------ main

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return 0;
  }
  if (opts.version) {
    console.log(VERSION);
    return 0;
  }
  if (opts.bad) {
    usage();
    return 5;
  }

  const roots = [];
  const all = [];
  for (const dir of opts.dirs) {
    const r = scanRoot(path.resolve(dir), opts);
    roots.push(r);
    all.push(...r.plugins);
  }

  const summary = {
    plugins: all.length,
    fatal: all.reduce((a, p) => a + p.fatal, 0),
    warn: all.reduce((a, p) => a + p.warn, 0),
    info: all.reduce((a, p) => a + p.info, 0),
    withHooks: all.filter((p) => p.hasHooks).length,
    fatalPlugins: all.filter((p) => p.fatal).length,
  };

  let exit;
  if (!all.length) exit = 3;
  else if (summary.fatal) exit = 2;
  else if (summary.warn) exit = 4;
  else exit = 0;

  if (opts.strict && exit === 0 && (summary.warn || summary.info)) exit = summary.warn ? 4 : 1;

  const verdict = exit === 0 ? 'OK' : exit === 2 ? 'FATAL' : exit === 3 ? 'NO_PLUGINS' : exit === 4 ? 'WARN' : 'STRICT_DIFF';

  const report = {
    version: VERSION,
    dirs: opts.dirs,
    roots,
    plugins: all,
    summary,
    verdict,
    exit,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report, opts);
  }

  return exit;
}

process.exitCode = main();
