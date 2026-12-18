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

先查会话实际有哪些工具。模拟器依赖每会话查一次：`S="<本技能目录>/scripts/simops.mjs"; node "$S" doctor --udid <UDID>`（字段见 [sim-recover](references/sim-recover.md)）。

<!-- logic-table -->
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

## 3. 模拟器（速查，细则按需读）

- 3.1 三类界面：serve-sim 预览页的 DOM 不是 App DOM，不能用它点 App；App 原生控件和 WebView 用 `simops` 按 id/label，WebView 不在无障碍树里才截图+坐标。
- 参数用 `node "$S" --help`、`node "$S" <命令> --help` 查，不凭记忆写。
- 流程：`hold`/`start` 登记 → `ax` 读一次 → 写 1–20 步计划 → `check` → `run` → 收尾 `release`（hold 过）或 `stop`（只 start 过）。
- `SIM_BUSY`（退出 4）不抢占；`unknown`（退出 3）只核验不重发；`paused`（退出 5）只有用户要求才 `resume`。
- 只在后台用：不 `open -a Simulator`、不新建设备。

| 要做的事 | 读 |
|---|---|
| 3.2 登记、重入、派发变量、`guard` | [sim-lease](references/sim-lease.md) |
| 3.2 被占用、收回、`unlock`、收尾 | [sim-busy](references/sim-busy.md) |
| 3.3 执行计划 JSON、动作、定位、`commit` | [sim-plan](references/sim-plan.md) |
| 3.4 读 `run` 结果、status 与退出码 | [sim-result](references/sim-result.md) |
| 3.5 界面读不到；4 合并与停止；5 环境 | [sim-recover](references/sim-recover.md) |

## 6. 记录与安装

- 日志 `runs.jsonl` 在 `$SIMOPS_STATE_DIR`（默认 `$XDG_STATE_HOME/browser-sim-ops` 或 `~/.local/state/browser-sim-ops`），不记输入和界面内容。输出可能含敏感文字，不公开。
- 安装/卸载见 [README.md](README.md)：`./install.sh` / `./uninstall.sh`（先释放自己的资源）。Claude Code 用 `/browser-sim-ops`，Codex 用 `$browser-sim-ops`。
