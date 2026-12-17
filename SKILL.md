---
name: browser-sim-ops
description: 浏览器与 iOS 模拟器的通用操作方法：工具选择、复用连接、按元素定位、合并已确认的步骤、等待明确状态、失败即停、提交结果未知只核验不重发、占用与释放。需要在浏览器页面或 iOS 模拟器里实际点击、填写、导航、核验时加载；不扩大用户授权，也不决定任务完成标准。
---

# 浏览器与模拟器操作

只管“怎么操作”；能不能做、算不算通过，以用户授权、项目规则和客户端权限为准。

## 红线

- 不扩大授权：提交、发送、删除等有外部影响的操作须有真实用户授权。
- 不用后台接口、改 App 代码、伪造状态或独立浏览器开 H5 代替 App 内界面验证。
- 先查占用、登记，用完释放；不碰别人登记的设备和页面。
- 提交结果未知只核验，绝不重发；输入已发出后出错不自动重试。
- 覆盖不到的（真机硬件等）列为未验证；工具缺失报告缺口，不反复下载重装，不绕过客户端工具入口。

## 1. 检测与选工具

先查会话实际有哪些工具。模拟器依赖每会话查一次：

```bash
S="<本技能目录>/scripts/simops.mjs"
node "$S" doctor --udid <UDID>
```

顶层：`node`、`xcode`、`booted`、`serve_sim`、`ready`；`device` 下（带 `--udid` 才有）：`helper`（absent/healthy/unhealthy）、`ax`（readable/no_valid_screen/unreadable）、`lease`、`paused`。`client_view` 固定 `unknown`。`serve_sim` 写明用的是哪份：`from`（`SIMOPS_SERVE_SIM`、`PATH`、`npx-cache@版本`、`orca@版本`）和 `path`；都没有时是 null，`serve_sim_missing` 给出装法。

| 场景 | 首选 | 补充 |
|---|---|---|
| 网页 | 浏览器工具，按 DOM/无障碍元素（ref、选择器）操作 | 视觉或定位不到才截图/坐标 |
| iOS 模拟器原生控件 | `simops`，按无障碍 id/label 定位 | 能指定 UDID、不弹窗口的平台模拟器工具 |
| 未知界面、桌面 | 先读结构，读不到再截图 | Computer Use（模拟器除外） |

已有别的 serve-sim 镜像：先确认所有者同意共享，不另起同设备镜像。

## 2. 浏览器

1. 复用已有登录态和标签页，没有才新开。
2. 进页后读一次可交互元素。
3. 同页已知、互不影响的填写/选择可合并为一次调用。
4. 导航、“下一步”、提交、权限弹窗、报错之后必须重新观察。
5. 页面变化后重读，不沿用旧 ref/坐标。
6. 下拉、勾选用 DOM 方式设置，不猜坐标。
7. 只在看视觉或找不到控件时截图。
8. 要登录就停下这一步：写明是哪个站、登录页开在哪，等用户登；登好从这一步接着做。不反复重试，不代填账号密码和验证码；用不着它的活可以先做完。

## 3. 模拟器

### 3.1 三类界面

- serve-sim 预览页的 DOM 不是 App DOM，不能用它点 App。
- App 原生控件和 WebView：`simops` 按 id/label；WebView 不在无障碍树里才截图+坐标。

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
- 被占用：退出 4，JSON `state:"SIM_BUSY"`（登记冲突带 `holder.owner`、`holder.note`），stderr `SIM_BUSY <UDID>`。不抢占、不问人：有总控时写一行 `SIM_BUSY <UDID>` 停下，由总控等空出后重试；单独用时自己等，最多 30 分钟，还占着就写明占用方停下。
- 无主的旧登记由 `hold/start/run` 自动收回（记入 `runs.jsonl`）；空闲窗口 `SIMOPS_RECLAIM_IDLE_MIN`，默认 30 分钟。
- 启动没走完的登记（`start_pending`）：查实没有 helper 在跑（登记的 PID 和 serve-sim 状态文件里的 PID 都已退出或不是 serve-sim），该占用方的命令锁也没有活着的持有者，就按无主收回或由原占用方 `stop`/`start` 清掉，记入 `runs.jsonl`；查不实的照旧不收。
- `unlock` 后先核清上次 `run` 最后一个动作的结果再继续。遗留 `.transition` 不自动恢复，确认该设备所有命令已停后人工移除。
- 收尾：`hold` 过的用 `release`（登记和任务里自己启动的 helper 一起收；借用的、`hold` 之前就开着的画面不动），只 `start` 过的用 `stop`。检查结果：`released:false` 是没归还；带 `helper_error` 是 helper 没能确认关掉、设备还占着，查清后再 `stop`。失败不能删 lease 伪装释放。临时计划要有成功/失败/中断都执行的清理。
- `stop` 不关模拟器和浏览器页。外部工具不受本脚本锁约束，换工具前也要确认占用。
- 模拟器只在后台用：未启动就 `xcrun simctl boot <UDID>`，不 `open -a Simulator`、不抢焦点；截图用 simops 或 `xcrun simctl io <UDID> screenshot`。用户要看画面才开窗口。不新建设备。IDB 不是依赖（Xcode 27 上不可用）。

### 3.3 执行计划

1–20 步 JSON，只放已观察确认的步骤；写完或改动后先 `check` 再 `run`。超 20 步拆组，提交单独一组。

```json
{
  "bundle": "com.example.app",
  "strict_commit": true,
  "steps": [
    {"label": "聚焦名称", "tap": {"type": "TextField", "label": "名称"}, "expect": {"label": "完成"}},
    {"label": "输入", "type": "example"},
    {"wait": {"type": "TextField", "value": "example"}},
    {"label": "提交", "tap": {"label": "提交"}, "commit": true, "timeout_ms": 8000, "stable_ms": 500,
     "expect": [{"label": "提交成功"}, {"labelContains": "加载", "gone": true}]}
  ]
}
```

- 动作：`tap`、`type`（仅美式键盘 ASCII）、`key`（enter/backspace/tab/escape/space）、`button`（仅 home）、`swipe`（`{"from":[x,y],"to":[x,y]}`，点）、`wait`、`assert`。
- 定位：`id`（优先）、`label`、`labelContains`、`value`，可加 `type`、`nth`（从 0）。找不到/多个/禁用/屏外直接报错。坐标 `{"x":..,"y":..}` 只在无元素可用时用。
- `tap`/`button`/`swipe`/`key` 必须有 `expect`（元素出现、`"gone": true`、或 `{"foreground": bundleId}`），不用 sleep。优先等可见文字/控件，不只等页面根 id。
- `expect`/`wait`/`assert` 可为单条件或 1–8 个条件数组（全部成立）。每条件须含 `id`/`label`/`labelContains`/`value`/`foreground` 之一，只许再加 `type`/`nth`/`gone`；键名写错整个计划被拒。`foreground` 须单独成条件。
- `stable_ms`（0–10000，≤`timeout_ms`）：条件连续成立这么久才算满足。
- `ax_ready_ms`（计划级，默认 5000）：冷启动等无障碍树有效的上限，到时仍无效报 `bad_snapshot`。
- `timeout_ms` 默认 5000，范围 0–60000；`settle_ms`、`bundle_timeout_ms` 也有上限。
- `commit: true`：提交/保存/发送类（含回车提交），只能是最后一个动作，必须有 `expect`；发出后任何没看到结果的情况都报 `unknown`。
- 提交验证强度：含要出现的元素 = `presence`；只有 `gone` = `absence_only`；只有 `foreground` = `foreground_only`。后两种带 `commit.verification` 和 `warnings`（没观察到业务结果）。`"strict_commit": true` 时非 `presence` 提交执行前就拒绝（退出 2），新计划都开。
- `bundle`：开始时检查目标 App 在前台（默认 3 秒），不符不执行；执行中不得从别处切前台或并发输入。

### 3.4 读结果

认状态，不只看退出码数字（别的工作流同一个数字意思不同）：`SIM_BUSY` 被占用、`NEED_LOGIN` 要登录、`paused` 用户暂停、`unknown` 提交结果未知。

`run` 输出 JSON：`status`、`steps`（对象数组，`i` 从 0，同 `error.step`；含耗时和 `observed`）、`ax_invalid_reads`、`commit`、`warnings`、`final`。`actions_attempted` − `actions` = 只发出一部分的步骤；都不证明设备已处理。`--screenshot` 在终态观察完成后截。

`final`：`matched`（含 `matched_count`/`matched_omitted`）、`elements`（屏内，命中/弹窗/可交互优先）、`offscreen` `{count, elements}`、`truncated`/`omitted`；看更多用 `ax --limit N`。`final.elements`、`final.matched`、`final.offscreen.elements`、`warnings` 都是字符串数组，每项 `类型|label|id=..|value=..|x,y,w,h`，按 `|` 拆；只有 `error.candidates` 是对象数组。读取失败时只有 `final.error`，`ax` 同结构。`check` 的 `steps` 是步数。

| status | 退出码 | 怎么办 |
|---|---|---|
| `ok` | 0 | 按 `final` 核对业务结果 |
| `failed` | 1 | 后续未执行；看 `error.step`，重新观察再计划，不原样重跑 |
| `error` | 2 | 参数或计划错，一步未执行 |
| `unknown` | 3 | 提交已发出没看到结果：只读核验（刷新、查记录），绝不重发 |
| `error` | 4 | `state` 是 `SIM_BUSY`：照 3.2“被占用”做；无此状态按错误信息处理 |
| `paused` | 5 | 用户暂停或第一次中断。看 `stopped_before`/`error.step`；`error.action_sent: true` 已发出不可撤回；`error.partial: true` 只发出一部分，先观察再决定补齐或撤回，不能直接续跑 |

### 3.5 界面读不到

表现：报 `bad_snapshot`（no valid screen frame）、`ax` 超时，或 `doctor` 的 `ax` 是 `no_valid_screen`/`unreadable`。

- 不绕过 simops 直接 `curl` 助手：simops 每次最多等 10 秒，`curl` 默认一直等（曾卡 13 分钟）。查原因非要用，必须带 `-m 10`。
- 先确认 App 在前台，等几秒再 `ax` 一次。
- 模拟器里“App 无障碍”开关关着时（XCUITest 正常结束会把它关掉），除桌面外的 App 都只回空树。`start` 和第一次读不到时 simops 会自动打开它（输出里的 `app_ax`），在跑的 App 不用重启；`app_ax.state` 是 `failed` 再按下面处理。
- 还读不到，且助手是自己启动的（`start` 输出 `started_helper: true`）：`stop` 再 `start`，只重启一次；别人启动的不动。
- 仍读不到：`xcrun simctl io <UDID> screenshot` 看图，用能指定 UDID 的平台模拟器工具按坐标点，点完再截图核对；没有这种工具就报缺口。`run` 的坐标点按也要先读到界面，这时用不了。

## 4. 合并与停止

- 可合并：同页已确认的填写/选择；走通过、每步有 `expect` 的固定导航。不合并：首次见到的页面、未知选项、权限弹窗、登录/验证码、跨提交的流程；提交单独一段，提交后先核实。
- 定位失败且输入未发出（`action_sent` 不为 true）：不是停点。重读界面，收窄到已核实的唯一元素再试一次；仍不行才停。
- 需要可见窗口的工具报 `noWindowsAvailable`：不开窗口，改用能指定 UDID 的后台工具；没有就报缺口。
- 输入已发出后出错/超时/结果不明、页面不符、用户暂停：停下，不自动重试（`type` 后用 `wait` 核对 value）。
- 暂停：`pause` 或 `--pause-file` 文件存在时，在下一检查点停（输入前、定位/等待中、长文本每 16 字符、滑动每个点）。只有用户明确要求才 `resume`；`stop`/`start` 不清除暂停。
- Ctrl-C 第一次按暂停，第二次立即退出（`run` 退出 3，按结果未知处理）。SIGKILL/崩溃留锁用 `unlock`。

## 5. 环境与停止条件

- 参考 serve-sim 0.1.48。自动按 `SIMOPS_SERVE_SIM`、PATH、npx 缓存、Orca.app 自带（0.1.47 起、0.2.0 以下）的顺序找，不用自己找路径、每条命令带变量；都没有才报缺，脚本不下载。Orca 的文件只读使用，不改、不复制。`doctor` 只查依赖，首次先在非业务页核验输入和释放。
- 事件发出不等于输入生效；首调用超时不重发可能已执行的输入。
- 启动结果未知、helper 不健康、身份变化、锁冲突：保留记录并停，不循环重启或抢占。

## 6. 记录与安装

- 日志 `runs.jsonl` 在 `$SIMOPS_STATE_DIR`（默认 `$XDG_STATE_HOME/browser-sim-ops` 或 `~/.local/state/browser-sim-ops`），不记输入和界面内容。输出可能含敏感文字，不公开。
- 安装/卸载见 [README.md](README.md)：`./install.sh` / `./uninstall.sh`（先释放自己的资源）。Claude Code 用 `/browser-sim-ops`，Codex 用 `$browser-sim-ops`。
