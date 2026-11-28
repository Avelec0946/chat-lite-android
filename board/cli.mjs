#!/usr/bin/env node
// board/cli.mjs —— 看板唯一写入口（schema v2）
// 三条硬约束：只有一份真相（board.json）、只有一条写入口（本文件）、每个失败都能从 git 重算。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA, CAPS, STATUS, PRIORITY, REV_KIND, KINDS, ZONES,
  cap, glen, validateItem, zoneOf, checkPath, stableStringify
} from './lib/schema.mjs';
import { renderHtml } from './lib/render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DATA = path.join(HERE, 'data', 'board.json');
const STATE = path.join(HERE, '.state', 'last-read.json');
const OUT_HTML = process.env.BOARD_HTML ? path.resolve(process.env.BOARD_HTML) : path.join(ZONES.vault, 'chat-lite-看板.html');
const ALLOW_FOREIGN = process.env.BOARD_ALLOW_FOREIGN === '1';   // 只给副本/预览用
const LOCK = DATA + '.lock';

// 实例指纹：对"真实路径 + 小写"取哈希，避免 c:/C:、短名、尾部斜杠、批处理调用造成的假不一致
function normPath(p) {
  let s = p;
  try { s = fs.realpathSync.native(p); } catch (e) { s = path.resolve(p); }
  return String(s).replace(/^\\\\\?\\/, '').toLowerCase();
}
const INSTANCE = crypto.createHash('sha256').update(normPath(REPO) + '|' + normPath(DATA)).digest('hex').slice(0, 12);
const nowISO = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const short = c => String(c || '').slice(0, 8);
function die(code, msg, next) {
  const e = new Error(msg); e.code = code; e.next = next; throw e;
}
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// ---------- 锁：所有写操作串行化 ----------
// 三态：'alive' | 'dead' | 'unknown'。只有 dead 才允许清锁；unknown 一律当作活着（fail-closed）
function pidState(pid) {
  if (!pid) return 'unknown';
  try {
    const out = execFileSync('tasklist', ['/FI', 'PID eq ' + pid, '/NH'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return out.indexOf(String(pid)) >= 0 ? 'alive' : 'dead';
  } catch (e) { return 'unknown'; }
}
// 锁只认「进程还活着」：活着就等（不偷），死了才清。3 分钟还没拿到明确报错。
function withLock(fn) {
  const t0 = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(LOCK, 'wx');
      fs.writeSync(fd, String(process.pid) + ' ' + nowISO());
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let pid = 0;
      try { pid = parseInt(String(fs.readFileSync(LOCK, 'utf8')).split(/\s+/)[0], 10) || 0; } catch (e2) {}
      const stt = pidState(pid);
      if (stt === 'dead') {
        // 原子抢占：rename 成功者才负责删；rename 失败说明别人先动手，直接重试
        const grave = LOCK + '.stale.' + process.pid + '.' + Date.now();
        try { fs.renameSync(LOCK, grave); try { fs.unlinkSync(grave); } catch (e3) {} } catch (e4) {}
        continue;
      }
      if (stt === 'unknown' && !pid) {
        if (Date.now() - t0 > 5000) die('E_LOCK', '锁文件内容不可读（' + LOCK + '），且 5s 没等到它消失', '确认没有进程在写后手工删掉它');
      }
      if (Date.now() - t0 > 180000) die('E_LOCK', '看板正被进程 ' + pid + ' 写入，3 分钟没拿到锁：' + LOCK, '确认那笔写是否卡住；进程已死会自动清锁');
      sleepSync(80);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(LOCK); } catch (e) {} }
}

// ---------- 读 / 校验 / 写 ----------
function load() {
  if (!fs.existsSync(DATA)) die('E_NO_DATA', 'board.json 不存在：' + DATA);
  let d;
  try { d = JSON.parse(fs.readFileSync(DATA, 'utf8')); }
  catch (e) { die('E_CORRUPT', 'board.json 不是合法 JSON（' + e.message.slice(0, 80) + '）', '从 git 取回上一版：git -C ' + REPO + ' checkout -- board/data/board.json'); }
  if (d.schema !== SCHEMA) die('E_SCHEMA', '数据 schema=' + d.schema + '，程序要 ' + SCHEMA, 'node board/cli.mjs migrate');
  if (!ALLOW_FOREIGN && d.instance && d.instance !== INSTANCE) die('E_WRONG_INSTANCE', '这份 board.json 属于另一个实例（' + d.instance + ' ≠ ' + INSTANCE + '）', '每个仓库只能有自己的 board/data/board.json');
  return d;
}
function digest(d) {
  const c = JSON.parse(JSON.stringify(d));
  delete c.hash;
  return crypto.createHash('sha256').update(stableStringify(c)).digest('hex');
}
function verify(d) {
  if (!d.hash) die('E_TAMPERED', 'board.json 没有 hash 字段（被删过？）', 'node board/cli.mjs repair --accept');
  if (digest(d) !== d.hash) die('E_TAMPERED', '完整性校验失败：board.json 被绕过 CLI 改过', '核对后 node board/cli.mjs repair --accept');
}
function writeOnce(d) {
  // 拿不到锁也不能覆盖别人的写：CAS on version（基线来自 load）
  if (d.__baseVersion !== undefined) {
    let disk = null;
    try { disk = JSON.parse(fs.readFileSync(DATA, 'utf8')).version; } catch (e) {}
    if (disk !== null && disk !== d.__baseVersion) {
      die('E_CONFLICT', '数据在你读取之后被改过（基线 v' + d.__baseVersion + '，磁盘 v' + disk + '），本次写入已放弃', '重跑这条命令即可（不会重复写入）');
    }
    Object.defineProperty(d, '__baseVersion', { value: undefined, enumerable: false, configurable: true });
  }
  d.schema = SCHEMA;
  d.instance = INSTANCE;
  d.version = (Number(d.version) || 0) + 1;
  d.updatedAt = nowISO();
  d.hash = digest(d);
  const tmp = DATA + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, DATA);
}
function capRevisions(d, item) {
  if (!item || !Array.isArray(item.revisions) || item.revisions.length <= 200) return;
  const moved = item.revisions.splice(0, item.revisions.length - 200);
  d.history = d.history || [];
  moved.forEach(r => d.history.push({ id: item.id, rev: r }));
  if (d.history.length > 5000) {
    const drop = d.history.length - 5000;
    d.history.splice(0, drop);
    d.historyDropped = (Number(d.historyDropped) || 0) + drop;
  }
}
function ancestorSet() {
  const out = git(['rev-list', 'HEAD']);
  if (!out) return null;
  return new Set(out.split(/\s+/).filter(Boolean));
}
// 数据里允许短 hash（迁移与手写常见），集合里是 40 位：短的就按前缀匹配
function ancHas(set, c) {
  if (!set || !c) return false;
  const s = String(c).toLowerCase();
  if (set.has(s)) return true;
  if (s.length >= 40) return false;
  for (const h of set) if (h.startsWith(s)) return true;
  return false;
}
function audit(d, action, detail) {
  d.audit = d.audit || [];
  d.audit.push({ at: nowISO(), action, detail: cap('detail', detail) });
  if (d.audit.length > 500) d.audit.splice(0, d.audit.length - 500);
}
function render(d, opts) {
  if (fs.existsSync(OUT_HTML)) {
    let prev = '';
    try { prev = fs.readFileSync(OUT_HTML, 'utf8'); } catch (e) {}
    const m = prev.match(/data-board-instance="([^"]*)"/);
    if (!ALLOW_FOREIGN && m && m[1] && m[1] !== INSTANCE && !(opts && opts.force)) {
      die('E_HTML_FOREIGN', '书架上那份 board.html 属于另一个实例（' + m[1] + '），拒绝覆盖', '确认要接管就加 --force；正常只应由本仓库的 render 写它');
    }
  }
  fs.mkdirSync(path.dirname(OUT_HTML), { recursive: true });
  fs.writeFileSync(OUT_HTML, renderHtml(d, { generatedAt: nowISO(), hash: d.hash || '', instance: INSTANCE }), 'utf8');
  return OUT_HTML;
}

// 所有写操作的唯一通道：加锁 → 读 → 校验 → 执行 → 必须留痕 → 版本+1 → 原子写 → 锁释放
function mutate(action, fn) {
  return withLock(() => {
    const d = load();
    verify(d);
    Object.defineProperty(d, '__baseVersion', { value: d.version, enumerable: false, configurable: true });
    let traced = 0;
    const trace = (item, o) => {
      if (!item) die('E_INTERNAL', 'trace 需要条目');
      item.revisions = item.revisions || [];
      item.revisions.push({ at: nowISO(), kind: o.kind, summary: cap('summary', o.summary), commit: o.commit || '', by: o.by || 'agent' });
      capRevisions(d, item);
      traced++;
    };
    const auditBefore = (d.audit || []).length;
    const out = fn(d, trace);
    const auditAfter = (d.audit || []).length;
    if (!traced && auditAfter === auditBefore) die('E_NO_TRACE', '这次写没有留下任何变更记录（拒绝静默写入）');
    writeOnce(d);
    try { render(d); }
    catch (e) {
      console.error('E_RENDER  数据已写入（v' + d.version + '），但 chat-lite-看板.html 没刷新：' + e.message);
      console.error('           不要重跑这次命令（会重复写入）；修好渲染路径后单独跑 render 即可。');
      process.exitCode = 3;
    }
    return out === undefined ? d : out;
  });
}

// ---------- git（不过 shell） ----------
function git(args) {
  try { return execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim(); }
  catch (e) { return null; }
}
function gitMust(args) {
  const r = git(args);
  if (r === null) die('E_NO_GIT', 'git 命令失败：git ' + args.join(' ') + '（不在仓库里？）');
  return r;
}
function resolveCommit(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) die('E_COMMIT_REQUIRED', '必须给 --commit <hash>', '例如：--commit ' + short(git(['rev-parse', 'HEAD']) || 'HEAD'));
  if (!/^[A-Za-z0-9._\/~^-]{1,60}$/.test(s)) die('E_BAD_COMMIT', 'commit 只接受 ref 名或十六进制：' + s);
  let full;
  try { full = execFileSync('git', ['rev-parse', '--verify', s + '^{commit}'], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch (e) { die('E_BAD_COMMIT', '不是仓库里的 commit：' + s); }
  if (!/^[0-9a-f]{40}$/.test(full)) die('E_BAD_COMMIT', '不是 commit 对象：' + s);
  proveCommit(full);
  return full;
}
// 证据要"真的存在、真的在当前历史里、真的改过东西"
const COMMIT_CACHE = new Map();
function proveCommit(full) {
  const key = String(full);
  if (COMMIT_CACHE.has(key)) return COMMIT_CACHE.get(key);
  try { execFileSync('git', ['cat-file', '-e', full + '^{commit}'], { cwd: REPO, stdio: 'ignore' }); }
  catch (e) { die('E_BAD_COMMIT', 'commit 不存在：' + short(full)); }
  const head = gitMust(['rev-parse', 'HEAD']);
  try { execFileSync('git', ['merge-base', '--is-ancestor', full, head], { cwd: REPO, stdio: 'ignore' }); }
  catch (e) { die('E_NOT_ANCESTOR', 'commit 不是当前分支的祖先：' + short(full) + '（记录只认已合入的历史）', '换个已合入的 commit，或先合并'); }
  let stat = '';
  try { stat = execFileSync('git', ['show', '--stat', '--format=', full], { cwd: REPO, encoding: 'utf8' }).trim(); }
  catch (e) { stat = ''; }
  if (!stat) die('E_EMPTY_COMMIT', 'commit 没有改动任何文件（空提交不能当证据）：' + short(full), '换一个真正改了代码的 commit');
  COMMIT_CACHE.set(key, full);
  return full;
}

// ---------- 条目工具 ----------
function itemOf(d, id) {
  const it = d.items.find(x => x.id === id);
  if (!it) die('E_NO_ITEM', '条目不存在：' + id, 'node board/cli.mjs item list');
  return it;
}
function idsOf(d) { return new Set(d.items.map(i => i.id)); }
function nextId(d, kind) {
  let n = 1;
  while (d.items.some(i => i.id === kind + '-' + String(n).padStart(3, '0'))) n++;
  return kind + '-' + String(n).padStart(3, '0');
}
function nextTaskId(d) {
  let n = 1;
  while (d.items.some(i => i.id === 'todo-' + String(n).padStart(3, '0'))) n++;
  return 'todo-' + String(n).padStart(3, '0');
}
function applyFlags(it, a, fields) {
  fields.forEach(f => { if (a.flags[f] !== undefined) it[f] = cap(f, a.flags[f]); });
}
function checkFlags(a, allowed, cmdName) {
  const bad = Object.keys(a.flags).filter(k => !allowed.includes(k));
  if (bad.length) die('E_USAGE', cmdName + ' 不认识的参数：--' + bad.join(' --'), '看 node board/cli.mjs help');
}

// ---------- 参数 ----------
function parseArgs(argv, aliases) {
  const out = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-m') { out.flags.m = argv[++i]; continue; }
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) ? argv[++i] : true;
      out.flags[k] = v;
    } else out._.push(a);
  }
  return out;
}

// ---------- 命令 ----------
const CMD = {};

CMD.show = (d, a) => {
  checkFlags(a, ['limit', 'no-mark'], 'show');
  const f = d.facts || {}, br = f.branches || {};
  const st = readState();
  const since = st.lastRead || 0;
  const items = d.items || [];
  const tasks = items.filter(i => i.kind === 'task');
  const active = tasks.filter(t => t.status === 'doing' || t.status === 'todo');

  const L = [];
  const stale = factsStale(d);
  L.push('chat-lite board v' + d.version + ' · ' + nowISO().replace('T', ' ').replace('Z', '') + (stale.length ? '   [STALE: ' + stale.slice(0, 3).join(',') + ']' : ''));
  L.push('FACTS   product ' + ((f.product && f.product.name) || '?') +
    ' | main ' + (br.main || '?') + ' | maint ' + (br.maintenance || '?') +
    ' | even ' + (br.even === true ? 'yes' : br.even === false ? 'NO' : '?') +
    ' | installed ' + ((f.installed && f.installed.summary) || '—') +
    ' | device ' + (f.device || 'none'));
  L.push('GATE    ' + (d.gates || []).map((x, i) => (i + 1) + '.' + x.short).join('  '));

  const revs = [];
  items.forEach(it => (it.revisions || []).forEach(r => revs.push({ it, r })));
  revs.sort((x, y) => String(x.r.at).localeCompare(String(y.r.at)));
  const changed = revs.filter(x => Date.parse(x.r.at) >= since);
  if (!st.lastRead) L.push('CHANGED （首次读取，基线已建立；之后只显示增量）');
  else if (changed.length) {
    L.push('CHANGED since ' + new Date(since).toISOString().slice(0, 16).replace('T', ' ') + '  (' + changed.length + ')');
    changed.slice(-6).forEach(x => L.push('  + ' + (x.r.commit ? short(x.r.commit) : '(migrated)') + '  ' + x.r.summary + '   [' + x.it.id + ']'));
    if (changed.length > 6) L.push('  … 另有 ' + (changed.length - 6) + ' 条，见 board.html');
  } else L.push('CHANGED （上次读之后没有变化）');

  const pri = { P0: 0, P1: 1, P2: 2, P3: 3 };
  active.sort((x, y) => (pri[x.priority] ?? 9) - (pri[y.priority] ?? 9));
  const byPri = {};
  active.forEach(t => { byPri[t.priority || '-'] = (byPri[t.priority || '-'] || 0) + 1; });
  L.push('TODO    ' + active.length + ' active / ' + tasks.length + ' total   ' + Object.keys(byPri).sort().map(k => k + ' ' + byPri[k]).join(' · '));
  const lim = Math.max(1, Math.min(parseInt(a.flags.limit || '8', 10) || 8, 20));
  active.slice(0, lim).forEach(t => {
    L.push('  ' + String(t.priority || '--').padEnd(3) + ' ' + String(t.status).padEnd(6) + ' ' + t.id.padEnd(12) + ' ' + t.title + (t.acceptance ? '   → ' + t.acceptance : ''));
  });
  if (active.length > lim) L.push('  … 另有 ' + (active.length - lim) + ' 项');
  L.push('LIB     ' + ['rule', 'lesson', 'release', 'doc'].map(k => k + ' ' + items.filter(i => i.kind === k).length).join(' | '));
  console.log(L.join('\n'));
  if (!a.flags['no-mark']) writeState({ lastRead: Date.now(), version: d.version });
};

CMD.log = (d, a, trace) => {
  checkFlags(a, ['commit', 'item', 'm', 'current', 'by'], 'log');
  const full = resolveCommit(a.flags.commit);
  const ids = String(a.flags.item || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!ids.length) die('E_ITEM_REQUIRED', '必须指定 --item <id>[,id2]', 'node board/cli.mjs item list');
  const summary = cap('summary', a.flags.m || '');
  if (!summary) die('E_SUMMARY_REQUIRED', '必须给一句 -m "≤80 字"', '例：log --commit ' + short(full) + ' --item todo-001 -m "修了 X"');
  const out = mutate('log', (dd, tr) => {
    ids.forEach(id => {
      const it = itemOf(dd, id);
      if (a.flags.current !== undefined) it.current = cap('current', a.flags.current);
      tr(it, { kind: 'log', summary, commit: full, by: a.flags.by });
    });
    return ids;
  });
  console.log('logged ' + out.join(',') + ' ← ' + short(full) + '  ' + summary + '   (v' + load().version + ')');
};

CMD.item = (d, a) => {
  const sub = a._[0];
  if (sub === 'add') {
    checkFlags(a, ['kind', 'title', 'current', 'acceptance', 'priority', 'status', 'source', 'id', 'links', 'allow-missing', 'commit', 'verified', 'installedAt', 'evidence', 'why'], 'item add');
    const kind = String(a.flags.kind || 'task');
    if (!KINDS[kind]) die('E_KIND', '未知 kind：' + kind + '（task/rule/lesson/release/doc）');
    const wanted = a.flags.id ? cap('id', a.flags.id) : '';
    const it = { id: wanted || '__pending__', kind, revisions: [] };
    applyFlags(it, a, ['title', 'current', 'why', 'acceptance', 'evidence', 'source']);
    if (a.flags.priority) it.priority = String(a.flags.priority);
    if (kind === 'task') { it.status = a.flags.status ? String(a.flags.status) : 'todo'; it.priority = it.priority || 'P2'; }
    else if (kind !== 'release') it.status = a.flags.status ? String(a.flags.status) : 'active';
    else it.verified = a.flags.status ? String(a.flags.status) : '待验';
    if (kind === 'release') it.commit = a.flags.commit;
    if (a.flags.links) {
      const arr = String(a.flags.links).split(',').map(s => s.trim()).filter(Boolean);
      it.links = arr.map(p => { const c = checkPath(p, { base: REPO, allowMissing: !!a.flags['allow-missing'] }); return { path: c.path, zone: c.zone }; });
    }
    const saved = mutate('add', (dd, tr) => {
      const id = wanted || (kind === 'task' ? nextTaskId(dd) : nextId(dd, kind));   // id 必须在锁内定
      if (dd.items.some(x => x.id === id)) die('E_DUP', 'id 已存在：' + id, 'node board/cli.mjs item list --kind ' + kind);
      it.id = id;
      if (kind === 'release' && it.commit) { try { proveCommit(String(it.commit)); } catch (e) { die(e.code || 'E_BAD_COMMIT', e.message); } }
      const errs = validateItem(it, new Set(dd.items.map(x => x.id)), { allowMissingLinks: !!a.flags['allow-missing'] });
      if (errs.length) die('E_INVALID', errs.join('; '), kind === 'task' && !it.acceptance ? '补验收：item add --acceptance "怎么算做完"，或加 --status parked 先搁置' : undefined);
      dd.items.push(it);
      tr(it, { kind: 'add', summary: '创建：' + cap('title', it.title) });
      return it;
    });
    console.log('added ' + saved.id + '  ' + (saved.status || saved.verified || '') + '  ' + saved.title);
    return;
  }
  if (sub === 'state') {
    checkFlags(a, ['commit', 'reason'], 'item state');
    const it = itemOf(d, a._[1]);
    const st = String(a._[2] || '');
    const allowed = STATUS[it.kind] || [];
    if (!allowed.includes(st)) die('E_STATUS', it.kind + ' 的状态只能是 ' + allowed.join(' / ') + '，收到 ' + JSON.stringify(st));
    if (it.kind === 'task' && st === 'done' && !(it.evidence || (it.revisions || []).some(r => r.commit))) {
      die('E_EVIDENCE', '标记 done 需要证据或 commit（否则就是自己给自己发奖状）', 'item set ' + it.id + ' --evidence "验证方式/结果"，或先 log 一条带 --commit 的记录');
    }
    const commit = a.flags.commit ? resolveCommit(a.flags.commit) : '';
    mutate('state', (dd, tr) => {
      const x = itemOf(dd, it.id);
      const from = x.status || x.verified || '';
      x.status = st; if (x.kind === 'release') x.verified = st;
      if (st !== 'dropped') { delete x.droppedReason; delete x.mergedInto; }
      tr(x, { kind: 'state', summary: from + ' → ' + st + (a.flags.reason ? '：' + cap('current', a.flags.reason) : ''), commit });
      return x;
    });
    console.log('state ' + it.id + ' → ' + st);
    return;
  }
  if (sub === 'set') {
    checkFlags(a, ['current', 'why', 'acceptance', 'evidence', 'title', 'priority', 'source', 'verified', 'commit', 'links', 'allow-missing'], 'item set');
    const it = itemOf(d, a._[1]);
    const setCommit = a.flags.commit ? resolveCommit(a.flags.commit) : '';
    const fields = ['current', 'why', 'acceptance', 'evidence', 'title', 'source'].filter(f => a.flags[f] !== undefined);
    const changed = fields.length || a.flags.links !== undefined || a.flags.priority !== undefined || a.flags.verified !== undefined;
    if (!changed) die('E_USAGE', 'item set 没给任何要改的字段', '例：item set ' + it.id + ' --current "现在的状态"');
    mutate('set', (dd, tr) => {
      const x = itemOf(dd, it.id);
      const diffs = [];
      fields.forEach(f => { const v = cap(f, a.flags[f]); if (x[f] !== v) { diffs.push(f); x[f] = v; } });
      if (a.flags.priority !== undefined) { x.priority = String(a.flags.priority); diffs.push('priority'); }
      if (a.flags.verified !== undefined) { x.verified = String(a.flags.verified); diffs.push('verified'); }
      if (a.flags.links !== undefined) {
        x.links = String(a.flags.links).split(',').map(s => s.trim()).filter(Boolean).map(p => { const c = checkPath(p, { base: REPO, allowMissing: !!a.flags['allow-missing'] }); return { path: c.path, zone: c.zone }; });
        diffs.push('links');
      }
      const errs = validateItem(x, new Set(dd.items.filter(y => y !== x).map(y => y.id)));
      if (errs.length) die('E_INVALID', errs.join('; '));
      tr(x, { kind: 'set', summary: '改：' + (diffs.join('+') || '无变化'), commit: setCommit });
      return diffs;
    });
    console.log('updated ' + it.id);
    return;
  }
  if (sub === 'drop') {
    checkFlags(a, ['reason', 'commit'], 'item drop');
    const it = itemOf(d, a._[1]);
    const reason = cap('current', a.flags.reason || '');
    if (!reason) die('E_USAGE', 'drop 要给 --reason（为什么不要了）');
    const commit = a.flags.commit ? resolveCommit(a.flags.commit) : '';
    mutate('drop', (dd, tr) => {
      const x = itemOf(dd, it.id);
      x.status = 'dropped'; x.droppedReason = reason;
      tr(x, { kind: 'drop', summary: '作废：' + reason, commit });
    });
    console.log('dropped ' + it.id + '  ' + reason);
    return;
  }
  if (sub === 'merge') {
    checkFlags(a, [], 'item merge');
    const from = itemOf(d, a._[1]), into = itemOf(d, a._[2]);
    mutate('merge', (dd, tr) => {
      const f = itemOf(dd, from.id), t = itemOf(dd, into.id);
      f.status = 'dropped'; f.mergedInto = t.id;
      tr(f, { kind: 'merge', summary: '并入 ' + t.id });
      tr(t, { kind: 'merge', summary: '吸收 ' + f.id + '：' + cap('title', f.title) });
    });
    console.log('merged ' + from.id + ' → ' + into.id);
    return;
  }
  if (sub === 'list') {
    checkFlags(a, ['kind', 'status'], 'item list');
    const kind = a.flags.kind, st = a.flags.status;
    d.items.filter(i => (!kind || i.kind === kind) && (!st || (i.status || i.verified) === st))
      .forEach(i => console.log(i.id.padEnd(14) + ' ' + String(i.status || i.verified || '').padEnd(8) + ' ' + i.title));
    return;
  }
  die('E_USAGE', 'item 子命令：add | state | set | drop | merge | list');
};

CMD.facts = (d, a) => {
  checkFlags(a, ['device', 'allow-missing-device'], 'facts sync');
  if (a._[0] !== 'sync') die('E_USAGE', 'facts sync [--device]');
  const out = mutate('facts', (dd) => {
    dd.facts = collectFacts(dd, a);
    audit(dd, 'facts', 'sync' + (a.flags.device ? ' (device)' : ''));
    return dd.facts;
  });
  console.log('facts synced: main=' + out.branches.main + ' maint=' + out.branches.maintenance + ' even=' + out.branches.even + ' modules=' + (out.modules || []).length);
};

function collectFacts(d, a) {
  if (git(['rev-parse', '--is-inside-work-tree']) !== 'true') die('E_NO_GIT', 'facts sync 必须在 git 仓库里跑（' + REPO + '）');
  const main = gitMust(['rev-parse', '--short', 'main']);
  const maint = gitMust(['rev-parse', '--short', 'maintenance']);
  const ahead = gitMust(['rev-list', '--count', 'main..maintenance']);
  const behind = gitMust(['rev-list', '--count', 'maintenance..main']);
  const branch = gitMust(['rev-parse', '--abbrev-ref', 'HEAD']);
  const gradlePath = path.join(REPO, 'android', 'app', 'build.gradle');
  if (!fs.existsSync(gradlePath)) die('E_NO_FILE', '找不到 ' + gradlePath);
  const gradle = fs.readFileSync(gradlePath, 'utf8');
  const pc = gradle.match(/versionCode\s+(\d+)/);
  const base = (gradle.match(/versionNameFull\s*=\s*isMain\s*\?\s*"([^"]+)"/) || [])[1] || '?';
  const product = branch === 'main' ? base : base + '-' + branch.replace(/[^a-z0-9]+/gi, '_');
  const htmlPath = path.join(REPO, 'www', 'index.html');
  if (!fs.existsSync(htmlPath)) die('E_NO_FILE', '找不到 ' + htmlPath);
  const html = fs.readFileSync(htmlPath, 'utf8');
  const mods = [];
  const re = /<(?:script src|link rel="stylesheet" href)="([^"?]+)\?v=(\d+)"/g;
  let m;
  while ((m = re.exec(html))) {
    let lines = null;
    try { lines = fs.readFileSync(path.join(REPO, 'www', m[1]), 'utf8').split('\n').length; } catch (e) {}
    mods.push({ file: m[1].split('/').pop(), ver: Number(m[2]), lines });
  }
  const facts = {
    product: { name: product, versionCode: pc ? Number(pc[1]) : 0, branch },
    branches: { main, maintenance: maint, even: (ahead === '0' && behind === '0'), aheadBehind: ahead + '/' + behind },
    modules: mods,
    syncedAt: nowISO()
  };
  const prevInstalled = (d.facts && d.facts.installed) || null;
  if (a.flags.device) {
    let devices;
    try { devices = execFileSync('adb', ['devices'], { encoding: 'utf8' }); }
    catch (e) { devices = null; }
    const line = devices ? devices.split('\n').slice(1).map(x => x.trim()).filter(Boolean)[0] : null;
    if (!line) {
      if (a.flags['allow-missing-device']) { facts.device = null; facts.installed = prevInstalled; facts.installedStale = true; }
      else die('E_NO_DEVICE', 'adb 没看到设备', '接上手机，或加 --allow-missing-device 保留上次的装机事实');
    } else {
      const serial = line.split(/\s+/)[0];
      const installed = {};
      [['main', 'com.avelec.chatlite'], ['maintenance', 'com.avelec.chatlite.maintenance']].forEach(pair => {
        try {
          const dump = execFileSync('adb', ['-s', serial, 'shell', 'dumpsys package ' + pair[1]], { encoding: 'utf8' });
          const at = (dump.match(/lastUpdateTime=([0-9-]+ [0-9:]+)/) || [])[1];
          const vn = (dump.match(/versionName=([^\s]+)/) || [])[1];
          const vc = (dump.match(/versionCode=(\d+)/) || [])[1];
          if (at) installed[pair[0]] = { pkg: pair[1], at, versionName: vn, versionCode: vc };
        } catch (e) {}
      });
      facts.device = serial;
      facts.installed = { summary: Object.keys(installed).map(k => k + ' ' + installed[k].versionName + ' @' + installed[k].at.slice(5, 16)).join(' · '), detail: installed };
    }
  } else {
    facts.device = prevInstalled ? (d.facts.device || null) : null;
    facts.installed = prevInstalled;
    if (prevInstalled) facts.installedStale = true;
  }
  return facts;
}

let FACTS_CACHE = null;
function realFacts() {
  if (!FACTS_CACHE) { try { FACTS_CACHE = collectFacts({ facts: {} }, { flags: {} }); } catch (e) { FACTS_CACHE = null; } }
  return FACTS_CACHE;
}
function factsStale(d) {
  const f = d.facts || {};
  const r = realFacts();
  if (!r) return ['unverified'];
  const out = [];
  const br = f.branches || {};
  // 只有"看板自己之外"的代码变了才算过期：否则每次写档都会把 facts 变成假的过期
  const codeMoved = (from, to) => {
    if (!from || !to || from === to) return false;
    if (git(['cat-file', '-e', from + '^{commit}']) === null) return true;   // cat-file -e 成功时没有输出
    const n = git(['rev-list', '--count', from + '..' + to, '--', '.', ':(exclude)board']);
    return n === null ? true : Number(n) > 0;
  };
  if (codeMoved(br.main, r.branches.main)) out.push('main');
  if (codeMoved(br.maintenance, r.branches.maintenance)) out.push('maintenance');
  if (!!r.branches.even !== !!br.even) out.push('even');
  if ((f.product && f.product.name) !== r.product.name) out.push('product');
  const a = (f.modules || []).map(m => m.file + '@' + m.ver).join(',');
  const b = (r.modules || []).map(m => m.file + '@' + m.ver).join(',');
  if (a !== b) out.push('modules');
  return out;
}

CMD.render = (d, a) => { console.log('wrote ' + render(load(), { force: !!a.flags.force })); };

CMD.doctor = (d) => {
  const issues = [];
  const ids = new Set();
  d.items.forEach(it => {
    if (ids.has(it.id)) issues.push('E_DUP ' + it.id);
    ids.add(it.id);
    validateItem(it, new Set([...ids].filter(x => x !== it.id))).forEach(e => issues.push(it.id + ' ' + e));
  });
  try { verify(d); } catch (e) { issues.push(e.message); }
  if (!git(['rev-parse', '--is-inside-work-tree'])) {
    issues.push('E_STALE_UNVERIFIED 不在 git 仓库里，facts 无法核验（不许假装是最新的）');
  } else {
    factsStale(d).forEach(k => issues.push('E_STALE facts.' + k + ' 与 git 不一致 → facts sync'));
    // 所有 commit 都验（一次 rev-list 建祖先集合，避免上千次 spawn）
    const anc = ancestorSet();
    const bad = new Set();
    const check = (c, where) => {
      if (!c || bad.has(c)) return;
      if (!ancHas(anc, c)) { bad.add(c); issues.push('E_REV ' + where + ' 的 commit 不在当前历史里：' + String(c).slice(0, 8)); }
    };
    d.items.forEach(it => {
      if (it.kind === 'release') check(it.commit, it.id + '.commit');
      (it.revisions || []).forEach((r, i) => check(r.commit, it.id + '.rev[' + i + ']'));
    });
    (d.history || []).forEach((h, i) => check(h.rev && h.rev.commit, 'history[' + i + ']'));
    if ((d.history || []).length > 5000) issues.push('E_HISTORY 超过 5000 条（应已滚动）');
    if (Number(d.historyDropped) > 0) issues.push('E_HISTORY_DROPPED 因上限丢弃了 ' + d.historyDropped + ' 条历史');
    if (fs.existsSync(LOCK)) issues.push('E_LOCK_HELD 有进程正持锁（写入会被挡），doctor 的"绿"不代表能写');
  }
  const f = d.facts || {};
  if (!f.syncedAt) issues.push('E_STALE 从未 sync 过 facts');
  if (!d.gates || !d.gates.length) issues.push('E_GATES 没有执行规则');
  // HTML 是否与数据同源
  try {
    const h = fs.readFileSync(OUT_HTML, 'utf8');
    const m = h.match(/data-board-hash="([0-9a-f]{64})"/);
    if (!m) issues.push('E_HTML board.html 没有数据指纹（重新 render）');
    else if (d.hash && m[1] !== d.hash) issues.push('E_HTML board.html 与 board.json 不同源 → render');
  } catch (e) { issues.push('E_HTML 找不到 board.html'); }
  if (!issues.length) { console.log('doctor: 0 issues ✓  (v' + d.version + ')'); return; }
  issues.forEach(x => console.log('  ' + x));
  console.log('doctor: ' + issues.length + ' issues');
  process.exitCode = 1;
};

CMD.repair = (d, a) => {
  checkFlags(a, ['accept'], 'repair');
  if (!a.flags.accept) die('E_ACCEPT', 'repair 需要 --accept 明确接受当前内容');
  withLock(() => {
    const raw = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const ALLOWED = ['schema', 'version', 'updatedAt', 'hash', 'instance', 'facts', 'gates', 'items', 'audit', 'history'];
    const dd = {};
    ALLOWED.forEach(k => { if (raw[k] !== undefined) dd[k] = raw[k]; });
    const dropped = Object.keys(raw).filter(k => !ALLOWED.includes(k));
    dd.instance = INSTANCE;
    dd.audit = dd.audit || [];
    const oldHash = raw.hash || '';
    dd.audit.push({ at: nowISO(), action: 'repair', detail: '接受手工改动（hash ' + short(oldHash) + ' → 重建；facts 重新派生' + (dropped.length ? '；丢弃陌生键 ' + dropped.join(',') : '') + '）' });
    if (dropped.length) console.error('WARN repair 丢弃了陌生顶层键：' + dropped.join(', '));
    dd.facts = collectFacts(dd, { flags: {} });     // facts 是派生事实，不接受手写
    writeOnce(dd);
    console.log('repaired: hash 重建，facts 已按 git 重新派生（v' + dd.version + '）');
  });
};

CMD.export = (d, a) => {
  checkFlags(a, ['out'], 'export');
  const out = a.flags.out ? checkPath(a.flags.out, { base: REPO, allowMissing: true }).path : path.join(HERE, 'data', 'export.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ meta: { version: d.version, hash: d.hash, at: nowISO() }, board: d }, null, 2), 'utf8');
  console.log('exported v' + d.version + ' → ' + out + '（改完 import 回来；版本变了会被拒）');
};

CMD.import = (d, a) => {
  checkFlags(a, ['in', 'force', 'replace'], 'import');
  if (a.flags.replace !== undefined) die('E_USAGE', '--replace 已移除：import 不删条目（删条目请用 item drop，会留 tombstones）', '要清掉某项：node board/cli.mjs item drop <id> --reason "…"');
  if (!a.flags.in) die('E_USAGE', 'import --in <file>');
  const src = checkPath(a.flags.in, { base: REPO }).path;
  const raw = JSON.parse(fs.readFileSync(src, 'utf8'));
  const payload = raw.board || raw;
  const metaVersion = raw.meta && raw.meta.version;
  if (!Array.isArray(payload.items)) die('E_INVALID', '不是看板文件：缺 items');
  if (!a.flags.force && metaVersion !== undefined && metaVersion !== d.version) {
    die('E_STALE_SNAPSHOT', '快照基于 v' + metaVersion + '，当前 v' + d.version + '（期间有别人写过）', '先 export 取新基线，或加 --force 明确覆盖');
  }
  const errs = [];
  const seen = new Set();
  const seenSig = new Set();
  const badGates = payload.gates === undefined ? ''
    : !Array.isArray(payload.gates) ? 'gates 必须是数组'
    : !payload.gates.length ? 'gates 不能为空（执行规则不能靠 import 清掉）'
    : payload.gates.filter(g => !g || typeof g.short !== 'string' || !g.short.trim() || typeof g.text !== 'string' || !g.text.trim()).length ? 'gates 每项必须有非空 short 与 text' : '';
  if (badGates) die('E_GATES', 'import 的 gates 不合法：' + badGates);
  payload.items.forEach(it => {
    if (seen.has(it.id)) errs.push('E_DUP ' + it.id);
    seen.add(it.id);
    const e = validateItem(it, new Set());
    if (e.length) errs.push(it.id + ' ' + e.join('; '));
    let prevAt = '';
    (it.revisions || []).forEach(r => {
      const sig = stableStringify(r);
      if (seenSig.has(it.id + '|' + sig)) errs.push('E_DUP ' + it.id + ' revision 重复');
      seenSig.add(it.id + '|' + sig);
      if (r.commit) { try { proveCommit(String(r.commit)); } catch (x) { errs.push(it.id + ' ' + (x.code || 'E_BAD_COMMIT') + ' revision.commit ' + String(r.commit).slice(0, 8)); } }
      if (r.kind === 'log' && !r.commit) errs.push(it.id + ' E_REV log 类 revision 必须有 commit');
      const t = Date.parse(r.at || '');
      if (!t) errs.push(it.id + ' E_REV at 不是合法时间：' + String(r.at).slice(0, 20));
      else if (t > Date.now() + 60000) errs.push(it.id + ' E_REV at 在未来：' + r.at);
      else if (prevAt && t < Date.parse(prevAt)) errs.push(it.id + ' E_REV at 倒序（历史只能往前）：' + r.at);
      if (t) prevAt = r.at;
    });
  });
  if (errs.length) die('E_INVALID', 'import 校验失败（' + errs.length + ' 条）：\n  ' + errs.slice(0, 12).join('\n  '), '修好再导入；import 不接受 facts、也不会删条目');
  mutate('import', (dd, tr) => {
    const before = new Map(dd.items.map(i => [i.id, i]));
    let added = 0, changed = 0;
    payload.items.forEach(it => {
      const old = before.get(it.id);
      if (!old) { dd.items.push(it); added++; tr(it, { kind: 'import', summary: '导入新增：' + cap('title', it.title) }); return; }
      const strip = x => { const c = Object.assign({}, x); delete c.revisions; return stableStringify(c); };
      if (strip(old) === strip(it)) return;
      const kept = old.revisions || [];
      const keptSig = new Set(kept.map(k => stableStringify(k)));
      const extra = (it.revisions || []).filter(r => !keptSig.has(stableStringify(r)))
        .map(r => Object.assign({}, r, { kind: 'import' }));
      const merged = Object.assign({}, it, { revisions: kept.concat(extra) });
      capRevisions(dd, merged);
      dd.items[dd.items.indexOf(old)] = merged;
      changed++;
      tr(it, { kind: 'import', summary: '导入覆盖：' + cap('title', it.title) });
    });
    if (payload.gates) dd.gates = payload.gates;
    audit(dd, 'import', path.basename(src) + '：+' + added + ' ~' + changed + '（import 不删条目）');
  });
  console.log('imported ' + payload.items.length + ' items（已校验、已记 audit；facts 未被修改）');
};

CMD.migrate = () => {
  withLock(() => {
    const raw = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    if (raw.schema === SCHEMA) { console.log('已是 schema ' + SCHEMA + '，无需迁移'); return; }
    raw.schema = SCHEMA;
    raw.version = Number(raw.version) || 1;
    raw.facts = collectFacts(raw, { flags: {} });
    raw.audit = raw.audit || [];
    raw.audit.push({ at: nowISO(), action: 'migrate', detail: 'schema 1 → 2：加 version/audit、revision.kind、grapheme 上限' });
    (raw.items || []).forEach(it => {
      (it.revisions || []).forEach(r => { if (!r.kind) r.kind = r.commit ? 'log' : 'import'; });
      if (it.kind === 'task' && it.status === 'parked' && it.droppedReason) it.status = 'dropped';
    });
    writeOnce(raw);
    console.log('migrated → schema ' + SCHEMA + ', v' + raw.version + ', items=' + (raw.items || []).length);
  });
};

CMD.help = () => {
  console.log([
    '看板 CLI v2（唯一写入口）',
    '  show [--limit 8] [--no-mark]',
    '  log --commit <hash> --item <id[,id]> -m "一句话 ≤80" [--current "..."]',
    '  item add --kind task|rule|lesson|release|doc --title "..." [--acceptance "..."] [--status todo|parked] [--priority P0..P3]',
    '  item state <id> <todo|doing|done|parked|dropped|已验|待验|未验|active|archived> [--commit] [--reason]',
    '  item set <id> --current "..." [--evidence] [--acceptance] [--why] [--title] [--links a,b]',
    '  item drop <id> --reason "..." [--commit]',
    '  item merge <dupId> <targetId>',
    '  item list [--kind] [--status]',
    '  facts sync [--device] [--allow-missing-device]',
    '  doc add --title "..." --links <path[,path]> [--allow-missing]',
    '  render | doctor | migrate',
    '  export --out f.json | import --in f.json [--force] | repair --accept',
  ].join('\n'));
};

function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return { lastRead: 0 }; } }
function writeState(s) { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 2), 'utf8'); }

// ---------- main ----------
function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const a = parseArgs(argv.slice(1));
  if (!cmd || cmd === 'help') { CMD.help(); return; }
  if (cmd === 'migrate') { CMD.migrate(); return; }
  if (cmd === 'repair') { CMD.repair(null, a); return; }
  const d = load();
  if (cmd !== 'import') verify(d);
  if (cmd === 'show') return CMD.show(d, a);
  if (cmd === 'render') { checkFlags(a, ['force'], 'render'); return CMD.render(d, a); }
  if (cmd === 'doctor') return CMD.doctor(d, a);
  if (cmd === 'export') return CMD.export(d, a);
  if (cmd === 'import') return CMD.import(d, a);
  if (cmd === 'facts') return CMD.facts(d, a);
  if (cmd === 'doc') { a.flags.kind = 'doc'; return CMD.item(d, a, null); }
  if (cmd === 'item') return CMD.item(d, a, null);
  if (cmd === 'log') return CMD.log(d, a, null);
  die('E_USAGE', '未知命令：' + cmd, 'node board/cli.mjs help');
}

try { main(); }
catch (e) {
  console.error((e.code || 'E_UNKNOWN') + '  ' + e.message);
  if (e.next) console.error('下一步: ' + e.next);
  process.exit(1);
}
