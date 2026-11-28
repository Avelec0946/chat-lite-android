// board/lib/schema.mjs —— 数据契约（schema v2）
// 原则：只有一处真相、只有一条写入口、每个失败都能从 git 重算。
import path from 'node:path';
import fs from 'node:fs';

export const SCHEMA = 2;

export const ZONES = {
  repo: 'C:/Users/86176/chat-lite-android',
  vault: 'C:/Users/86176/.workbuddy/vault/明里的书架/chat-lite档案',
  workspace: 'D:/Computer tools/DSH分工作区/chat-lite计划'
};

// 上限按 grapheme（用户看到的"字"）计数
export const CAPS = {
  id: 40, title: 60, current: 120, why: 160, acceptance: 120,
  evidence: 220, source: 80, commit: 40, linkLabel: 40, summary: 80, detail: 300
};

export const STATUS = {
  task: ['todo', 'doing', 'done', 'parked', 'dropped'],
  release: ['已验', '待验', '未验'],
  rule: ['active', 'archived'],
  lesson: ['active', 'archived'],
  doc: ['active', 'archived']
};

export const PRIORITY = ['P0', 'P1', 'P2', 'P3'];

export const REV_KIND = ['log', 'state', 'set', 'add', 'drop', 'merge', 'import'];

let SEG = null;
try { SEG = new Intl.Segmenter('zh', { granularity: 'grapheme' }); } catch (e) { SEG = null; }

export function graphemes(s) {
  const str = String(s == null ? '' : s);
  if (!SEG) return Array.from(str);
  const out = [];
  for (const x of SEG.segment(str)) out.push(x.segment);
  return out;
}
export const glen = s => graphemes(s).length;

// 字段清洗：拒绝多行（静默压平是另一种欺骗），按 grapheme 卡上限
export function cap(field, value, opts) {
  if (value == null) return '';
  const max = CAPS[field];
  const raw = String(value);
  if (!(opts && opts.allowMultiline) && /[\r\n]/.test(raw)) {
    const e = new Error('E_MULTILINE field=' + field + ' 不接受换行（一行说完，长文另起文档收 link）');
    e.code = 'E_MULTILINE'; throw e;
  }
  const v = raw.replace(/[ \t]+/g, ' ').trim();
  if (max && glen(v) > max) {
    const e = new Error('E_CAP field=' + field + ' max=' + max + ' got=' + glen(v) + ' — 压到 ' + max + ' 字以内，或另起文档收 link');
    e.code = 'E_CAP'; throw e;
  }
  return v;
}

function realLoose(abs) {
  let cur = abs;
  const tail = [];
  for (;;) {
    try {
      const r = fs.realpathSync.native(cur);
      return tail.length ? path.join(r, ...tail.reverse()) : r;
    } catch (e) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

// 三区判定：相对路径以 repo 根为基准；父目录 realpath 归一（防 junction / 尚不存在的文件逃逸）
export function zoneOf(p, base) {
  if (!p) return null;
  const abs = path.isAbsolute(String(p)) ? path.resolve(String(p)) : path.resolve(base || process.cwd(), String(p));
  const real = realLoose(abs);
  for (const [key, root] of Object.entries(ZONES)) {
    const r = path.resolve(root).toLowerCase();
    const a = real.toLowerCase();
    if (a === r || a.startsWith(r + path.sep)) return key;
  }
  return null;
}

export function checkPath(p, opts) {
  const base = opts && opts.base;
  const mustExist = !(opts && opts.allowMissing);
  const abs = path.isAbsolute(String(p)) ? path.resolve(String(p)) : path.resolve(base || process.cwd(), String(p));
  const zone = zoneOf(abs, base);
  if (!zone) {
    const e = new Error('E_PATH_DENIED path=' + abs + ' allowed=[repo, vault, workspace]');
    e.code = 'E_PATH_DENIED'; throw e;
  }
  if (mustExist && !fs.existsSync(abs)) {
    const e = new Error('E_NOT_FOUND path=' + abs + '（链接必须指向真实文件；确实还没写就加 --allow-missing）');
    e.code = 'E_NOT_FOUND'; throw e;
  }
  if (mustExist && fs.statSync(abs).isDirectory()) {
    const e = new Error('E_NOT_FILE path=' + abs + '（链接要指向文件，不是目录）');
    e.code = 'E_NOT_FILE'; throw e;
  }
  return { path: abs, zone };
}

export const KINDS = {
  task: { required: ['title', 'status'], audited: ['title', 'current', 'acceptance', 'evidence', 'priority', 'status', 'source'] },
  rule: { required: ['title', 'current'], audited: ['title', 'current', 'why', 'status'] },
  lesson: { required: ['title', 'current'], audited: ['title', 'current', 'evidence', 'status'] },
  release: { required: ['title', 'current', 'commit'], audited: ['title', 'current', 'commit', 'verified', 'installedAt'] },
  doc: { required: ['title', 'links'], audited: ['title', 'current', 'links'] }
};

export function validateItem(it, ids, opts) {
  const errs = [];
  const k = KINDS[it && it.kind];
  if (!it || !it.id) { errs.push('E_ID 缺 id'); return errs; }
  if (!k) { errs.push('E_KIND 未知 kind=' + it.kind); return errs; }
  if (ids && ids.has(it.id)) errs.push('E_DUP id=' + it.id);
  try { cap('id', it.id); } catch (e) { errs.push(e.message); }
  for (const f of k.required) {
    if (f === 'links') { if (!Array.isArray(it.links) || !it.links.length) errs.push('E_REQUIRED links 不能为空'); }
    else if (!it[f]) errs.push('E_REQUIRED 缺 ' + f);
  }
  for (const f of ['title', 'current', 'why', 'acceptance', 'evidence', 'source', 'commit']) {
    if (it[f] == null) continue;
    try { cap(f, it[f]); } catch (e) { errs.push(e.message); }
  }
  const st = STATUS[it.kind] || [];
  const statusVal = it.kind === 'release' ? it.verified : it.status;
  if (statusVal && st.length && !st.includes(statusVal)) errs.push('E_STATUS ' + it.kind + ' status=' + statusVal + ' 允许 ' + st.join('/'));
  if (it.priority && !PRIORITY.includes(it.priority)) errs.push('E_PRIORITY ' + it.priority);
  if (it.kind === 'task') {
    if ((it.status === 'todo' || it.status === 'doing') && !it.acceptance) errs.push('E_ACCEPTANCE 激活的待办必须有验收判据（item set --acceptance）');
    if (it.status === 'done' && !(it.evidence || (it.revisions || []).some(r => r.commit))) errs.push('E_EVIDENCE done 必须带证据或 commit（否则就是自己给自己发奖状）');
  }
  if (it.kind === 'release' && it.commit && !/^[0-9a-f]{7,40}$/.test(String(it.commit))) errs.push('E_COMMIT release 的 commit 必须是 7-40 位十六进制');
  if (Array.isArray(it.links)) {
    for (const l of it.links) {
      const p = typeof l === 'string' ? l : l && l.path;
      try { checkPath(p, opts && opts.allowMissingLinks ? { allowMissing: true } : undefined); }
      catch (e) { errs.push(e.message); }
    }
  }
  if (Array.isArray(it.revisions)) {
    for (const r of it.revisions) {
      if (r.summary == null) errs.push('E_REV 缺 summary');
      else { try { cap('summary', r.summary); } catch (e) { errs.push(e.message); } }
      if (r.commit && !/^[0-9a-f]{7,40}$/.test(String(r.commit))) errs.push('E_REV commit 非十六进制：' + String(r.commit).slice(0, 20));
      if (r.kind && !REV_KIND.includes(r.kind)) errs.push('E_REV 未知 kind=' + r.kind);
    }
  }
  return errs;
}

export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}
