# board —— 任务看板程序本体（v2）

看板不是文档，是一个只往结构化条目里写的小程序。

- **facts**（产品版本 / 两分支 / 平齐 / 装机 / 模块 ?v=）由程序从 git、`android/app/build.gradle`、`www/index.html`、adb 派生；**import 不能改 facts**。
- **条目**只有五类：`task` / `rule` / `lesson` / `release` / `doc`。
- **每次写都留痕**：`log / state / set / add / drop / merge / import` 全部落一条 revision（状态变化也看得见）。
- **只有一条写入口**：所有写操作走 `withLock → load → verify → mutate → 版本+1 → 原子写`；锁按**进程存活**判定（活着的锁绝不抢占，死了才清），并发写串行化。
- **数据带版本与 hash**：`version` 每写 +1；`hash` 覆盖**整个文档（除 hash 自己）**，多一个键都算篡改。hash 缺失或被改 → `E_TAMPERED`。
- **facts 只能派生**：`repair` / `migrate` 会按 git 重新计算 facts，手写的假版本号/假分支留不下来；没有 git 时 doctor 直接报 `E_STALE_UNVERIFIED`，不许假装最新。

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
| 激活待办没有验收 / done 没有证据 | `E_ACCEPTANCE` `E_EVIDENCE` | 不允许自己给自己发奖状 |
| 状态值不在枚举 | `E_STATUS` | 按 kind 分别枚举 |
| 未知参数 | `E_USAGE` | 拼错的 `--flag` 不会被静默忽略 |
| 并发拿不到锁 | `E_LOCK` | 5s 超时，绝不覆盖 |
| 快照过期 | `E_STALE_SNAPSHOT` | export 记录了版本；期间别人写过就拒绝 |
| 绕过 CLI 改 JSON | `E_TAMPERED` | 要 `repair --accept`，且会记一条 audit、facts 重新派生 |
| commit 不存在 / 不是祖先 / 空提交 | `E_BAD_COMMIT` `E_NOT_ANCESTOR` `E_EMPTY_COMMIT` | 证据要"真存在、真在历史里、真改过东西" |
| 导入包里 revision 的 commit 造假 | `E_INVALID` + `E_BAD_COMMIT` | import 逐条验 |
| gates 结构不对 | `E_GATES` | 每项必须有非空 short/text |
| JSON 损坏 | `E_CORRUPT` | 给出从 git 取回的命令 |
| 链接指向目录 | `E_NOT_FILE` | 链接只收文件 |
| 数据写成功但渲染失败 | 退出码 **3** + `E_RENDER` | 明确告诉你"数据已写、HTML 没刷新" |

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
条目历史只增不减；单个条目超过 200 条 revision 时，最旧的滚进 `data.history`（不丢，只是不再逐条渲染）。
