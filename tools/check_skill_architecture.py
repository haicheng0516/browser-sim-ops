"""Shared offline skill gate. --staged reads only Git index blobs."""
import argparse
import fnmatch
import json
import os
from pathlib import Path
import posixpath
import re
import subprocess
from urllib.parse import unquote


def git(*args):
    return subprocess.check_output(["git", "--no-optional-locks", *args])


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
    roots = set(cfg["routes"])
    contracts = cfg["contracts"]
    cards = {p for p in names if any(fnmatch.fnmatchcase(p, glob) for glob in cfg["cards"])}
    cards -= set(cfg.get("outside", []))
    docs = (cards | roots) - set(contracts)
    for p, anchors in contracts.items():
        data = read(p)
        if p.endswith(".json"):
            obj = json.loads(data)
            if not isinstance(obj, dict) or not all(k in obj for k in anchors):
                errors.append(p + " 契约字段缺失")
        elif not anchors or not all(k in data for k in anchors):
            errors.append(p + " 接口锚点缺失")
    edges = {}
    for p in sorted(docs):
        data = read(p)
        size = len(data.encode())
        soft, hard = (4096, 4096) if p in roots else (4096, 8192)
        if p.startswith("规则/模块/") and p not in roots:
            soft, hard = 8192, 12288
        if size > soft:
            (errors if size > hard else warnings).append(f"{p} {size} 字节，软线 {soft}，硬线 {hard}")
        if not data.strip():
            errors.append(p + " 空文件")
        targets = edges[p] = set()
        parent = posixpath.dirname(p)
        table = 0
        logic = fenced = False
        for n, line in enumerate(data.splitlines(), 1):
            s = line.strip()
            if s.startswith(("\x60\x60\x60", "~~~")):
                fenced = not fenced
                continue
            if fenced:
                continue
            if s.count("|") >= 2 and (s.startswith("|") or s.endswith("|")):
                table += 1
                if table == 16 and not logic:
                    errors.append(f"{p}:{n} 数据表超过 15 行")
            else:
                table = 0
                logic = s == "<!-- logic-table -->"
            links = re.findall(r"\]\((<[^>]+>|[^)\s]+)(?:\s+\"[^\"]*\")?\)", line)
            links += ["/" + ref.split("|")[0].split("#")[0] + ".md"
                      for ref in re.findall(r"\[\[([^\]]+)\]\]", line) if ref.startswith(("规则/", "功能地图/"))]
            for link in links:
                target = unquote(link.strip("<>").split("#")[0])
                if not target or re.match(r"^[a-z]+:", target):
                    continue
                dest = posixpath.normpath(posixpath.join(parent, target)).lstrip("/")
                exists = dest in names or any(name.startswith(dest + "/") for name in names)
                if not exists or (not staged and not Path(dest).exists()):
                    errors.append(f"{p}:{n} 断链 {dest}")
                targets.add(dest)
            # Older stage cards name files in plain text or inline code.
            for ref in re.findall(r"(?<![\w./-])(?:[\w.-]+/)*[\w.-]+\.md\b", line):
                targets.add(posixpath.normpath(posixpath.join(parent, ref)))
                targets.add(posixpath.normpath(posixpath.join(cfg["skillRoot"], ref)))
    seen = {cfg["entry"]}
    for _ in range(len(docs)):
        more = set().union(*(edges.get(p, set()) for p in seen)) - seen
        if not more:
            break
        seen.update(more)
    errors.extend(p + " 没有入口" for p in sorted(docs - seen))
    return errors, warnings, len(docs)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--staged", action="store_true", help="检查待提交的文件")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    try:
        errors, warnings, count = check(args.staged)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as exc:
        errors, warnings, count = [str(exc)], [], 0
    out = dict(ok=not errors, errors=len(errors), warnings=len(warnings), checked=count, items=errors + warnings)
    print(json.dumps(out, ensure_ascii=False) if args.json else "\n".join(out["items"] + [f"{count} 张卡，{len(errors)} 错误，{len(warnings)} 警告"]))
    return int(bool(errors))


if __name__ == "__main__":
    raise SystemExit(main())
