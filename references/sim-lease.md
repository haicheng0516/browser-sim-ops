# 模拟器：占用 → 执行 → 释放（命令与登记）

[← 返回速查 SKILL.md](../SKILL.md)。下文 `$S` = `<本技能目录>/scripts/simops.mjs`；参数全表 `node "$S" <命令> --help`。

### 3.2 占用 → 执行 → 释放

用明确 UDID 和实际要测的包；`owner` 用能区分任务的名字。

```bash
node "$S" start   --udid <UDID> --owner <任务名>        # 复用或启动 serve-sim，并登记占用
node "$S" hold    --udid <UDID> --owner <任务名> --note <说明> [--work <作业号>] [--holder-pid <PID>]
node "$S" release --udid <UDID> --owner <任务名> --note <说明> [--work <作业号>]   # 归还，连自己启动的 helper 一起关
node "$S" ax      --udid <UDID> [--limit N]             # 读一次界面：类型|label|id=..|x,y,w,h
node "$S" check   --plan plan.json                      # 离线校验计划，不碰设备
node "$S" guard   --udid <UDID> --owner <任务名> [--require-lease yes]   # 给脚本用：持设备锁到 stdin 关闭
node "$S" run     --udid <UDID> --owner <任务名> --plan plan.json|- [--screenshot out.png] [--pause-file F]
node "$S" stop    --udid <UDID> --owner <任务名>        # 只关自己启动的 helper，有任务登记就留着
node "$S" unlock  --udid <UDID> --owner <任务名>        # 命令被强杀留下锁、持锁进程已不在时才移除
node "$S" pause|resume --udid <UDID>
```

- 只装包或跑 XCTest 用 `hold` 登记（关机也可），直接照上面的命令写就行：不给 `--holder-pid` 时按空闲算，30 分钟没动静才会被别人收回。活儿超过 30 分钟，中途用相同三项再 `hold` 一次重新计时；有常驻进程（如调度程序）才给 `--holder-pid`，它在就一直占着，它退出登记即可收回。
- 同 owner+note+work 可重入；换任务先 `release` 上一个。`release` 用相同三项，不匹配时退出 0、`released:false`。
- 派发来的调用带着 `FY_SIM_OWNER`、`FY_SIM_NOTE`、`FY_SIM_WORK`（或 `FY_TASK_CONTEXT`）时，`start/run/stop/guard` 会在锁内跟登记核对：登记没了、换了任务或占用进程已退出就拒绝，不补建、不收回；别清掉这些变量绕过。登记里有的 note、work 一个都不能漏传，占用进程退出了也一样；旧任务也不能再 `hold` 顶上。共用名“锋远总控”没说明任务时，`run` 拒绝，`start` 只看已有画面，`stop` 留着画面。
- `guard` 用来包住 `simctl` 装包、启动、清理等动作：stdout 出现一行 `{"ok":true,…}` 才动手，做完关掉它的 stdin 并等它退出。没有这行就不做，也不收尾。期间同一台的其他 `simops` 命令会得到 `SIM_BUSY`，别在里面调。它不建登记、不启动设备。
