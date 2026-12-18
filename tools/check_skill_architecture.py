"""Shared offline skill gate. --staged reads only Git index blobs.

配置 .skill-arch.json（schemaVersion 1）：
  entry/routes/cards/contracts/outside 同旧版；
  data     数据目录豁免：只豁免字节与表格，仍须在范围内声明；
  limits   [{"glob","soft","hard"}] 按序首个命中的卡片上限，锁阶段卡用；
  scope    这些 .md 必须被 routes/cards/contracts/outside/data 之一声明，防新增文件漏检；
  textRefs 旧阶段卡里普通文字写的 .md 路径也算引用（仍须精确解析），新卡用链接；
  external 允许的仓外引用前缀（相对仓根，如 "../ios-app-base/"），只记不验。
逻辑表：表头上一行（可隔空行）写 <!-- logic-table -->，只豁免该表行数。
钩子启用：独立克隆 git config --local core.hooksPath .githooks；
共享工作区或不改配置的库用 git -c core.hooksPath=.githooks commit。--hook-check 自查。
"""
import argparse
import fnmatch
import json
import os
from pathlib import Path
import posixpath
import re
import subprocess
from urllib.parse import unquote

LOGIC = "<!-- logic-table -->"
SEP = re.compile(r"^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$")
LINK = re.compile(r"\]\((<[^>]+>|[^)\s]+)(?:\s+\"[^\"]*\")?\)")
BARE_MD = re.compile(r"(?<![\w./\-\u4e00-\u9fff])((?:[\w.\-]+/)*[\w.\-]+\.md)\b")
CODE_MD = re.compile(r"`((?:[\w.\-\u4e00-\u9fff]+/)*[\w.\-\u4e00-\u9fff]+\.md)(?:#[^`]*)?`")


def git(*args):
    return subprocess.check_output(["git", "--no-optional-locks", *args])


def slug(text):
    text = re.sub(r"<[^>]+>", "", text).strip().lower()
    text = re.sub(r"[`*_~]", "", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    return re.sub(r"[^\w\- ]", "", text).replace(" ", "-")


def anchors_of(data):
    """GitHub 式标题锚点及原文标题（Obsidian [[x#标题]] 用原文）。"""
    out, count, fenced = set(), {}, False
    for line in data.splitlines():
        s = line.strip()
        if s.startswith(("\x60\x60\x60", "~~~")):
            fenced = not fenced
            continue
        if fenced:
            continue
        m = re.match(r"^#{1,6}\s+(.+?)\s*#*\s*$", s)
        if m:
            base = slug(m.group(1))
            n = count.get(base, 0)
            count[base] = n + 1
            out.update({base if n == 0 else f"{base}-{n}", m.group(1).strip()})
        out.update(re.findall(r"<a\s+(?:id|name)=\"([^\"]+)\"", line))
    return out


def match(path, globs):
    return any(fnmatch.fnmatchcase(path, g) for g in globs)


def check_schema(path, obj, errors):
    """C8 只核结构与锚点，不限字节：类型正确；禁额外属性时 required 必须都在 properties 里。"""
    def walk(node, where):
        if isinstance(node, dict):
            props, req = node.get("properties"), node.get("required")
            if props is not None and not isinstance(props, dict):
                errors.append(f"{path} {where}properties 不是对象")
            if req is not None:
                if not isinstance(req, list) or not all(isinstance(x, str) for x in req):
                    errors.append(f"{path} {where}required 不是字符串数组")
                elif isinstance(props, dict) and node.get("additionalProperties") is False:
                    errors.extend(f"{path} {where}required 缺属性 {k}" for k in req if k not in props)
            for k, v in node.items():
                walk(v, f"{where}{k}.")
        elif isinstance(node, list):
            for i, v in enumerate(node):
                walk(v, f"{where}{i}.")
    if "$schema" in obj:
        walk(obj, "")


def check(staged):
    errors, warnings = [], []
    index = {}
    for row in git("ls-files", "--stage", "-z").split(b"\0"):
        if row:
            meta, path = row.split(b"\t", 1)
            mode, sha, stage = meta.split()
            if stage != b"0":
                raise ValueError("存在未解决冲突")
            index[os.fsdecode(path)] = (mode, sha)
    names = set(index)
    if not staged:
        names.update(os.fsdecode(x) for x in git("ls-files", "-o", "--exclude-standard", "-z").split(b"\0") if x)

    def read(path):
        if staged:
            if path not in index:
                raise ValueError("缺失 " + path)
            mode, sha = index[path]
            if mode not in (b"100644", b"100755"):
                raise ValueError("不是普通文件 " + path)
            return git("cat-file", "blob", sha.decode()).decode()
        if Path(path).is_symlink() or not Path(path).is_file():
            raise ValueError("缺失或不是普通文件 " + path)
        return Path(path).read_bytes().decode()

    cfg = json.loads(read(".skill-arch.json"))
    if cfg["schemaVersion"] != 1 or not cfg["routes"] or not cfg["cards"]:
        raise ValueError("路由或卡片范围未定义")
    known = {"schemaVersion", "entry", "skillRoot", "routes", "cards", "contracts", "outside", "data", "limits", "scope", "external", "textRefs"}
    if set(cfg) - known:
        raise ValueError("未知配置键 " + "、".join(sorted(set(cfg) - known)))
    roots = set(cfg["routes"])
    if cfg["entry"] not in roots:
        raise ValueError("entry 不在 routes 内")
    contracts = cfg["contracts"]
    outside = set(cfg.get("outside", []))
    data_globs = cfg.get("data", [])
    limits = cfg.get("limits", [])
    external = tuple(cfg.get("external", []))
    for item in limits:
        if not (isinstance(item.get("glob"), str) and 0 < item["soft"] <= item["hard"]):
            raise ValueError("limits 需 glob 与 0<soft<=hard")
    cards = {p for p in names if match(p, cfg["cards"])} - outside
    text_ref_docs = {p for p in names if match(p, cfg.get("textRefs", []))}
    data_docs = {p for p in cards if match(p, data_globs)}
    docs = (cards | roots) - set(contracts)
    for p in sorted(roots - names):
        errors.append(p + " 路由缺失")
    for p in sorted(outside - names):
        warnings.append(p + " outside 已不存在")
    for p in sorted(n for n in names if n.endswith(".md") and match(n, cfg.get("scope", []))):
        if p not in docs and p not in contracts and p not in outside and not match(p, data_globs):
            errors.append(p + " 未声明为路由、卡片、契约、数据或 outside")

    cache = {}

    def text(p):
        if p not in cache:
            cache[p] = read(p)
        return cache[p]

    def is_dir(dest):
        return any(name.startswith(dest + "/") for name in names)

    for p, anchors in contracts.items():
        body = text(p)
        if p.endswith(".json"):
            obj = json.loads(body)
            if not isinstance(obj, dict) or not anchors or not all(k in obj for k in anchors):
                errors.append(p + " 契约字段缺失")
            elif isinstance(obj, dict):
                check_schema(p, obj, errors)
        else:
            heads = [l.strip() for l in body.splitlines() if l.lstrip().startswith("#")]
            missing = [k for k in anchors if not (any(h.startswith(k) for h in heads) if k.startswith("#") else k in body)]
            if not anchors or missing:
                errors.append(p + " 接口锚点缺失 " + "、".join(missing))
    edges, pending = {}, []
    for p in sorted(docs):
        body = text(p)
        size = len(body.encode())
        soft, hard = (4096, 4096) if p in roots else (4096, 8192)
        for item in limits if p not in roots else ():
            if fnmatch.fnmatchcase(p, item["glob"]):
                soft, hard = item["soft"], item["hard"]
                break
        if size > soft and p not in data_docs:
            (errors if size > hard else warnings).append(f"{p} {size} 字节，软线 {soft}，硬线 {hard}")
        if not body.strip():
            errors.append(p + " 空文件")
        targets = edges[p] = set()
        parent = posixpath.dirname(p)
        lines = body.splitlines()
        fenced = logic = False
        rows, start = -1, 0
        for n, line in enumerate(lines, 1):
            s = line.strip()
            if s.startswith(("\x60\x60\x60", "~~~")):
                fenced = not fenced
                continue
            if fenced:
                continue
            nxt = lines[n].strip() if n < len(lines) else ""
            if rows >= 0 and not (s and "|" in s):
                rows, logic = -1, False
            if rows < 0 and "|" in s and "|" in nxt and SEP.match(nxt):
                rows, start = 0, n  # 表头，下一行是分隔行，不计数
            elif rows >= 0 and n == start + 1:
                pass
            elif rows >= 0:
                rows += 1
                if rows == 16 and not logic and p not in data_docs:
                    errors.append(f"{p}:{start} 数据表超过 15 行（不含表头）")
            elif s == LOGIC:
                logic = True
            elif s:
                logic = False
            links = [(x, False) for x in LINK.findall(line)]
            links += [("/" + ref.split("|")[0] + ("" if "#" in ref else ".md"), True)
                      for ref in re.findall(r"\[\[([^\]]+)\]\]", line) if ref.startswith(("规则/", "功能地图/"))]
            for link, wiki in links:
                raw = unquote(link.strip("<>"))
                target, _, frag = raw.partition("#")
                if wiki and frag:
                    target += ".md"
                if re.match(r"^[a-z]+:", target):
                    continue
                resolved = posixpath.normpath(posixpath.join(parent, target)) if target else p
                if resolved.startswith("../"):
                    if not any(e and resolved.startswith(e) for e in external):
                        errors.append(f"{p}:{n} 仓外引用未在 external 声明 {resolved}")
                    continue
                dest = posixpath.normpath(posixpath.join(parent, target)).lstrip("/") if target else p
                exists = dest in names or is_dir(dest)
                if not exists or (not staged and not Path(dest).exists()):
                    errors.append(f"{p}:{n} 断链 {dest}")
                    continue
                targets.add(dest)
                if frag and dest.endswith(".md"):
                    pending.append((p, n, dest, frag))
            # 行内代码写的文件名只认精确解析到已声明卡片的路径；普通文字只在 textRefs 声明的旧阶段卡里算。
            refs = CODE_MD.findall(line)
            if p in text_ref_docs:
                refs += BARE_MD.findall(line)
            for ref in refs:
                for base in (parent, cfg["skillRoot"]):
                    cand = posixpath.normpath(posixpath.join(base, ref))
                    if cand in docs:
                        targets.add(cand)
                        break
    for p, n, dest, frag in pending:
        try:
            have = anchors_of(text(dest))
        except (ValueError, KeyError, UnicodeDecodeError):
            continue
        if frag not in have and slug(frag) not in have:
            errors.append(f"{p}:{n} 锚点不存在 {dest}#{frag}")
    seen = {cfg["entry"]}
    for _ in range(len(docs)):
        more = set().union(*(edges.get(p, set()) for p in seen)) - seen
        if not more:
            break
        seen.update(more)
    errors.extend(p + " 没有入口" for p in sorted(docs - seen - data_docs))
    return errors, warnings, len(docs)


def hook_check():
    """只读自查：钩子是否对当前仓生效，并给启用指引。"""
    items = []
    path = subprocess.run(["git", "config", "core.hooksPath"], capture_output=True, text=True).stdout.strip()
    hook = Path(".githooks/pre-commit")
    if not hook.is_file():
        items.append("缺 .githooks/pre-commit")
    elif not os.access(hook, os.X_OK):
        items.append(".githooks/pre-commit 不可执行：chmod +x .githooks/pre-commit")
    if path.rstrip("/") != ".githooks":
        items.append(f"core.hooksPath={path or '未设'}；独立克隆执行 git config --local core.hooksPath .githooks，"
                     "共享工作区或只本地的库每次用 git -c core.hooksPath=.githooks commit")
    return items


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--staged", action="store_true", help="检查待提交的文件")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--hook-check", action="store_true", help="只读自查钩子是否启用，未启用退出 1 并给指引")
    args = ap.parse_args()
    if args.hook_check:
        items = hook_check()
        out = dict(ok=not items, items=items)
        print(json.dumps(out, ensure_ascii=False) if args.json else "\n".join(items or ["钩子已启用"]))
        return int(bool(items))
    try:
        errors, warnings, count = check(args.staged)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.CalledProcessError) as exc:
        errors, warnings, count = [str(exc)], [], 0
    out = dict(ok=not errors, errors=len(errors), warnings=len(warnings), checked=count, items=errors + warnings)
    print(json.dumps(out, ensure_ascii=False) if args.json else "\n".join(out["items"] + [f"{count} 张卡，{len(errors)} 错误，{len(warnings)} 警告"]))
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
