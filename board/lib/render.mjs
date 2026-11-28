// board/lib/render.mjs —— 把 board.json 渲染成单文件 HTML（只读，供人和手机看）
// 折叠是默认：列表只露两行（标题行 + 当前值），要细节再展开。
import fs from 'node:fs';
import { glen } from './schema.mjs';

const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const KIND_LABEL = { task: '待办', rule: '规则', lesson: '经验', release: '版本', doc: '文档' };
const STATUS_LABEL = { todo: '待做', doing: '进行中', done: '已完成', parked: '搁置' };

function linkNode(l) {
  const p = typeof l === 'string' ? l : l.path;
  const label = (typeof l === 'object' && l.label) || p.split(/[\\/]/).pop();
  return '<a class="lnk" href="' + esc('file:///' + String(p).replace(/\\/g, '/')) + '">' + esc(label) + '</a>';
}

function revisionsHtml(it) {
  if (!it.revisions || !it.revisions.length) return '<p class="empty">还没有变更记录</p>';
  const all = it.revisions.slice().reverse();
  const shown = all.slice(0, 10);
  const more = all.length > shown.length ? '<p class="empty">… 更早 ' + (all.length - shown.length) + ' 条（完整见 board.json）</p>' : '';
  const rows = shown.map(r =>
    '<li><time>' + esc(r.at) + '</time>' +
    (r.commit ? '<code>' + esc(String(r.commit).slice(0, 8)) + '</code>' : '') +
    '<span>' + esc(r.summary || '') + '</span></li>').join('');
  return '<ol class="rev">' + rows + '</ol>' + more;
}

function fieldsHtml(it) {
  const rows = [];
  if (it.kind === 'task') {
    if (it.acceptance) rows.push(['验收', it.acceptance]);
    if (it.evidence) rows.push(['证据', it.evidence]);
    if (it.source) rows.push(['来源', it.source]);
  } else if (it.kind === 'rule') {
    if (it.why) rows.push(['为什么', it.why]);
  } else if (it.kind === 'lesson') {
    if (it.evidence) rows.push(['证据', it.evidence]);
  } else if (it.kind === 'release') {
    rows.push(['commit', it.commit]);
    if (it.verified) rows.push(['验收', it.verified]);
    if (it.installedAt) rows.push(['装机', it.installedAt]);
  }
  if (!rows.length) return '';
  return '<dl class="kv">' + rows.map(r => '<dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd>').join('') + '</dl>';
}

function itemHtml(it) {
  const last = (it.revisions && it.revisions.length) ? it.revisions[it.revisions.length - 1] : null;
  const at = last ? last.at : '';
  const statusTxt = it.kind === 'task' ? (STATUS_LABEL[it.status] || it.status) : (it.kind === 'release' ? (it.verified || '') : '');
  const pri = it.priority ? '<span class="pri ' + esc(String(it.priority).toLowerCase()) + '">' + esc(it.priority) + '</span>' : '';
  const badge = '<span class="kid">' + esc(it.id) + '</span>';
  const text = esc(((it.title || '') + ' ' + (it.current || '') + ' ' + it.id).toLowerCase());
  return '<details class="item" id="' + esc(it.id) + '" data-kind="' + esc(it.kind) + '" data-at="' + esc(at) + '" data-text="' + text + '">' +
    '<summary>' +
      '<span class="l1">' + badge + pri + '<b>' + esc(it.title) + '</b>' +
        (statusTxt ? '<span class="st">' + esc(statusTxt) + '</span>' : '') + '</span>' +
      '<span class="l2">' + esc(it.current || it.source || (it.links && it.links.length ? (it.links[0].label || it.links[0].path) : '')) + '</span>' +
    '</summary>' +
    '<div class="body">' +
      fieldsHtml(it) +
      ((it.links && it.links.length) ? '<p class="links">外联：' + it.links.map(linkNode).join(' ') + '</p>' : '') +
      '<h5>变更记录（' + ((it.revisions || []).length) + '）</h5>' + revisionsHtml(it) +
    '</div></details>';
}

function sectionFold(id, title, note, items) {
  if (!items.length) return '';
  return '<details class="sec fold" id="' + id + '"><summary><h2>' + esc(title) + '</h2>' +
    '<span class="note">' + esc(note) + ' · ' + items.length + ' 项（默认收起）</span></summary>' +
    items.map(itemHtml).join('') + '</details>';
}

function section(id, title, note, items) {
  if (!items.length) return '';
  return '<section class="sec" id="' + id + '">' +
    '<div class="sec-head"><h2>' + esc(title) + '</h2><span class="note">' + esc(note) + ' · ' + items.length + ' 项</span></div>' +
    items.map(itemHtml).join('') + '</section>';
}

export function renderHtml(data, meta) {
  const f = data.facts || {};
  const br = f.branches || {};
  const items = data.items || [];
  const byKind = k => items.filter(i => i.kind === k);
  const tasks = byKind('task');
  const doing = tasks.filter(t => t.status === 'doing');
  const todo = tasks.filter(t => t.status === 'todo').sort((a, b) => String(a.priority || 'P9').localeCompare(String(b.priority || 'P9')));
  const byId = (a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true });
  const parked = tasks.filter(t => t.status === 'parked').sort(byId);
  const done = tasks.filter(t => t.status === 'done').sort(byId).reverse();
  const rules = byKind('rule').sort(byId);
  const lessons = byKind('lesson').sort(byId);
  const releases = byKind('release').sort((a, b) => String(b.id).localeCompare(String(a.id), 'en', { numeric: true }));
  const docs = byKind('doc').sort(byId);

  const chips = [
    ['产品版本', (f.product && f.product.name) || '?'],
    ['main', br.main || '?'], ['maintenance', br.maintenance || '?'],
    ['平齐', br.even ? '是' : '否'],
    ['装机', (f.installed && f.installed.summary) || '—'],
    ['真机', f.device || '未连']
  ].map(c => '<span class="chip">' + esc(c[0]) + ' <b>' + esc(c[1]) + '</b></span>').join('');

  const gates = (data.gates || []).map((g, i) =>
    '<li><i>' + (i + 1) + '</i><span>' + esc(g.text) + '</span></li>').join('');

  const body = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>chat-lite 看板</title><style>' + CSS + '</style></head><body data-board-hash="' + esc(meta.hash || '') + '" data-board-instance="' + esc(meta.instance || '') + '">' +
    '<header><div class="wrap"><div class="kick">chat-lite · 任务看板（程序生成，勿手改）</div>' +
    '<h1>任务看板</h1><div class="chips">' + chips + '</div>' +
    '<div class="gates"><div class="gh">执行规则 <span>违反即失败 · 常显</span></div><ol>' + gates + '</ol></div>' +
    '</div></header>' +
    '<div class="toolbar"><div class="wrap tb">' +
    '<input id="q" placeholder="搜索条目 / 编号…">' +
    '<div class="seg" id="filter">' +
    '<button data-k="all" class="on">全部</button><button data-k="task">待办</button>' +
    '<button data-k="rule">规则</button><button data-k="lesson">经验</button>' +
    '<button data-k="release">版本</button><button data-k="doc">文档</button></div>' +
    '<span class="chg" id="chg"></span></div></div>' +
    '<main class="wrap">' +
    section('doing', '进行中', '一次只该有 1~2 项', doing) +
    section('todo', '待办', '有验收判据才能激活', todo) +
    sectionFold('parked', '搁置', '不吵你，要做时再激活', parked) +
    section('done', '已完成', '留结论，细节在变更记录里', done) +
    section('rules', '规则', '编号即锚点，引用靠它', rules) +
    section('lessons', '经验', '只留结论；取证在关联文档', lessons) +
    section('releases', '版本', '维护号 + commit', releases) +
    section('docs', '文档', '长文都在这里，看板只留链接', docs) +
    '<p class="foot">数据：board.json · 生成于 ' + esc(meta.generatedAt) + ' · 条目 ' + items.length +
    ' · 变更 ' + items.reduce((n, i) => n + ((i.revisions || []).length), 0) + '</p>' +
    '</main><script>' + JS + '</script></body></html>';
  return body;
}

const CSS = fs.readFileSync(new URL("./view.css", import.meta.url), "utf8");
const JS = fs.readFileSync(new URL("./view.js", import.meta.url), "utf8");
