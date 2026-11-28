// ===== tests/providers.test.js =====
// 接口地址拼接（v3.0.21）的回归测试
//   node tests/providers.test.js
//
// 为什么值得单测：这条拼接错了不会报"配置错"，只会报 404/405 —— 看起来像用户填错了地址。
// v3.0.20 及以前是 new URL(endpointPath, baseUrl)：endpointPath 以 / 开头会被当成**绝对路径**，
// baseUrl 里的路径前缀被整个丢掉（https://opencode.ai/inference/go/openai + /v1/chat/completions
// → https://opencode.ai/v1/chat/completions，那是官网，404）。
// 四个必须钉住的点：
//   ① 地址带路径前缀时前缀必须留住
//   ② 地址不带路径时行为与旧版逐字节一致（老接口不能因为这次改动坏掉）
//   ③ 地址末段与 Endpoint 首段重复时不重复拼（历史迁移会把 /v1 留在地址里）
//   ④ 额外 URL 参数仍然能挂上去（extraQuery 依赖 URL 对象）

'use strict';

var fs = require('fs');
var path = require('path');

var failures = 0;
var passes = 0;

function ok(name, cond, detail) {
  if (cond) { passes++; console.log('  \u2713 ' + name); }
  else { failures++; console.log('  \u2717 ' + name + (detail ? '  \u2192 ' + detail : '')); }
}

var src = fs.readFileSync(path.join(__dirname, '..', 'www', 'providers.js'), 'utf8');

// 只取 joinUpstreamUrl + normalizeBaseUrl（不加载整个 providers.js，避免 app 全局依赖）
function extractFn(source, name) {
  var start = source.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到函数 ' + name);
  var i = source.indexOf('{', start);
  var depth = 0, inStr = false, esc = false, end = -1;
  for (; i < source.length; i++) {
    var c = source[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  return source.slice(start, end);
}

var fnSrc = extractFn(src, 'normalizeBaseUrl') + '\n' + extractFn(src, 'joinUpstreamUrl');
var joinUpstreamUrl = new Function(fnSrc + '\nreturn joinUpstreamUrl;')();

function u(base, ep) { return joinUpstreamUrl(base, ep).toString(); }

console.log('[保留地址里的路径前缀]');
ok('opencode Go：前缀不再被吃掉',
  u('https://opencode.ai/inference/go/openai', '/v1/chat/completions') === 'https://opencode.ai/inference/go/openai/v1/chat/completions',
  u('https://opencode.ai/inference/go/openai', '/v1/chat/completions'));
ok('地址只到域名 + 全路径 Endpoint 得到同一结果',
  u('https://opencode.ai', '/inference/go/openai/v1/chat/completions') === 'https://opencode.ai/inference/go/openai/v1/chat/completions');
ok('Cloudflare / 自建网关这一类多段前缀',
  u('https://gw.example.com/llm/openai', '/v1/chat/completions') === 'https://gw.example.com/llm/openai/v1/chat/completions');

console.log('[老行为不变]');
ok('只到域名（DeepSeek 官方）',
  u('https://api.deepseek.com', '/v1/chat/completions') === 'https://api.deepseek.com/v1/chat/completions');
ok('地址末尾多余斜杠',
  u('https://api.deepseek.com/', '/v1/chat/completions') === 'https://api.deepseek.com/v1/chat/completions');
ok('Azure 风格模板（{model} 已替换）',
  u('https://x.openai.azure.com', '/openai/deployments/gpt-4o/chat/completions') === 'https://x.openai.azure.com/openai/deployments/gpt-4o/chat/completions');

console.log('[去重：地址末段 = Endpoint 首段]');
ok('/v1 留在地址里时不拼成 /v1/v1',
  u('https://x.com/v1', '/v1/chat/completions') === 'https://x.com/v1/chat/completions',
  u('https://x.com/v1', '/v1/chat/completions'));
ok('/api + /api/v1/... 也去重',
  u('https://x.com/api', '/api/v1/chat/completions') === 'https://x.com/api/v1/chat/completions');
ok('末段同名时按去重处理（宁可少拼一段，也不拼出 /chat/chat）',
  u('https://x.com/chat', '/chat/completions') === 'https://x.com/chat/completions');

console.log('[extraQuery 仍能挂上]');
var q = joinUpstreamUrl('https://x.com/api', '/v1/chat/completions');
q.searchParams.set('api-version', '2024-06-01');
ok('searchParams.set 生效',
  q.toString() === 'https://x.com/api/v1/chat/completions?api-version=2024-06-01', q.toString());

console.log('[端点写法]');
ok('Endpoint 不带前导斜杠也能拼',
  u('https://x.com/api', 'v1/chat/completions') === 'https://x.com/api/v1/chat/completions');
ok('Endpoint 是完整地址时直接用',
  u('https://x.com', 'https://other.example.com/v1/chat/completions') === 'https://other.example.com/v1/chat/completions');
ok('地址里的查询串不带到请求上（与旧版一致）',
  u('https://x.com/api?foo=1', '/v1/chat/completions') === 'https://x.com/api/v1/chat/completions',
  u('https://x.com/api?foo=1', '/v1/chat/completions'));

console.log('\n' + passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
