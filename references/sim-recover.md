# 模拟器：界面读不到、合并与停止、环境

[← 返回速查 SKILL.md](../SKILL.md)。下文 `$S` = `<本技能目录>/scripts/simops.mjs`；参数全表 `node "$S" <命令> --help`。

## doctor 输出字段

顶层：`node`、`xcode`、`booted`、`serve_sim`、`ready`；`device` 下（带 `--udid` 才有）：`helper`（absent/healthy/unhealthy）、`ax`（readable/no_valid_screen/unreadable）、`lease`、`paused`。`client_view` 固定 `unknown`。`serve_sim` 写明用的是哪份：`from`（`SIMOPS_SERVE_SIM`、`PATH`、`npx-cache@版本`、`orca@版本`）和 `path`；都没有时是 null，`serve_sim_missing` 给出装法。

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
