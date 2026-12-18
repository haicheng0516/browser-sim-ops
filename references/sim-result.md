# 模拟器：读结果

[← 返回速查 SKILL.md](../SKILL.md)。下文 `$S` = `<本技能目录>/scripts/simops.mjs`；参数全表 `node "$S" <命令> --help`。

### 3.4 读结果

认状态，不只看退出码数字（别的工作流同一个数字意思不同）：`SIM_BUSY` 被占用、`NEED_LOGIN` 要登录、`paused` 用户暂停、`unknown` 提交结果未知。

`run` 输出 JSON：`status`、`steps`（对象数组，`i` 从 0，同 `error.step`；含耗时和 `observed`）、`ax_invalid_reads`、`commit`、`warnings`、`final`。`actions_attempted` − `actions` = 只发出一部分的步骤；都不证明设备已处理。`--screenshot` 在终态观察完成后截。

`final`：`matched`（含 `matched_count`/`matched_omitted`）、`elements`（屏内，命中/弹窗/可交互优先）、`offscreen` `{count, elements}`、`truncated`/`omitted`；看更多用 `ax --limit N`。`final.elements`、`final.matched`、`final.offscreen.elements`、`warnings` 都是字符串数组，每项 `类型|label|id=..|value=..|x,y,w,h`，按 `|` 拆；只有 `error.candidates` 是对象数组。读取失败时只有 `final.error`，`ax` 同结构。`check` 的 `steps` 是步数。

<!-- logic-table -->
| status | 退出码 | 怎么办 |
|---|---|---|
| `ok` | 0 | 按 `final` 核对业务结果 |
| `failed` | 1 | 后续未执行；看 `error.step`，重新观察再计划，不原样重跑 |
| `error` | 2 | 参数或计划错，一步未执行 |
| `unknown` | 3 | 提交已发出没看到结果：只读核验（刷新、查记录），绝不重发 |
| `error` | 4 | `state` 是 `SIM_BUSY`：照 3.2“被占用”做；无此状态按错误信息处理 |
| `paused` | 5 | 用户暂停或第一次中断。看 `stopped_before`/`error.step`；`error.action_sent: true` 已发出不可撤回；`error.partial: true` 只发出一部分，先观察再决定补齐或撤回，不能直接续跑 |
