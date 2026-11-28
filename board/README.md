# board —— 任务看板程序本体（v2）

看板不是文档，是一个只往结构化条目里写的小程序。

- **facts**（产品版本 / 两分支 / 平齐 / 装机 / 模块 ?v=）由程序从 git、`android/app/build.gradle`、`www/index.html`、adb 派生；**import 不能改 facts**。
- **条目**只有五类：`task` / `rule` / `lesson` / `release` / `doc`。
- **每次写都留痕**：`log / state / set / add / drop / merge / import` 全部落一条 revision（状态变化也看得见）。
- **只有一条写入口**：所有写操作走 `withLock → load → verify → mutate → 版本+1 → 原子写`；锁按**进程三态**判定（活 / 死 / 未知，未知一律不当死），活锁绝不抢占，死锁用 **rename 原子抢占**（不是 unlink），180s 拿不到 → `E_LOCK`。
- **写入还有第二道闸**：每次写都把 `load` 时的版本当作基线，落盘前重读磁盘版本，不一致就 `E_CONFLICT`（重跑即可，绝不覆盖别人的写）。锁失效也不会静默丢数据。
- **实例绑定**：`board.json` 和生成的 HTML 都带 `instance`（仓库+数据路径的指纹）。拿别的实例的数据来跑会 `E_WRONG_INSTANCE`；覆盖别人实例的 HTML 会 `E_HTML_FOREIGN`（`--force` 才能接管）。
- **数据带版本与 hash**：`version` 每写 +1；`hash` 覆盖**整个文档（除 hash 自己）**，多一个键都算篡改。hash 缺失或被改 → `E_TAMPERED`。
- **facts 只能派生**：`repair` / `migrate` 会按 git 重新计算 facts，手写的假版本号/假分支留不下来；没有 git 时 doctor 直接报 `E_STALE_UNVERIFIED`，不许假装最新。
- **过期判定只看代码**：`main/maintenance` 的比对会忽略 `board/` 下的提交（`git rev-list from..to -- . :(exclude)board`）。否则每次把 board.json 落档都会让 facts 变成"假过期"，形成 commit→stale→sync→commit 的死循环。

## 用法

```bash
node board/cli.mjs show [--limit 8] [--no-mark]        # 开工第一步（默认 ≤25 行）
node board/cli.mjs log --commit HEAD --item todo-900 -m "一句话 ≤80 字"
node board/cli.mjs item add --kind task --title "..." --acceptance "怎么算做完"
node board/cli.mjs item state todo-900 doing [--commit <hash>]
node board/cli.mjs item set todo-900 --current "现在的状态"
node board/cli.mjs item drop todo-900 --reason "不做了，因为…"
node board/cli.mjs item merge todo-901 todo-900
node board/cli.mjs facts sync [--device] [--allow-missing-device]
node board/cli.mjs doc add --title "设计稿" --links "D:/…/x.md"
node board/cli.mjs render | doctor | migrate
node board/cli.mjs export --out f.json | import --in f.json [--force]
node board/cli.mjs repair --accept
```

## 硬规则（违反即失败）

| 情况 | 返回 | 说明 |
|---|---|---|
| 字段超上限（按 grapheme 计数） | `E_CAP` | title 60 / current 120 / why 160 / acceptance 120 / evidence 220 / summary 80 / id 40 / source 80 |
| 字段里带换行 | `E_MULTILINE` | 一行说完；长文另起文档，条目收 `links` |
| 写变更不带 commit / 不是 commit / 不是当前分支祖先 | `E_COMMIT_REQUIRED` `E_BAD_COMMIT` `E_NOT_ANCESTOR` | 记录只认已合入的历史 |
| 路径不在三区 / 文件不存在 | `E_PATH_DENIED` `E_NOT_FOUND` | 相对路径按仓库根解析；`--allow-missing` 才收尚不存在的 |
| 重复 id | `E_DUP` | add 与 import 都查 |
| 激活待办没有验收 / done 没有证据 | `E_ACCEPTANCE` `E_EVIDENCE` | done 必须写 `evidence`（commit 不能代替证据） |
| 状态值不在枚举 | `E_STATUS` | 按 kind 分别枚举 |
| 未知参数 | `E_USAGE` | 拼错的 `--flag` 不会被静默忽略 |
| 并发拿不到锁 | `E_LOCK` | 按 pid 判断死活；活锁等 180s 仍拿不到才报错，绝不覆盖 |
| 快照过期 | `E_STALE_SNAPSHOT` | export 记录了版本；期间别人写过就拒绝 |
| 绕过 CLI 改 JSON | `E_TAMPERED` | 要 `repair --accept`，且会记一条 audit、facts 重新派生 |
| commit 不存在 / 不是祖先 / 空提交 | `E_BAD_COMMIT` `E_NOT_ANCESTOR` `E_EMPTY_COMMIT` | 证据要"真存在、真在历史里、真改过东西" |
| 导入包里 revision 的 commit 造假 | `E_INVALID` + `E_BAD_COMMIT` | import 逐条验 |
| gates 结构不对或为空 | `E_GATES` | 每项必须有非空 short/text；不能用 import 清空 |
| JSON 损坏 | `E_CORRUPT` | 给出从 git 取回的命令 |
| 链接指向目录 | `E_NOT_FILE` | 链接只收文件 |
| 数据写成功但渲染失败 | 退出码 **3** + `E_RENDER` | 明确告诉你"数据已写、chat-lite-看板.html 没刷新" |
| 数据/HTML 属于别的实例 | `E_WRONG_INSTANCE` `E_HTML_FOREIGN` | 一个仓库一份数据、一份展示 |
| 读之后别人写过 | `E_CONFLICT` | 重跑即可；绝不覆盖 |
| revision/release 的 commit 不在历史里 | `E_REV` / `E_BAD_COMMIT` | doctor 验**全部** commit（一次 `rev-list` 建集合，不是抽查最后一条） |

## 三区（唯一允许放材料的地方）

| 区 | 路径 | 放什么 |
|---|---|---|
| repo | `C:/Users/86176/chat-lite-android` | 程序本体与代码 |
| vault | `C:/Users/86176/.workbuddy/vault/明里的书架/chat-lite档案` | 文档、生成的 board.html、长文 |
| workspace | `D:/Computer tools/DSH分工作区/chat-lite计划` | 脚手架：脚本、探针、一次性迁移 |

export/import 也受三区约束；生成物只写 vault。

## 后门（给用户留的）

```bash
node board/cli.mjs export --out f.json   # 导出（带版本基线）
#  手改 f.json
node board/cli.mjs import --in f.json --force   # 灌回；校验结构 + 重算 hash + 记 audit
node board/cli.mjs repair --accept              # 直接手改 board.json 后确认
```
`import` 只改条目与 gates，**不碰 facts、也永远不删条目**（`--replace` 已移除；要作废用 `item drop`，会留 tombstone）。
导入带来的新 revision 一律记成 `kind:'import'`（不能伪装成 log/state）；`at` 必须合法、不能在未来、不能倒序。
条目历史只增不减；单个条目超过 200 条 revision 时，最旧的滚进 `data.history`（不丢，只是不再逐条渲染）。
`data.history` 上限 5000，超出会丢最旧的并记在 `historyDropped`（doctor 会报 `E_HISTORY_DROPPED`）。
`import` 也走同一套滚动，不会把 5000 条塞进单条目。

**测试/预览钩子**（不是特权后门）：
`BOARD_HTML=<path>` 改渲染目标（副本别写书架上那份）；`BOARD_ALLOW_FOREIGN=1` 放开实例校验（只给副本用）。

`repair --accept` 只重建 hash：**facts 会按 git 重新派生，陌生的顶层键会被丢弃**（并记 audit + 打警告）。
