// board/lib/schema.mjs —— 看板的数据契约：类型、上限、三区白名单、校验
// 设计原则：AI 不能写自由段落。所有可写字段都有硬上限，超了直接拒绝。
import path from 'node:path';
import fs from 'node:fs';

export const ZONES = {
  repo: 'C:/Users/86176/chat-lite-android',
  vault: 'C:/Users/86176/.workbuddy/vault/明里的书架/chat-lite档案',
  workspace: 'D:/Computer tools/DSH分工作区/chat-lite计划'
};

// 字段上限（字符数，按 Unicode 码点算）。超了抛 E_CAP，不做静默截断。
export const CAPS = {
  title: 60,
  current: 120,
  why: 160,
  acceptance: 120,
  evidence: 200,
  linkLabel: 40,
  summary: 80,
  docTitle: 60
};

export const STATUS = {
  task: ['todo', 'doing', 'done', 'parked'],
  release: ['已验', '待验', '未验'],
  other: ['active', 'archived']
};

export const PRIORITY = ['P0', 'P1', 'P2', 'P3'];

export function chars(s) { return Array.from(String(s == null ? '' : s)).length; }

export function cap(field, value) {
  if (value == null) return '';
  const v = String(value).replace(/\s+/g, ' ').trim();
  const max = CAPS[field];
  if (max && chars(v) > max) {
    const err = new Error(`E_CAP field=${field} max=${max} got=${chars(v)} — 请压到 ${max} 字以内，或另起文档收 link`);
    err.code = 'E_CAP';
    throw err;
  }
  return v;
}

// 路径必须落在三区之内（realpath 归一，防 .. 与符号链接逃逸）
export function zoneOf(p) {
  if (!p) return null;
  let abs;
  try { abs = path.resolve(p); } catch (e) { return null; }
  let real = abs;
  try { real = fs.realpathSync.native(abs); } catch (e) { /* 不存在也允许登记 */ }
  for (const [key, root] of Object.entries(ZONES)) {
    const r = path.resolve(root).toLowerCase();
    const a = real.toLowerCase();
    if (a === r || a.startsWith(r + path.sep)) return key;
  }
  return null;
}

export function checkLink(p) {
  const z = zoneOf(p);
  if (!z) {
    const err = new Error(`E_PATH_DENIED path=${p} allowed=[repo, vault, workspace]`);
    err.code = 'E_PATH_DENIED';
    throw err;
  }
  return { path: path.resolve(p), zone: z };
}

export const KINDS = {
  task: { required: ['title', 'status'], fields: ['title', 'current', 'acceptance', 'evidence', 'priority', 'status', 'links', 'source'] },
  rule: { required: ['title', 'current'], fields: ['title', 'current', 'why', 'links'] },
  lesson: { required: ['title', 'current'], fields: ['title', 'current', 'evidence', 'links'] },
  release: { required: ['title', 'current', 'commit'], fields: ['title', 'current', 'commit', 'verified', 'installedAt', 'links'] },
  doc: { required: ['title', 'links'], fields: ['title', 'current', 'links'] }
};

export function validateItem(it, ids) {
  const errs = [];
  const k = KINDS[it.kind];
  if (!k) { errs.push(`E_KIND unknown kind=${it.kind}`); return errs; }
  if (!it.id) errs.push('E_ID missing id');
  if (it.id && ids && ids.has(it.id)) errs.push(`E_DUP id=${it.id}`);
  for (const f of k.required) {
    if (f === 'links') { if (!Array.isArray(it.links) || !it.links.length) errs.push('E_REQUIRED links 不能为空'); }
    else if (!it[f]) errs.push(`E_REQUIRED missing ${f}`);
  }
  if (it.kind === 'task') {
    if (!STATUS.task.includes(it.status)) errs.push(`E_STATUS task status=${it.status}`);
    if (it.priority && !PRIORITY.includes(it.priority)) errs.push(`E_PRIORITY ${it.priority}`);
    if ((it.status === 'todo' || it.status === 'doing') && !it.acceptance) errs.push('E_ACCEPTANCE 激活的待办必须有验收判据');
  }
  if (it.kind === 'release') {
    if (!/^[0-9a-f]{7,40}$/.test(String(it.commit || ''))) errs.push('E_COMMIT release 必须带 commit');
    if (it.verified && !STATUS.release.includes(it.verified)) errs.push(`E_VERIFIED ${it.verified}`);
  }
  if (Array.isArray(it.links)) {
    for (const l of it.links) {
      const p = typeof l === 'string' ? l : l && l.path;
      try { checkLink(p); } catch (e) { errs.push(`E_PATH_DENIED ${p}`); }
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
