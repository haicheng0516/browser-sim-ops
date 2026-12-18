# 模拟器：执行计划

[← 返回速查 SKILL.md](../SKILL.md)。下文 `$S` = `<本技能目录>/scripts/simops.mjs`；参数全表 `node "$S" <命令> --help`。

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
