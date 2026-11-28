#!/usr/bin/env node
// board/cli.mjs —— 看板的唯一写入口。
// 规矩：所有字段有上限；写条目必须带 commit；路径只允许三区；非法写入直接失败并返回 E_ 码。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CAPS, cap, chars, KINDS, PRIORITY, STATUS, ZONES, checkLink, zoneOf, validateItem, stableStringify } from './lib/schema.mjs';
import { renderHtml } from './lib/render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DATA = path.join(HERE, 'data', 'board.json');
const STATE = path.join(HERE, '.state', 'last-read.json');
const OUT_HTML = path.join(ZONES.vault, 'chat-lite-看板.html');

const die = (code, msg) => { const e = new Error(msg); e.code = code; throw e; };
const nowISO = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const short = c => String(c || '').trim().slice(0, 8);

function load() {
  if (!fs.existsSync(DATA)) die('E_NO_DATA', 'board.json 不存在：' + DATA);
  return JSON.parse(fs.readFileSync(DATA, 'utf8'));
}
function digest(d) {
  return crypto.createHash('sha256')
    .update(stableStringify({ schema: d.schema, facts: d.facts, gates: d.gates, items: d.items }))
    .digest('hex');
}
function verify(d) {
  if (d.hash && digest(d) !== d.hash) {
    die('E_TAMPERED', '完整性校验失败：board.json 被绕过 CLI 改过。核对无误后运行  node board/cli.mjs repair --accept');
  }
}
function save(d, opts) {
  d.schema = d.schema || 1;
  d.facts = d.facts || {};
  d.updatedAt = nowISO();
  d.hash = digest(d);
  fs.mkdirSync(path.dirname(DATA), { recursive: true });
  const tmp = DATA + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, DATA);
  if (!(opts && opts.noRender)) render(d);
}
function render(d) {
  fs.mkdirSync(path.dirname(OUT_HTML), { recursive: true });
  fs.writeFileSync(OUT_HTML, renderHtml(d, { generatedAt: nowISO() }), 'utf8');
  return OUT_HTML;
}
function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return { lastRead: 0 }; } }
function writeState(s) { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 2), 'utf8'); }

function findItem(d, id) {
  const it = d.items.find(x => x.id === id);
  if (!it) die('E_NO_ITEM', '条目不存在：' + id);
  return it;
}
function nextId(d, prefix) {
  let n = 1;
  while (d.items.some(i => i.id === prefix + '-' + String(n).padStart(3, '0'))) n++;
  return prefix + '-' + String(n).padStart(3, '0');
}

// ---------- 参数解析 ----------
function parseArgs(argv) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-m') { out.flags.m = argv[++i]; continue; }
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = (i + 1 < argv.length && !argv[i + 1].startsWith('--')) ? argv[++i] : true;
      out.flags[k] = v;
    } else out._.push(a);
  }
  return out;
}

// ---------- 命令 ----------
const CMD = {};

CMD.show = (d, a) => {
  const f = d.facts || {};
  const br = f.branches || {};
  const st = readState();
  const since = st.lastRead || 0;
  const items = d.items || [];
  const tasks = items.filter(i => i.kind === 'task');
  const active = tasks.filter(t => t.status === 'doing' || t.status === 'todo');
  const revs = [];
  items.forEach(it => (it.revisions || []).forEach(r => revs.push({ it, r })));
  revs.sort((x, y) => String(x.r.at).localeCompare(String(y.r.at)));
  const changed = revs.filter(x => Date.parse(x.r.at) > since);

  const L = [];
  L.push('chat-lite board · ' + nowISO().replace('T', ' ').replace('Z', '') + (st.lastRead ? '' : '   (first read)'));
  L.push('FACTS   product ' + ((f.product && f.product.name) || '?') +
    ' | main ' + (br.main || '?') + ' | maint ' + (br.maintenance || '?') +
    ' | even ' + (br.even ? 'yes' : 'NO') +
    ' | installed ' + ((f.installed && f.installed.summary) || '—') +
    ' | device ' + (f.device || 'none'));
  const g = (d.gates || []).map((x, i) => (i + 1) + '.' + x.short).join('  ');
  L.push('GATE    ' + g);
  if (!st.lastRead) {
    L.push('CHANGED （首次读取，基线已建立；之后只显示增量）');
  } else if (changed.length) {
    L.push('CHANGED since ' + new Date(since).toISOString().slice(0, 16).replace('T', ' ') + '  (' + changed.length + ')');
    changed.slice(-6).forEach(x => L.push('  + ' + (x.r.commit ? short(x.r.commit) : '(migrated)') + '  ' + x.r.summary + '   [' + x.it.id + ']'));
    if (changed.length > 6) L.push('  … 另有 ' + (changed.length - 6) + ' 条，见 board.html');
  } else {
    L.push('CHANGED （上次读之后没有变化）');
  }
  const pri = { P0: 0, P1: 1, P2: 2, P3: 3 };
  active.sort((x, y) => (pri[x.priority] ?? 9) - (pri[y.priority] ?? 9));
  const byPri = {};
  active.forEach(t => { byPri[t.priority || '-'] = (byPri[t.priority || '-'] || 0) + 1; });
  L.push('TODO    ' + active.length + ' active / ' + tasks.length + ' total   ' +
    Object.keys(byPri).sort().map(k => k + ' ' + byPri[k]).join(' · '));
  const lim = parseInt(a.flags.limit || '8', 10);
  active.slice(0, lim).forEach(t => {
    L.push('  ' + String(t.priority || '--').padEnd(3) + ' ' + String(t.status).padEnd(6) + ' ' +
      t.id.padEnd(12) + ' ' + t.title + (t.acceptance ? '   → ' + t.acceptance : ''));
  });
  if (active.length > lim) L.push('  … 另有 ' + (active.length - lim) + ' 项（board.html 展开）');
  const counts = ['rule', 'lesson', 'release', 'doc'].map(k => k + ' ' + items.filter(i => i.kind === k).length).join(' | ');
  L.push('LIB     ' + counts);
  console.log(L.join('\n'));
  if (!a.flags['no-mark']) writeState({ lastRead: Date.now() });
};

CMD.log = (d, a) => {
  const commit = String(a.flags.commit || '');
  if (!commit) die('E_COMMIT_REQUIRED', '写变更必须带 --commit <hash>（看板只记已落盘的事实）');
  let full = '';
  try { full = execSync('git rev-parse --verify ' + commit, { cwd: REPO, encoding: 'utf8' }).trim(); }
  catch (e) { die('E_BAD_COMMIT', 'commit 不存在：' + commit); }
  const ids = String(a.flags.item || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!ids.length) die('E_ITEM_REQUIRED', '必须指定 --item <id>[,id2]');
  const summary = cap('summary', a.flags.m || a.flags.summary || '');
  if (!summary) die('E_SUMMARY_REQUIRED', '必须给一句 --m "≤80 字"');
  const at = a.flags.at || nowISO();
  ids.forEach(id => {
    const it = findItem(d, id);
    it.revisions = it.revisions || [];
    it.revisions.push({ at, commit: full, summary, by: a.flags.by || 'agent' });
    if (a.flags.current !== undefined) it.current = cap('current', a.flags.current);
  });
  save(d);
  console.log('logged ' + ids.join(',') + ' ← ' + short(full) + '  ' + summary);
};

CMD.item = (d, a) => {
  const sub = a._[0];
  if (sub === 'add') {
    const kind = String(a.flags.kind || 'task');
    if (!KINDS[kind]) die('E_KIND', '未知 kind：' + kind);
    const id = a.flags.id || (kind === 'task' ? nextId(d, 'todo') : kind + '-' + String(Date.now()).slice(-5));
    const it = { id, kind };
    ['title', 'current', 'why', 'acceptance', 'evidence', 'priority', 'status', 'source'].forEach(k => {
      if (a.flags[k] !== undefined) it[k] = (k === 'title' || k === 'current' || k === 'why' || k === 'acceptance' || k === 'evidence') ? cap(k, a.flags[k]) : a.flags[k];
    });
    if (kind === 'task') { it.status = it.status || 'parked'; it.priority = it.priority || 'P2'; }
    if (kind === 'release') it.commit = a.flags.commit;
    if (kind === 'doc') it.links = String(a.flags.links || '').split(',').map(s => s.trim()).filter(Boolean).map(p => Object.assign({ path: path.resolve(p) }, { zone: zoneOf(p) }));
    if (a.flags.links && kind !== 'doc') it.links = String(a.flags.links).split(',').map(s => s.trim()).filter(Boolean);
    it.revisions = [];
    const errs = validateItem(it);
    if (errs.length) die('E_INVALID', errs.join('; '));
    d.items.push(it);
    save(d);
    console.log('added ' + id + '  ' + it.title);
    return;
  }
  if (sub === 'state') {
    const it = findItem(d, a._[1]);
    const st = a._[2];
    if (it.kind === 'task' && !STATUS.task.includes(st)) die('E_STATUS', '状态必须是 todo/doing/done/parked');
    if (it.kind === 'release' && !STATUS.release.includes(st)) die('E_STATUS', '验收必须是 已验/待验/未验');
    it.status = st; if (it.kind === 'release') it.verified = st;
    const errs = validateItem(it, new Set(d.items.filter(x => x !== it).map(x => x.id)));
    if (errs.length) die('E_INVALID', errs.join('; '));
    save(d);
    console.log('state ' + it.id + ' → ' + st);
    return;
  }
  if (sub === 'set') {
    const it = findItem(d, a._[1]);
    ['current', 'why', 'acceptance', 'evidence', 'title', 'priority', 'source', 'verified', 'commit', 'installedAt'].forEach(k => {
      if (a.flags[k] !== undefined) {
        it[k] = ['current', 'why', 'acceptance', 'evidence', 'title'].includes(k) ? cap(k, a.flags[k]) : a.flags[k];
      }
    });
    if (a.flags.links !== undefined) it.links = String(a.flags.links).split(',').map(s => s.trim()).filter(Boolean);
    const errs = validateItem(it, new Set(d.items.filter(x => x !== it).map(x => x.id)));
    if (errs.length) die('E_INVALID', errs.join('; '));
    save(d);
    console.log('updated ' + it.id);
    return;
  }
  if (sub === 'list') {
    const kind = a.flags.kind;
    d.items.filter(i => !kind || i.kind === kind).forEach(i =>
      console.log(i.id.padEnd(14) + ' ' + String(i.status || i.verified || '').padEnd(7) + ' ' + i.title));
    return;
  }
  die('E_USAGE', 'item 子命令：add | state | set | list');
};

CMD.facts = (d, a) => {
  if (a._[0] !== 'sync') die('E_USAGE', 'facts sync [--device]');
  const f = d.facts = d.facts || {};
  const run = (cmd, fallback) => { try { return execSync(cmd, { cwd: REPO, encoding: 'utf8' }).trim(); } catch (e) { return fallback; } };
  const main = run('git rev-parse --short main', '');
  const maint = run('git rev-parse --short maintenance', '');
  const ahead = run('git rev-list --count main..maintenance', '?');
  const behind = run('git rev-list --count maintenance..main', '?');
  f.branches = { main, maintenance: maint, even: (ahead === '0' && behind === '0'), aheadBehind: ahead + '/' + behind };
  const gradle = fs.readFileSync(path.join(REPO, 'android', 'app', 'build.gradle'), 'utf8');
  const pm = gradle.match(/versionNameFull\s*=\s*isMain\s*\?\s*"([^"]+)"/);
  const pc = gradle.match(/versionCode\s+(\d+)/);
  f.product = { name: pm ? pm[1] : '?', versionCode: pc ? Number(pc[1]) : 0 };
  const html = fs.readFileSync(path.join(REPO, 'www', 'index.html'), 'utf8');
  const mods = [];
  const re = /<(?:script src|link rel="stylesheet" href)="([^"?]+)\?v=(\d+)"/g;
  let m;
  while ((m = re.exec(html))) {
    const file = m[1].split('/').pop();
    const p = path.join(REPO, 'www', m[1]);
    let lines = null;
    try { lines = fs.readFileSync(p, 'utf8').split('\n').length; } catch (e) {}
    mods.push({ file, ver: Number(m[2]), lines });
  }
  f.modules = mods;
  let dev = null, installed = {};
  if (a.flags.device) {
    const adb = execSync('adb devices', { encoding: 'utf8' }).split('\n').slice(1).map(s => s.trim()).filter(Boolean);
    dev = adb.length ? adb[0].split(/\s+/)[0] : null;
    [['main', 'com.avelec.chatlite'], ['maintenance', 'com.avelec.chatlite.maintenance']].forEach(pair => {
      try {
        const out = execSync('adb shell "dumpsys package ' + pair[1] + ' | grep lastUpdateTime"', { encoding: 'utf8' }).trim();
        const t = (out.match(/lastUpdateTime=([0-9-]+ [0-9:]+)/) || [])[1];
        if (t) installed[pair[0]] = { pkg: pair[1], at: t };
      } catch (e) {}
    });
  }
  f.device = dev;
  f.installed = { summary: Object.keys(installed).map(k => k + ' ' + installed[k].at.slice(5, 16)).join(' · '), detail: installed };
  f.syncedAt = nowISO();
  save(d);
  console.log('facts synced: main=' + main + ' maint=' + maint + ' even=' + f.branches.even + ' modules=' + mods.length + (dev ? ' device=' + dev : ''));
};

CMD.render = (d) => { console.log('wrote ' + render(d)); };

CMD.doctor = (d) => {
  const issues = [];
  const ids = new Set();
  d.items.forEach(it => {
    if (ids.has(it.id)) issues.push('E_DUP ' + it.id);
    ids.add(it.id);
    validateItem(it).forEach(e => issues.push(it.id + ' ' + e));
    Object.keys(CAPS).forEach(k => {
      if (typeof it[k] === 'string' && chars(it[k]) > CAPS[k]) issues.push(it.id + ' E_CAP ' + k);
    });
    (it.revisions || []).forEach(r => { if (chars(r.summary) > CAPS.summary) issues.push(it.id + ' E_CAP revision.summary'); });
  });
  try { verify(d); } catch (e) { issues.push(e.message); }
  const run = cmd => { try { return execSync(cmd, { cwd: REPO, encoding: 'utf8' }).trim(); } catch (e) { return ''; } };
  const main = run('git rev-parse --short main');
  if (d.facts && d.facts.branches && d.facts.branches.main && main && d.facts.branches.main !== main) {
    issues.push('E_STALE facts.main=' + d.facts.branches.main + ' 实际=' + main + ' → 跑 facts sync');
  }
  if (!issues.length) { console.log('doctor: 0 issues ✓'); return; }
  issues.forEach(x => console.log('  ' + x));
  console.log('doctor: ' + issues.length + ' issues');
  process.exitCode = 1;
};

CMD.repair = (d, a) => {
  if (!a.flags.accept) die('E_ACCEPT', 'repair 需要 --accept 明确接受当前内容');
  save(d, { noRender: true });
  console.log('repaired: hash 已重建');
};

// 后门：绕过所有上限，只做结构校验
CMD.export = (d, a) => {
  const out = path.resolve(a.flags.out || path.join(process.cwd(), 'board-export.json'));
  fs.writeFileSync(out, JSON.stringify(d, null, 2), 'utf8');
  console.log('exported → ' + out + '（随便改，改完 import 回来）');
};
CMD.import = (d, a) => {
  const src = a.flags.in;
  if (!src) die('E_USAGE', 'import --in <file>');
  const raw = JSON.parse(fs.readFileSync(path.resolve(src), 'utf8'));
  if (!Array.isArray(raw.items)) die('E_INVALID', '不是看板文件：缺 items');
  d.items = raw.items;
  if (raw.gates) d.gates = raw.gates;
  if (raw.facts) d.facts = raw.facts;
  const errs = [];
  d.items.forEach(it => { try { validateItem(it, new Set()) } catch (e) { errs.push(it.id + ' ' + e.message); } });
  if (errs.length) die('E_INVALID', errs.join('; '));
  save(d);
  console.log('imported ' + d.items.length + ' items（已重新计算 hash）');
};

CMD.doc = (d, a) => {
  if (a._[0] !== 'add') die('E_USAGE', 'doc add --title "..." --links <path[,path]>');
  const id = a.flags.id || nextId(d, 'doc');
  const links = String(a.flags.links || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!links.length) die('E_REQUIRED', '必须给 --links（只能在三区之内）');
  const checked = links.map(p => { const z = checkLink(p); return { path: path.resolve(p), zone: z.zone }; });
  const it = { id, kind: 'doc', title: cap('title', a.flags.title), current: cap('current', a.flags.current || ''), links: checked, revisions: [] };
  const errs = validateItem(it);
  if (errs.length) die('E_INVALID', errs.join('; '));
  d.items.push(it);
  save(d);
  console.log('doc added ' + id + '  ' + it.title);
};

// ---------- main ----------
function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const a = parseArgs(argv.slice(1));
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(['看板 CLI（唯一写入口）',
      '  show [--limit 8] [--no-mark]        当前状态（≤40 行）',
      '  log --commit <hash> --item <id> -m "..." [--current "..."]',
      '  item add --kind task --title "..." [--priority P0] [--acceptance "..."] [--status parked]',
      '  item state <id> <todo|doing|done|parked|已验|待验|未验>',
      '  item set <id> --current "..." [--why] [--evidence] [--links a,b]',
      '  item list [--kind task]',
      '  facts sync [--device]               从 git / index.html / build.gradle / adb 刷新状态',
      '  doc add --title "..." --links <path[,path]>',
      '  render                              重新生成 board.html',
      '  doctor                              体检（上限 / 链接 / 事实过期 / 完整性）',
      '  export --out f.json | import --in f.json    后门：手工编辑再灌回',
      '  repair --accept                     完整性校验失败后的手工确认'
    ].join('\n'));
    return;
  }
  const d = load();
  if (!['repair', 'import'].includes(cmd)) verify(d);
  if (!CMD[cmd]) die('E_USAGE', '未知命令：' + cmd + '（node board/cli.mjs help）');
  CMD[cmd](d, a);
}

try { main(); }
catch (e) {
  console.error((e.code || 'E_UNKNOWN') + '  ' + e.message);
  process.exit(1);
}
