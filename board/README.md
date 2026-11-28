# board —— 任务看板的程序本体

看板不再是自由文本，而是一个**只往结构化条目里写**的小程序：

- 状态（facts）由程序从 git / `www/index.html` / `android/app/build.gradle` / adb 读，AI 手写的会被 `facts sync` 覆盖。
- 条目（items）只有四类：`task` / `rule` / `lesson` / `release`，另有 `doc` 用于登记长文链接。
- 每次变更 = 条目下追加一条 revision，**必须带 commit hash**。
- 生成的 `chat-lite-看板.html` 写到书架目录，给人和手机看；仓库里不放进生成物。

## 用法

```bash
node board/cli.mjs show                      # 当前状态（≤40 行，AI 每次开工第一步）
node board/cli.mjs show --limit 12 --no-mark

node board/cli.mjs log --commit HEAD --item todo-900 -m "一句话 ≤80 字"
node board/cli.mjs item add --kind task --title "..." --priority P1 --acceptance "怎么算做完"
node board/cli.mjs item state todo-900 doing
node board/cli.mjs item set todo-900 --current "现在的状态 ≤120 字"
node board/cli.mjs item list --kind task

node board/cli.mjs facts sync [--device]     # 刷新事实（--device 才会连手机读装机时间）
node board/cli.mjs doc add --title "设计稿" --links "D:/.../x.md"
node board/cli.mjs render                    # 重新生成 board.html
node board/cli.mjs doctor                    # 体检：上限 / 链接 / 事实过期 / 完整性
```

## 硬规则（违反即失败，不是建议）

| 规则 | 返回 |
|---|---|
| 字段超上限 | `E_CAP field=current max=120 got=137` |
| 写变更不带 commit / commit 不存在 | `E_COMMIT_REQUIRED` / `E_BAD_COMMIT` |
| 路径不在三区 | `E_PATH_DENIED path=... allowed=[repo, vault, workspace]` |
| 激活待办却没有验收判据 | `E_ACCEPTANCE` |
| 绕过 CLI 手改 board.json | `E_TAMPERED`（要 `repair --accept` 才继续） |

## 三区（唯一允许放材料的地方）

| 区 | 路径 | 放什么 |
|---|---|---|
| repo | `C:/Users/86176/chat-lite-android` | 程序本体与代码 |
| vault | `C:/Users/86176/.workbuddy/vault/明里的书架/chat-lite档案` | 文档、生成的 board.html、长文 |
| workspace | `D:/Computer tools/DSH分工作区/chat-lite计划` | 脚手架：脚本、探针、一次性迁移 |

## 字段上限

`title 60` · `current 120` · `why 160` · `acceptance 120` · `evidence 200` · `revision.summary 80`

写不下就另起文档，条目里收一条 `links`——**看板不存长文**。

## 后门（给用户留的）

```bash
node board/cli.mjs export --out /tmp/board.json    # 导出手改
node board/cli.mjs import --in /tmp/board.json     # 灌回（只做结构校验，重算 hash）
node board/cli.mjs repair --accept                 # 手改 board.json 之后确认
```
