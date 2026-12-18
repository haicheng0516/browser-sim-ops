# 模拟器：被占用、收回与收尾

[← 返回速查 SKILL.md](../SKILL.md)。下文 `$S` = `<本技能目录>/scripts/simops.mjs`；参数全表 `node "$S" <命令> --help`。

### 3.2（续）占用冲突与收尾

- 被占用：退出 4，JSON `state:"SIM_BUSY"`（登记冲突带 `holder.owner`、`holder.note`），stderr `SIM_BUSY <UDID>`。不抢占、不问人：有总控时写一行 `SIM_BUSY <UDID>` 停下，由总控等空出后重试；单独用时自己等，最多 30 分钟，还占着就写明占用方停下。
- 无主的旧登记由 `hold/start/run` 自动收回（记入 `runs.jsonl`）；空闲窗口 `SIMOPS_RECLAIM_IDLE_MIN`，默认 30 分钟。
- 启动没走完的登记（`start_pending`）：查实没有 helper 在跑（登记的 PID 和 serve-sim 状态文件里的 PID 都已退出或不是 serve-sim），该占用方的命令锁也没有活着的持有者，就按无主收回或由原占用方 `stop`/`start` 清掉，记入 `runs.jsonl`；查不实的照旧不收。
- `unlock` 后先核清上次 `run` 最后一个动作的结果再继续。遗留 `.transition` 不自动恢复，确认该设备所有命令已停后人工移除。
- 收尾：`hold` 过的用 `release`（登记和任务里自己启动的 helper 一起收；借用的、`hold` 之前就开着的画面不动），只 `start` 过的用 `stop`。检查结果：`released:false` 是没归还；带 `helper_error` 是 helper 没能确认关掉、设备还占着，查清后再 `stop`。失败不能删 lease 伪装释放。临时计划要有成功/失败/中断都执行的清理。
- `stop` 不关模拟器和浏览器页。外部工具不受本脚本锁约束，换工具前也要确认占用。
- 模拟器只在后台用：未启动就 `xcrun simctl boot <UDID>`，不 `open -a Simulator`、不抢焦点；截图用 simops 或 `xcrun simctl io <UDID> screenshot`。用户要看画面才开窗口。不新建设备。IDB 不是依赖（Xcode 27 上不可用）。
