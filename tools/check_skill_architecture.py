"""Skill 与底座切片的统一仓内门禁（按仓根 .skill-arch.json 声明的范围检查）。底座与四工作流、知识库共用本脚本。

两种配置（自动识别，含 tasks 的为底座配置）：
  五仓配置：entry/routes/cards/contracts/outside/data/limits/scope/external/textRefs，与五仓旧版同义；
    另可写 sizeExempt（只免字节，不免表格）、refRoots（行内代码路径另按这些目录解析）、
    refAliases（如 {"$T/": "tools/"}，行内代码 `$T/x.md` 按仓根相对 tools/x.md 解析）；
    outside 可写通配（如 "kit/*"），只记不查。
  底座配置：limits、logicTableMarker、guideDir、routes、contracts、tasks，另加 docs（五仓配置格式）核全仓说明文档。

检查项：
  路由（tools/README.md、GENERATOR.md 与 _dev/tasks 的 index.md、NN-index.md）UTF-8 不超过 routeMaxBytes；
  其余任务切片软上限 sliceSoftBytes 只警告，硬上限 sliceHardBytes 拦截；
  路由内链不断、任务切片无孤儿（都能从 index.md 顺链接走到）、模块号只认 00～15；
  Markdown 里超过 dataTableMaxRows 行的表格一律当纯数据表拦截，表头上一行写 <!-- logic-table --> 的逻辑表豁免；
  C8/C10 跨层契约文件豁免字节红线，只核 Schema（JSON 键和类型、schemaVersion）与锚点（标题行）；
  docs：声明范围内每份说明的字节、长表、断链、标题锚点、仓外链接，并从入口顺链接和行内代码路径追孤儿；
  工程模式另核 ASSEMBLY.json schemaVersion=2 及 tasks.entry、tasks.modules；_dev/tasks 只收 *.md，
  外加根下装配受管的 .gitignore（普通文件，内容精确为 "*\n"），其余文件、软链接一律拦截。

用法：
  python3 tools/check_skill_architecture.py [--json]              仓库模式：路由 + 契约 + docs + 按矩阵调用 assemble.render_tasks(cfg)
  python3 tools/check_skill_architecture.py --staged [--json]     只查 Git 暂存区（五仓钩子用 python3 -c 传入本脚本）
  python3 tools/check_skill_architecture.py --project 工程目录 [--json]   工程模式：核 _dev/tasks/*.md 与 ASSEMBLY.json
  python3 tools/check_skill_architecture.py --hook-check [--json] 只读自查当前仓是否启用 .githooks
  python3 tools/check_skill_architecture.py --selftest            用临时夹具跑正反例

render_tasks 不存在、出错或返回格式不对都算不通过，不跳过。
退出码：0 通过（可带警告）；1 有拦截项或钩子未启用；2 用法或 .skill-arch.json 配置错误。
"""
import argparse
import fnmatch
import importlib.util
import json
import os
import posixpath
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote

# 五仓钩子以 python3 -c 传入脚本，没有 __file__，此时以当前目录（仓根）为准。
ROOT = Path(__file__).resolve().parents[1] if "__file__" in globals() else Path.cwd()
CONFIG_NAME = ".skill-arch.json"
LINK = re.compile(r"!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$")
MODULE_INDEX = re.compile(r"^(\d+)-index\.md$")
MODULE_NO = re.compile(r"^(0\d|1[0-5])$")
# 甲路装配必写、登记进 tasks.files 的受管文件：只认 _dev/tasks 根下这一份普通文件且内容精确为 "*\n"。
MANAGED_GITIGNORE = ".gitignore"
MANAGED_GITIGNORE_BYTES = b"*\n"
TYPES = {"str": str, "int": int, "list": list, "dict": dict, "bool": bool}


class ConfigError(Exception):
    pass


class Report:
    def __init__(self):
        self.items = []

    def add(self, level, where, code, msg):
        self.items.append({"level": level, "where": where, "code": code, "msg": msg})

    def error(self, where, code, msg):
        self.add("error", where, code, msg)

    def warn(self, where, code, msg):
        self.add("warn", where, code, msg)

    def info(self, where, code, msg):
        self.add("info", where, code, msg)

    def count(self, level):
        return sum(1 for i in self.items if i["level"] == level)

    def codes(self, level="error"):
        return {i["code"] for i in self.items if i["level"] == level}


# ---------- 文档图（五仓同一套规则；底座 docs 块也走这里） ----------

DOC_KEYS = {"schemaVersion", "entry", "skillRoot", "routes", "cards", "contracts", "outside", "data", "limits",
            "scope", "external", "textRefs", "sizeExempt", "refRoots", "refAliases"}
LOGIC = "<!-- logic-table -->"
SEP = re.compile(r"^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$")
DOC_LINK = re.compile(r"\]\((<[^>]+>|[^)\s]+)(?:\s+\"[^\"]*\")?\)")
BARE_MD = re.compile(r"(?<![\w./\-\u4e00-\u9fff])((?:[\w.\-]+/)*[\w.\-]+\.md)\b")
CODE_MD = re.compile(r"`((?:\$\w+/)?(?:[\w.\-\u4e00-\u9fff]+/)*[\w.\-\u4e00-\u9fff]+\.md)(?:#[^`]*)?`")
ALIAS = re.compile(r"^(\$\w+/)(.*)$")


def git(root, *args):
    return subprocess.check_output(["git", "--no-optional-locks", "-C", str(root), *args])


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


class Tree:
    """仓内文件清单与读取：staged 读 Git 暂存区；仓根是 Git 工作树时取已跟踪加未忽略的新文件；
    其他目录（如底座钩子检出的暂存区副本）按磁盘遍历，跳过 .git。"""

    def __init__(self, root, staged=False):
        self.root, self.staged, self.index = Path(root), staged, {}
        if staged:
            for row in git(root, "ls-files", "--stage", "-z").split(b"\0"):
                if row:
                    meta, path = row.split(b"\t", 1)
                    mode, sha, stage = meta.split()
                    if stage != b"0":
                        raise ValueError("存在未解决冲突")
                    self.index[os.fsdecode(path)] = (mode, sha)
            self.names = set(self.index)
        elif self.is_toplevel():
            out = git(root, "ls-files", "-z") + b"\0" + git(root, "ls-files", "-o", "--exclude-standard", "-z")
            self.names = {os.fsdecode(x) for x in out.split(b"\0") if x}
        else:
            self.names = set()
            for here, dirs, files in os.walk(self.root):
                dirs[:] = [d for d in dirs if d != ".git"]
                rel = Path(here).relative_to(self.root).as_posix()
                self.names.update(f if rel == "." else f"{rel}/{f}" for f in files)
        self.dirs = set()
        for name in self.names:
            d = posixpath.dirname(name)
            while d and d not in self.dirs:
                self.dirs.add(d)
                d = posixpath.dirname(d)

    def is_toplevel(self):
        r = subprocess.run(["git", "--no-optional-locks", "-C", str(self.root), "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True)
        return r.returncode == 0 and Path(r.stdout.strip()).resolve() == self.root.resolve()

    def read(self, path):
        if self.staged:
            if path not in self.index:
                raise ValueError("缺失 " + path)
            mode, sha = self.index[path]
            if mode not in (b"100644", b"100755"):
                raise ValueError("不是普通文件 " + path)
            return git(self.root, "cat-file", "blob", sha.decode()).decode()
        p = self.root / path
        if p.is_symlink() or not p.is_file():
            raise ValueError("缺失或不是普通文件 " + path)
        return p.read_bytes().decode()

    def exists(self, path):
        if path not in self.names and path not in self.dirs:
            return False
        return self.staged or (self.root / path).exists()


def check_docs(tree, cfg):
    """按五仓配置核文档图。返回 (errors, warnings, 卡数)，每项为 (code, 文字)。配置不合法抛 ValueError。"""
    errors, warnings = [], []
    names = tree.names
    if not isinstance(cfg, dict) or cfg.get("schemaVersion") != 1 or not cfg.get("routes") or not cfg.get("cards"):
        raise ValueError("路由或卡片范围未定义")
    if set(cfg) - DOC_KEYS:
        raise ValueError("未知配置键 " + "、".join(sorted(set(cfg) - DOC_KEYS)))
    roots = set(cfg["routes"])
    if cfg["entry"] not in roots:
        raise ValueError("entry 不在 routes 内")
    contracts = cfg["contracts"]
    outside = list(cfg.get("outside", []))
    data_globs = cfg.get("data", [])
    size_free = cfg.get("sizeExempt", [])
    limits = cfg.get("limits", [])
    external = tuple(cfg.get("external", []))
    ref_roots = cfg.get("refRoots", [])
    aliases = cfg.get("refAliases", {})
    for item in limits:
        if not (isinstance(item.get("glob"), str) and 0 < item["soft"] <= item["hard"]):
            raise ValueError("limits 需 glob 与 0<soft<=hard")
    if not isinstance(aliases, dict) or not all(ALIAS.match(k) and k.endswith("/") and isinstance(v, str)
                                                and (not v or v.endswith("/")) for k, v in aliases.items()):
        raise ValueError("refAliases 需写成 {\"$名/\": \"仓内目录/\"}")
    if not isinstance(ref_roots, list) or not all(isinstance(r, str) and r.endswith("/") for r in ref_roots):
        raise ValueError("refRoots 需为以 / 结尾的目录数组")
    cards = {p for p in names if match(p, cfg["cards"]) and not match(p, outside)}
    text_ref_docs = {p for p in names if match(p, cfg.get("textRefs", []))}
    data_docs = {p for p in cards if match(p, data_globs)}
    docs = (cards | roots) - set(contracts)
    for p in sorted(roots - names):
        errors.append(("route-missing", p + " 路由缺失"))
    for g in outside:
        if not any(fnmatch.fnmatchcase(n, g) for n in names):
            warnings.append(("outside-gone", g + " outside 已不存在"))
    for p in sorted(n for n in names if n.endswith(".md") and match(n, cfg.get("scope", []))):
        if p not in docs and p not in contracts and not match(p, outside) and not match(p, data_globs):
            errors.append(("undeclared", p + " 未声明为路由、卡片、契约、数据或 outside"))

    cache = {}

    def text(p):
        if p not in cache:
            cache[p] = tree.read(p)
        return cache[p]

    for p, anchors in contracts.items():
        body = text(p)
        if p.endswith(".json"):
            obj = json.loads(body)
            if not isinstance(obj, dict) or not anchors or not all(k in obj for k in anchors):
                errors.append(("contract", p + " 契约字段缺失"))
            elif isinstance(obj, dict):
                found = []
                check_schema(p, obj, found)
                errors.extend(("contract", x) for x in found)
        else:
            heads = [l.strip() for l in body.splitlines() if l.lstrip().startswith("#")]
            missing = [k for k in anchors if not (any(h.startswith(k) for h in heads) if k.startswith("#") else k in body)]
            if not anchors or missing:
                errors.append(("contract", p + " 接口锚点缺失 " + "、".join(missing)))
    edges, pending = {}, []
    for p in sorted(docs & names):
        body = text(p)
        size = len(body.encode())
        soft, hard = (4096, 4096) if p in roots else (4096, 8192)
        for item in limits if p not in roots else ():
            if fnmatch.fnmatchcase(p, item["glob"]):
                soft, hard = item["soft"], item["hard"]
                break
        if size > soft and p not in data_docs and not match(p, size_free):
            (errors if size > hard else warnings).append(("size", f"{p} {size} 字节，软线 {soft}，硬线 {hard}"))
        if not body.strip():
            errors.append(("empty", p + " 空文件"))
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
                    errors.append(("data-table", f"{p}:{start} 数据表超过 15 行（不含表头）"))
            elif s == LOGIC:
                logic = True
            elif s:
                logic = False
            links = [(x, False) for x in DOC_LINK.findall(line)]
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
                        errors.append(("external", f"{p}:{n} 仓外引用未在 external 声明 {resolved}"))
                    continue
                dest = posixpath.normpath(posixpath.join(parent, target)).lstrip("/") if target else p
                if not tree.exists(dest):
                    errors.append(("broken-link", f"{p}:{n} 断链 {dest}"))
                    continue
                targets.add(dest)
                if frag and dest.endswith(".md"):
                    pending.append((p, n, dest, frag))
            # 行内代码写的文件名只认精确解析到已声明卡片的路径；普通文字只在 textRefs 声明的旧阶段卡里算。
            refs = CODE_MD.findall(line)
            if p in text_ref_docs:
                refs += BARE_MD.findall(line)
            for ref in refs:
                alias = ALIAS.match(ref)
                if alias:
                    if alias.group(1) not in aliases:
                        continue
                    bases, ref = ("",), aliases[alias.group(1)] + alias.group(2)
                else:
                    bases = (parent, cfg["skillRoot"], *ref_roots)
                for base in bases:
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
            errors.append(("anchor", f"{p}:{n} 锚点不存在 {dest}#{frag}"))
    seen = {cfg["entry"]}
    for _ in range(len(docs)):
        more = set().union(*(edges.get(p, set()) for p in seen)) - seen
        if not more:
            break
        seen.update(more)
    errors.extend(("orphan", p + " 没有入口") for p in sorted(docs - seen - data_docs))
    return errors, warnings, len(docs)


def base_docs_config(conf):
    """底座 docs 块：没写 contracts 时沿用顶层 markdown 契约（只核锚点，豁免字节与表格）。"""
    docs = dict(conf["docs"])
    docs.setdefault("schemaVersion", 1)
    docs.setdefault("contracts", {c["path"]: c["anchors"] for c in conf["contracts"] if c["kind"] == "markdown"})
    return docs


def check_doc_tree(root, conf, report):
    try:
        errors, warnings, count = check_docs(Tree(root), base_docs_config(conf))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.CalledProcessError) as exc:
        report.error("docs", "doc-config", str(exc))
        return
    for level, items in (("error", errors), ("warn", warnings)):
        for code, msg in items:
            report.add(level, "docs", "doc-" + code, msg)
    report.info("docs", "doc-count", f"说明文档 {count} 份")


def hook_check(root):
    """只读自查：当前仓的 pre-commit 是否实际指向 .githooks/pre-commit。返回问题列表。"""
    items = []
    hook = root / ".githooks/pre-commit"
    if not hook.is_file() or hook.is_symlink():
        items.append("缺 .githooks/pre-commit（须为普通文件）")
    elif not os.access(hook, os.X_OK):
        items.append(".githooks/pre-commit 不可执行：chmod +x .githooks/pre-commit")
    current = subprocess.run(["git", "-C", str(root), "rev-parse", "--git-path", "hooks/pre-commit"],
                             capture_output=True, text=True)
    path = subprocess.run(["git", "-C", str(root), "config", "core.hooksPath"], capture_output=True, text=True).stdout.strip()
    if current.returncode or (root / current.stdout.strip()).resolve() != hook.resolve():
        guide = " 详见 tools/architecture.md" if (root / "tools/architecture.md").is_file() else ""
        items.append(f"core.hooksPath={path or '未设'}；独立克隆执行 git config --local core.hooksPath .githooks，"
                     f"共享工作区或只本地的库每次用 git -c core.hooksPath=.githooks commit。{guide}".rstrip())
    return items


# ---------- 配置 ----------

def load_config(path):
    try:
        conf = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ConfigError(f"读不到 {path}：{exc}") from None
    if not isinstance(conf, dict) or conf.get("schemaVersion") != 1:
        raise ConfigError("schemaVersion 必须为 1")
    limits = conf.get("limits")
    keys = ("routeMaxBytes", "sliceSoftBytes", "sliceHardBytes", "dataTableMaxRows")
    if not isinstance(limits, dict) or not all(type(limits.get(k)) is int and limits[k] > 0 for k in keys):
        raise ConfigError("limits 需要正整数 " + "、".join(keys))
    if limits["sliceSoftBytes"] > limits["sliceHardBytes"]:
        raise ConfigError("sliceSoftBytes 不能大于 sliceHardBytes")
    if not isinstance(conf.get("logicTableMarker"), str) or not conf["logicTableMarker"].strip():
        raise ConfigError("logicTableMarker 必须为非空字符串")
    if not isinstance(conf.get("routes"), list) or not all(isinstance(r, str) and r for r in conf["routes"]):
        raise ConfigError("routes 必须为路径数组")
    contracts = conf.get("contracts")
    if not isinstance(contracts, list):
        raise ConfigError("contracts 必须为数组")
    for c in contracts:
        if not isinstance(c, dict) or not isinstance(c.get("path"), str) or c.get("kind") not in ("json", "markdown"):
            raise ConfigError(f"契约项需要 path 和 kind(json|markdown)：{c!r}")
        if c["kind"] == "json":
            req = c.get("requiredKeys", {})
            if not isinstance(req, dict) or not all(t in TYPES for t in req.values()):
                raise ConfigError(f"{c['path']} requiredKeys 类型只认 {sorted(TYPES)}")
            if not req and "schemaVersion" not in c:
                raise ConfigError(f"{c['path']} 至少要声明 requiredKeys 或 schemaVersion")
        elif not isinstance(c.get("anchors"), list) or not c["anchors"] or not all(isinstance(a, str) and a for a in c["anchors"]):
            raise ConfigError(f"{c['path']} 必须声明非空 anchors")
    if "docs" in conf and not isinstance(conf["docs"], dict):
        raise ConfigError("docs 必须为对象（五仓配置格式）")
    tasks = conf.get("tasks")
    if not isinstance(tasks, dict):
        raise ConfigError("tasks 必须为对象")
    for key in ("renderer", "entry", "routePattern"):
        if not isinstance(tasks.get(key), str) or not tasks[key]:
            raise ConfigError(f"tasks.{key} 必须为非空字符串")
    if ":" not in tasks["renderer"]:
        raise ConfigError("tasks.renderer 写成 路径:函数名")
    try:
        tasks["_route"] = re.compile(tasks["routePattern"])
    except re.error as exc:
        raise ConfigError(f"tasks.routePattern 不是合法正则：{exc}") from None
    if not tasks["_route"].match(tasks["entry"]):
        raise ConfigError("tasks.entry 必须匹配 routePattern")
    if type(tasks.get("assemblySchemaVersion")) is not int:
        raise ConfigError("tasks.assemblySchemaVersion 必须为整数")
    matrix = tasks.get("matrix")
    if not isinstance(matrix, list) or not matrix:
        raise ConfigError("tasks.matrix 至少一组组合，门禁不允许空矩阵")
    for cfg in matrix:
        if not isinstance(cfg, dict) or not all(isinstance(cfg.get(k), str) for k in ("country", "form", "mode", "edition")):
            raise ConfigError(f"矩阵组合缺 country/form/mode/edition：{cfg!r}")
        caps = cfg.get("capabilities")
        if caps != "all" and not (isinstance(caps, list) and all(isinstance(c, str) for c in caps)):
            raise ConfigError(f"capabilities 只能是 \"all\" 或字符串数组：{cfg!r}")
    return conf


# ---------- Markdown 通用检查 ----------

def decode(where, data, report):
    if isinstance(data, str):
        try:
            data.encode("utf-8")
        except UnicodeEncodeError:
            report.error(where, "encoding", "含无法编码为 UTF-8 的字符")
            return None, 0
        return data, len(data.encode("utf-8"))
    try:
        return data.decode("utf-8"), len(data)
    except UnicodeDecodeError:
        report.error(where, "encoding", "不是合法 UTF-8")
        return None, len(data)


def check_tables(where, text, conf, report):
    """超过上限的表格当纯数据表拦截；表头上一个非空行是 logic-table 标记的豁免。"""
    marker = conf["logicTableMarker"].strip()
    limit = conf["limits"]["dataTableMaxRows"]
    lines = text.splitlines()
    fence = False
    i = 0
    while i < len(lines):
        line = lines[i].strip()
        if line.startswith("```") or line.startswith("~~~"):
            fence = not fence
            i += 1
            continue
        if fence or "|" not in line or i + 1 >= len(lines) or not TABLE_SEP.match(lines[i + 1]):
            i += 1
            continue
        j = i + 2
        while j < len(lines) and "|" in lines[j] and not lines[j].strip().startswith(("```", "~~~")):
            j += 1
        rows = j - i - 2
        prev = next((lines[k].strip() for k in range(i - 1, -1, -1) if lines[k].strip()), "")
        if rows > limit:
            if prev == marker:
                report.info(f"{where}:{i + 1}", "logic-table", f"逻辑表 {rows} 行，按标记豁免")
            else:
                report.error(f"{where}:{i + 1}", "data-table",
                             f"表格 {rows} 行超过 {limit} 行，纯数据请移进 spec/data/*.json；确为逻辑决策表在表头上一行加 {marker}")
        i = j


def local_links(text):
    """返回 Markdown 链接里的本地目标（去掉 #锚点，跳过网址、mailto 和纯锚点）。"""
    out = []
    fence = False
    for line in text.splitlines():
        if line.strip().startswith(("```", "~~~")):
            fence = not fence
            continue
        if fence:
            continue
        for target in LINK.findall(line):
            if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target):
                continue
            target = target.split("#", 1)[0].split("?", 1)[0]
            if target:
                out.append(target)
    return out


# ---------- 任务切片 ----------

def check_tasks(label, files, conf, report):
    """files：文件名 → Markdown（str 或 bytes）。label 用来标明是哪个组合或哪个工程。"""
    tasks, limits = conf["tasks"], conf["limits"]
    route = tasks["_route"]
    if not isinstance(files, dict) or not files:
        report.error(label, "tasks-empty", "没有任何任务切片")
        return
    texts = {}
    for name, data in sorted(files.items()):
        where = f"{label}/{name}"
        if not isinstance(name, str) or name.startswith("/") or ".." in name.split("/") or not name.endswith(".md"):
            report.error(where, "bad-name", "文件名必须是 _dev/tasks 下的相对 *.md 路径")
            continue
        if not isinstance(data, (str, bytes)):
            report.error(where, "bad-content", f"内容必须为 Markdown 字符串，实际 {type(data).__name__}")
            continue
        text, size = decode(where, data, report)
        if text is None:
            continue
        texts[name] = text
        base = posixpath.basename(name)
        m = MODULE_INDEX.match(base)
        if m and not MODULE_NO.match(m.group(1)):
            report.error(where, "module-no", f"模块号 {m.group(1)} 不在 00～15")
        if route.match(name):
            if size > limits["routeMaxBytes"]:
                report.error(where, "route-size", f"路由 {size} 字节，超过 {limits['routeMaxBytes']}")
        elif size > limits["sliceHardBytes"]:
            report.error(where, "slice-hard", f"切片 {size} 字节，超过硬上限 {limits['sliceHardBytes']}")
        elif size > limits["sliceSoftBytes"]:
            report.warn(where, "slice-soft", f"切片 {size} 字节，超过软上限 {limits['sliceSoftBytes']}")
        check_tables(where, text, conf, report)
    entry = tasks["entry"]
    if entry not in texts:
        report.error(f"{label}/{entry}", "no-entry", "缺入口路由")
        return
    graph = {}
    for name, text in texts.items():
        here = posixpath.dirname(name)
        targets = set()
        for link in local_links(text):
            if link.startswith("/"):
                continue
            target = posixpath.normpath(posixpath.join(here, link))
            if target.startswith("../") or target == "..":
                continue    # 指向 _dev/tasks 以外（如底座 spec），不归本门禁
            if target not in files:
                report.error(f"{label}/{name}", "broken-link", f"链接 {link} 指向不存在的切片")
            else:
                targets.add(target)
        graph[name] = targets
    seen, stack = {entry}, [entry]
    while stack:
        for nxt in graph.get(stack.pop(), ()):
            if nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    for name in sorted(set(texts) - seen):
        report.error(f"{label}/{name}", "orphan", f"从 {entry} 顺链接走不到，是孤儿切片")
    for name in sorted(texts):
        if route.match(name) and name != entry and not graph[name]:
            report.error(f"{label}/{name}", "route-dead", "模块路由没有链到任何切片")


def module_list(modules, where, report):
    if isinstance(modules, dict):
        keys, values = list(modules), modules
    elif isinstance(modules, list):
        keys, values = modules, {}
    else:
        report.error(where, "assembly-modules", "tasks.modules 必须为模块号数组或以模块号为键的对象")
        return None, {}
    bad = [k for k in keys if not isinstance(k, str) or not MODULE_NO.match(k)]
    if bad:
        report.error(where, "module-no", f"tasks.modules 含非法模块号 {bad}（只认 00～15 两位字符串）")
    if len(set(map(str, keys))) != len(keys):
        report.error(where, "assembly-modules", "tasks.modules 模块号重复")
    return [k for k in keys if isinstance(k, str) and MODULE_NO.match(k)], values


def check_project(project, conf, report):
    project = Path(project)
    tasks_dir = project / "_dev" / "tasks"
    label = f"{project.name}/_dev/tasks"
    files = {}
    if not tasks_dir.is_dir():
        report.error(label, "tasks-missing", "工程没有 _dev/tasks 目录")
    else:
        for path in sorted(tasks_dir.rglob("*")):
            rel = path.relative_to(tasks_dir).as_posix()
            if path.is_symlink():
                report.error(f"{label}/{rel}", "symlink", "任务目录不允许软链接")
            elif path.is_file():
                if rel == MANAGED_GITIGNORE:
                    if path.read_bytes() != MANAGED_GITIGNORE_BYTES:
                        report.error(f"{label}/{rel}", "bad-gitignore", "装配受管 .gitignore 内容只能是 \"*\\n\"")
                elif path.suffix != ".md":
                    report.error(f"{label}/{rel}", "bad-name", "任务目录只放 *.md")
                else:
                    files[rel] = path.read_bytes()
        check_tasks(label, files, conf, report)
    where = f"{project.name}/ASSEMBLY.json"
    try:
        data = json.loads((project / "ASSEMBLY.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        report.error(where, "assembly", f"读不到或不是 JSON：{exc}")
        return
    want = conf["tasks"]["assemblySchemaVersion"]
    if type(data.get("schemaVersion")) is not int or data["schemaVersion"] != want:
        report.error(where, "assembly-version", f"schemaVersion 应为 {want}，实际 {data.get('schemaVersion')!r}")
    for key in ("country", "form", "mode", "edition", "capabilities"):
        if key not in data:
            report.error(where, "assembly-compat", f"缺现役兼容字段 {key}（recordOf 要读）")
    block = data.get("tasks")
    if not isinstance(block, dict):
        report.error(where, "assembly-tasks", "缺 tasks 对象")
        return
    entry = block.get("entry")
    entry_name = entry[len("_dev/tasks/"):] if isinstance(entry, str) and entry.startswith("_dev/tasks/") else entry
    if not isinstance(entry_name, str) or entry_name != conf["tasks"]["entry"]:
        report.error(where, "assembly-entry", f"tasks.entry 应指向 {conf['tasks']['entry']}，实际 {entry!r}")
    elif entry_name not in files:
        report.error(where, "assembly-entry", f"tasks.entry {entry!r} 文件不存在")
    mods, values = module_list(block.get("modules"), where, report)
    if mods is None:
        return
    on_disk = {MODULE_INDEX.match(posixpath.basename(n)).group(1) for n in files
               if MODULE_INDEX.match(posixpath.basename(n))}
    for no in sorted(set(mods) - on_disk):
        report.error(where, "assembly-modules", f"tasks.modules 列了 {no}，但没有 {no}-index.md")
    for no in sorted(on_disk - set(mods)):
        report.error(where, "assembly-modules", f"有 {no}-index.md，但 tasks.modules 没登记")
    for no, val in values.items():
        names = [val] if isinstance(val, str) else val if isinstance(val, list) else None
        if names is None or not all(isinstance(n, str) for n in names):
            continue
        for n in names:
            n = n[len("_dev/tasks/"):] if n.startswith("_dev/tasks/") else n
            if n not in files:
                report.error(where, "assembly-modules", f"tasks.modules.{no} 指向不存在的 {n}")


# ---------- 仓库模式 ----------

def check_routes(root, conf, report):
    if "guideDir" in conf:
        folder = root / conf["guideDir"]
        entry = root / "GENERATOR.md"
        refs = set(re.findall(r"`guide/([a-z0-9_-]+\.md)`", entry.read_text(encoding="utf-8"))) if entry.is_file() else set()
        actual = {p.name for p in folder.glob("*.md")}
        if not refs or refs != actual:
            report.error("GENERATOR.md", "guide-links", f"子卡缺失或孤立 {sorted(refs ^ actual)}")
        for name in sorted(actual):
            path = folder / name
            text, size = decode(name, path.read_bytes(), report)
            if not text or path.is_symlink() or size > conf["limits"]["sliceHardBytes"]:
                report.error(name, "guide-invalid", f"子卡内容或大小异常 {size}")
            elif size > conf["limits"]["sliceSoftBytes"]:
                report.warn(name, "slice-soft", f"子卡过长 {size}")
            if text:
                check_tables(name, text, conf, report)
                for target in local_links(text):
                    if not (folder / target).is_file():
                        report.error(name, "broken-link", target)
    exempt = {c["path"] for c in conf["contracts"]}
    for rel in conf["routes"]:
        if rel in exempt:
            continue
        path = root / rel
        if not path.is_file():
            report.error(rel, "route-missing", "声明的路由文件不存在")
            continue
        text, size = decode(rel, path.read_bytes(), report)
        if text is None:
            continue
        if size > conf["limits"]["routeMaxBytes"]:
            report.error(rel, "route-size", f"路由 {size} 字节，超过 {conf['limits']['routeMaxBytes']}")
        check_tables(rel, text, conf, report)
        for link in local_links(text):
            target = (path.parent / link) if not link.startswith("/") else root / link.lstrip("/")
            if not target.exists():
                report.error(rel, "broken-link", f"链接 {link} 指向不存在的文件")


def check_contracts(root, conf, report):
    for c in conf["contracts"]:
        rel = c["path"]
        where = f"{rel}（{c.get('rule', 'C8')} 契约）"
        path = root / rel
        if not path.is_file():
            report.error(where, "contract-missing", "契约文件不存在")
            continue
        text, size = decode(where, path.read_bytes(), report)
        if text is None:
            continue
        report.info(where, "contract-exempt", f"{size} 字节，按跨层契约豁免字节红线，只核 Schema 与锚点")
        if c["kind"] == "json":
            try:
                data = json.loads(text)
            except ValueError as exc:
                report.error(where, "contract-schema", f"不是合法 JSON：{exc}")
                continue
            if not isinstance(data, dict):
                report.error(where, "contract-schema", "顶层必须是对象")
                continue
            if "schemaVersion" in c and (type(data.get("schemaVersion")) is not int
                                         or data["schemaVersion"] != c["schemaVersion"]):
                report.error(where, "contract-schema",
                             f"schemaVersion 应为 {c['schemaVersion']}，实际 {data.get('schemaVersion')!r}")
            for key, typ in c.get("requiredKeys", {}).items():
                val = data.get(key)
                if key not in data:
                    report.error(where, "contract-schema", f"缺键 {key}")
                elif not isinstance(val, TYPES[typ]) or (typ == "int" and isinstance(val, bool)):
                    report.error(where, "contract-schema", f"{key} 应为 {typ}，实际 {type(val).__name__}")
            for key, want in c.get("equals", {}).items():
                if data.get(key) != want:
                    report.error(where, "contract-schema", f"{key} 应为 {want!r}，实际 {data.get(key)!r}")
            if c.get("rule") == "C8" and rel.endswith(".schema.json"):
                props = data.get("properties")
                required = data.get("required")
                for key in c.get("requiredProperties", []):
                    if not (isinstance(props, dict) and isinstance(props.get(key), dict)
                            and isinstance(required, list) and key in required):
                        report.error(where, "contract-schema", f"缺少必填契约属性 {key}")
        else:
            lines = [l.rstrip() for l in text.splitlines()]
            for anchor in c["anchors"]:
                if not any(l.startswith(anchor) for l in lines):
                    report.error(where, "contract-anchor", f"缺锚点 {anchor!r}")


def load_renderer(root, spec, report):
    rel, func = spec.rsplit(":", 1)
    path = root / rel
    if not path.is_file():
        report.error(rel, "renderer-missing", "装配脚本不存在")
        return None, None
    sys.path.insert(0, str(path.parent))
    try:
        loader = importlib.util.spec_from_file_location(f"_skill_arch_{path.stem}", path)
        module = importlib.util.module_from_spec(loader)
        loader.loader.exec_module(module)
    except Exception as exc:    # noqa: BLE001 —— 任何导入失败都算门禁不通过
        report.error(rel, "renderer-import", f"导入失败：{type(exc).__name__}: {exc}")
        return None, None
    finally:
        sys.path.remove(str(path.parent))
    fn = getattr(module, func, None)
    if not callable(fn):
        report.error(spec, "renderer-missing", f"{rel} 没有 {func}(cfg)，切片编译接口未就绪，门禁不通过（不跳过）")
        return module, None
    return module, fn


def matrix_cfg(module, cfg, report):
    out = {k: cfg[k] for k in ("country", "form", "mode", "edition")}
    caps = cfg["capabilities"]
    if caps == "all":
        allowed = getattr(module, "allowed", None)
        if not callable(allowed):
            report.error("tasks.matrix", "renderer-allowed", "capabilities=all 需要装配脚本提供 allowed()")
            return None
        try:
            caps = sorted(allowed(cfg["country"], cfg["edition"], cfg["mode"], cfg["form"]))
        except Exception as exc:    # noqa: BLE001
            report.error("tasks.matrix", "renderer-allowed", f"allowed() 出错：{exc}")
            return None
    out["capabilities"] = list(caps)
    return out


def check_matrix(root, conf, report):
    module, fn = load_renderer(root, conf["tasks"]["renderer"], report)
    if fn is None:
        return
    # 装配脚本在 render_tasks 里才按需导入同目录模块（task_slices 等）；python3 -I 不带脚本目录，这里临时补上。
    here = str((root / conf["tasks"]["renderer"].rsplit(":", 1)[0]).parent)
    sys.path.insert(0, here)
    try:
        _render_matrix(module, fn, conf, report)
    finally:
        sys.path.remove(here)


def _render_matrix(module, fn, conf, report):
    for raw in conf["tasks"]["matrix"]:
        label = "tasks[{country}-{form}-{mode}-{edition}]".format(**raw)
        cfg = matrix_cfg(module, raw, report)
        if cfg is None:
            continue
        try:
            first = fn(dict(cfg, capabilities=list(cfg["capabilities"])))
            second = fn(dict(cfg, capabilities=list(cfg["capabilities"])))
        except Exception as exc:    # noqa: BLE001
            report.error(label, "renderer-error", f"render_tasks 出错：{type(exc).__name__}: {exc}")
            continue
        if not isinstance(first, dict):
            report.error(label, "renderer-shape", f"render_tasks 应返回 文件名→Markdown 字典，实际 {type(first).__name__}")
            continue
        if first != second:
            report.error(label, "renderer-nondeterministic", "同一组合两次编译结果不同")
        check_tasks(label, first, conf, report)


def run(root, conf, project=None):
    report = Report()
    if project:
        check_project(project, conf, report)
    else:
        check_routes(root, conf, report)
        check_contracts(root, conf, report)
        if conf.get("docs") is not None:
            check_doc_tree(root, conf, report)
        check_matrix(root, conf, report)
    return report


def emit(report, as_json):
    ok = report.count("error") == 0
    if as_json:
        print(json.dumps({"ok": ok, "errors": report.count("error"), "warnings": report.count("warn"),
                          "items": report.items}, ensure_ascii=False, indent=2))
    else:
        for item in report.items:
            if item["level"] != "info":
                print(f"[{item['level']}] {item['where']} {item['code']}：{item['msg']}")
        print(f"{'通过' if ok else '不通过'}：拦截 {report.count('error')} 项，警告 {report.count('warn')} 项，"
              f"豁免/说明 {report.count('info')} 项")
    return 0 if ok else 1


# ---------- 自带正反例（临时夹具，不写仓库） ----------

def _selftest():
    base_conf = json.loads(json.dumps({
        "schemaVersion": 1,
        "limits": {"routeMaxBytes": 4096, "sliceSoftBytes": 4096, "sliceHardBytes": 8192, "dataTableMaxRows": 15},
        "logicTableMarker": "<!-- logic-table -->",
        "routes": ["tools/README.md"],
        "contracts": [
            {"path": "spec/iface.json", "kind": "json", "schemaVersion": 1,
             "requiredKeys": {"ids": "list"}, "equals": {"source": "spec/ids.md"}},
            {"path": "spec/ids.md", "kind": "markdown", "anchors": ["# 控件编号", "## 自测环境变量"]},
        ],
        "tasks": {"renderer": "tools/assemble.py:render_tasks", "entry": "index.md",
                  "routePattern": r"^(index|(0\d|1[0-5])-index)\.md$", "assemblySchemaVersion": 2,
                  "matrix": [{"country": "IN", "form": "native", "mode": "standard", "edition": "cut3",
                              "capabilities": "all"}]},
    }))

    def table(rows, marker=False):
        head = ("<!-- logic-table -->\n" if marker else "") + "| a | b |\n|---|---|\n"
        return head + "".join(f"| {i} | {i} |\n" for i in range(rows))

    good = {
        "index.md": "# 路由\n- [04](04-index.md)\n- [15](15-index.md)\n- [底座](../../SPEC.md)\n",
        "04-index.md": "# KYC\n- [拍照](04-kyc-photo.md#步骤)\n",
        "15-index.md": "# H5\n- [动作](15-bridge-a.md)\n",
        "04-kyc-photo.md": "# 拍照\n" + table(15) + "\n" + table(30, marker=True),
        "15-bridge-a.md": "# 动作 A\n正文\n",
    }
    fake_assemble = (
        "import json, os\n"
        "FILES = json.loads(os.environ['SKILL_ARCH_FAKE'])\n"
        "def allowed(country, edition, mode=None, form=None):\n    return {'人脸', '拒量H5'}\n"
        "def render_tasks(cfg):\n"
        "    assert set(cfg) == {'country', 'form', 'mode', 'edition', 'capabilities'}, cfg\n"
        "    assert cfg['capabilities'] == ['人脸', '拒量H5'], cfg\n"
        "    return dict(FILES)\n"
    )
    cases = []

    def tasks_case(name, files, expect, warn=None):
        conf = load_config_from(base_conf)
        rep = Report()
        check_tasks("fx", files, conf, rep)
        cases.append((name, rep, expect, warn))

    tasks_case("合规切片与逻辑表通过", good, set())
    tasks_case("路由超 4096", dict(good, **{"index.md": good["index.md"] + "字" * 1400}), {"route-size"})
    tasks_case("切片超软上限只警告", dict(good, **{"15-bridge-a.md": "a" * 5000}), set(), "slice-soft")
    tasks_case("切片超硬上限拦截", dict(good, **{"15-bridge-a.md": "a" * 8193}), {"slice-hard"})
    tasks_case("16 行纯数据表拦截", dict(good, **{"15-bridge-a.md": table(16)}), {"data-table"})
    tasks_case("无外框表", dict(good, **{"15-bridge-a.md": "a|b\n---|---\n" + "x|y\n"*16}), {"data-table"})
    tasks_case("代码块里的表不算", dict(good, **{"15-bridge-a.md": "```\n" + table(40) + "```\n"}), set())
    tasks_case("孤儿切片", dict(good, **{"15-bridge-b.md": "# B\n"}), {"orphan"})
    tasks_case("断链", dict(good, **{"15-index.md": "- [x](15-bridge-a.md)\n- [y](15-missing.md)\n"}), {"broken-link"})
    tasks_case("模块号 16", dict(good, **{"16-index.md": "# x\n", "index.md": good["index.md"] + "- [16](16-index.md)\n"}),
               {"module-no"})
    tasks_case("缺入口", {k: v for k, v in good.items() if k != "index.md"}, {"no-entry"})
    tasks_case("空模块路由", dict(good, **{"15-index.md": "# H5\n", "index.md": good["index.md"]}), {"route-dead", "orphan"})
    tasks_case("非法文件名", dict(good, **{"../x.md": "x"}), {"bad-name"})

    with tempfile.TemporaryDirectory(prefix="skill-arch-selftest-") as tmp:
        import os
        root = Path(tmp) / "repo"
        (root / "tools").mkdir(parents=True)
        (root / "spec").mkdir()
        (root / "tools/README.md").write_text("# 工具路由\n- [装配](assemble.py)\n", encoding="utf-8")
        (root / "spec/iface.json").write_text(json.dumps({"schemaVersion": 1, "source": "spec/ids.md",
                                                          "ids": ["a"] * 5000}), encoding="utf-8")
        (root / "spec/ids.md").write_text("# 控件编号\n" + table(200) + "\n## 自测环境变量\n", encoding="utf-8")
        (root / "tools/assemble.py").write_text(fake_assemble, encoding="utf-8")
        os.environ["SKILL_ARCH_FAKE"] = json.dumps(good, ensure_ascii=False)

        def repo_case(name, expect, mutate=None, data=None):
            conf = load_config_from(data or base_conf)
            undo = mutate() if mutate else None
            rep = run(root, conf)
            if undo:
                undo()
            cases.append((name, rep, expect, None))

        def swap(rel, text):
            path = root / rel
            old = path.read_text(encoding="utf-8")
            path.write_text(text, encoding="utf-8")
            return lambda: path.write_text(old, encoding="utf-8")

        repo_case("仓库模式整体通过（契约 >8KB 且含 200 行表仍豁免）", set())
        repo_case("render_tasks 缺失不跳过", {"renderer-missing"},
                  lambda: swap("tools/assemble.py", "def allowed(*a, **k):\n    return set()\n"))
        repo_case("render_tasks 返回非字典", {"renderer-shape"},
                  lambda: swap("tools/assemble.py", fake_assemble.replace("return dict(FILES)", "return list(FILES)")))
        repo_case("render_tasks 不确定", {"renderer-nondeterministic"},
                  lambda: swap("tools/assemble.py", fake_assemble.replace(
                      "return dict(FILES)", "import random\n    return dict(FILES, **{'index.md': FILES['index.md'] + str(random.random())})")))
        repo_case("README 路由超限与断链", {"route-size", "broken-link"},
                  lambda: swap("tools/README.md", "x" * 4097 + "\n[a](nope.py)\n"))
        repo_case("契约缺锚点", {"contract-anchor"}, lambda: swap("spec/ids.md", "# 控件编号\n"))
        repo_case("契约 Schema 不符", {"contract-schema"},
                  lambda: swap("spec/iface.json", json.dumps({"schemaVersion": 2, "source": "x", "ids": {}})))

        # docs：全仓说明文档按五仓规则核断链、锚点、孤儿、长表；行内代码 `$T/x.md` 按别名追入口。
        docs_conf = dict(base_conf, docs={
            "entry": "README.md", "skillRoot": "", "routes": ["README.md", "tools/README.md"], "cards": ["*.md"],
            "scope": ["*.md"], "data": ["spec/functions/*.md"], "sizeExempt": ["spec/big.md"], "outside": ["kit/*"],
            "refRoots": ["tools/"], "refAliases": {"$T/": "tools/"}})
        docs_files = {
            "README.md": "# 底座\n- [工具](tools/README.md)\n- [规格](spec/a.md)\n",
            "spec/a.md": "# 规格\n见 [登录](functions/01-x.md#用到的接口)、`big.md`、`$T/note.md`\n",
            "spec/functions/01-x.md": "# 登录\n## 用到的接口\n" + table(30),
            "spec/big.md": "# 大表说明\n" + "字" * 4000 + "\n",
            "tools/note.md": "# 工具说明\n",
            "kit/k.md": "[外](../../nope.md)\n",
        }
        for rel, body in docs_files.items():
            (root / rel).parent.mkdir(parents=True, exist_ok=True)
            (root / rel).write_text(body, encoding="utf-8")

        def add(rel, body):
            (root / rel).write_text(body, encoding="utf-8")
            return lambda: (root / rel).unlink()

        a_md = docs_files["spec/a.md"]
        repo_case("docs 整体通过（数据章长表、sizeExempt 超字节、outside 不查）", set(), data=docs_conf)
        repo_case("docs 锚点不存在", {"doc-anchor"}, lambda: swap("spec/a.md", a_md.replace("#用到的接口", "#没有")), docs_conf)
        repo_case("docs 断链", {"doc-broken-link"}, lambda: swap("spec/a.md", a_md + "[x](missing.md)\n"), docs_conf)
        repo_case("docs 仓外链接未声明", {"doc-external"}, lambda: swap("spec/a.md", a_md + "[x](../../out.md)\n"), docs_conf)
        repo_case("docs 孤儿说明", {"doc-orphan"}, lambda: add("spec/orphan.md", "# 孤儿\n"), docs_conf)
        repo_case("docs 未登记别名不算入口", {"doc-orphan"}, lambda: swap("spec/a.md", a_md.replace("$T/", "$X/")), docs_conf)
        repo_case("docs sizeExempt 不免长表", {"doc-data-table"},
                  lambda: swap("spec/big.md", "# 大表说明\n" + table(16)), docs_conf)
        repo_case("docs 逻辑表须显式标记", set(), lambda: swap("spec/big.md", "# 大表说明\n" + table(16, marker=True)), docs_conf)
        repo_case("docs 配置未知键", {"doc-config"}, data=dict(docs_conf, docs=dict(docs_conf["docs"], extra=1)))
        for rel in docs_files:
            (root / rel).unlink()

        def proj(name, assembly, expect, files=good):
            p = Path(tmp) / name.replace(" ", "_")
            (p / "_dev/tasks").mkdir(parents=True)
            for n, t in files.items():
                (p / "_dev/tasks" / n).write_text(t, encoding="utf-8")
            if assembly is not None:
                (p / "ASSEMBLY.json").write_text(json.dumps(assembly), encoding="utf-8")
            rep = run(root, load_config_from(base_conf), project=p)
            cases.append((f"工程：{name}", rep, expect, None))

        ok_asm = {"schemaVersion": 2, "country": "IN", "form": "native", "mode": "standard", "edition": "cut3",
                  "capabilities": [], "tasks": {"entry": "_dev/tasks/index.md", "modules": ["04", "15"]}}
        proj("合规", ok_asm, set())
        proj("模块对象形式", dict(ok_asm, tasks={"entry": "index.md",
                                             "modules": {"04": ["04-index.md", "04-kyc-photo.md"], "15": "15-index.md"}}), set())
        proj("v1", dict(ok_asm, schemaVersion=1), {"assembly-version"})
        proj("缺兼容字段", {k: v for k, v in ok_asm.items() if k != "capabilities"}, {"assembly-compat"})
        proj("模块号越界与漏登记", dict(ok_asm, tasks={"entry": "index.md", "modules": ["04", "16"]}),
             {"module-no", "assembly-modules"})
        proj("入口不对", dict(ok_asm, tasks={"entry": "04-index.md", "modules": ["04", "15"]}), {"assembly-entry"})
        proj("缺 ASSEMBLY", None, {"assembly"})

        def extra(name, rel, data, expect, link=None):
            p = Path(tmp) / ("x_" + name)
            (p / "_dev/tasks").mkdir(parents=True)
            for n, t in good.items():
                (p / "_dev/tasks" / n).write_text(t, encoding="utf-8")
            (p / "ASSEMBLY.json").write_text(json.dumps(ok_asm), encoding="utf-8")
            target = p / "_dev/tasks" / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            if link is not None:
                (p / link).write_bytes(b"*\n")
                target.symlink_to(p / link)
            elif data is None:
                target.mkdir()
            else:
                target.write_bytes(data)
            rep = run(root, load_config_from(base_conf), project=p)
            cases.append((f"受管文件：{name}", rep, expect, None))

        extra("标准 .gitignore 放行", ".gitignore", b"*\n", set())
        extra(".gitignore 无换行", ".gitignore", b"*", {"bad-gitignore"})
        extra(".gitignore 多写规则", ".gitignore", b"*\n!keep\n", {"bad-gitignore"})
        extra(".gitignore CRLF", ".gitignore", b"*\r\n", {"bad-gitignore"})
        extra(".gitignore 软链接", ".gitignore", None, {"symlink"}, link="ign")
        extra("子目录 .gitignore", "sub/.gitignore", b"*\n", {"bad-name"})
        extra("其他点文件", ".DS_Store", b"x", {"bad-name"})
        extra("其他杂项", "notes.txt", b"*\n", {"bad-name"})

    bad_conf = dict(base_conf, tasks=dict(base_conf["tasks"], matrix=[]))
    try:
        load_config_from(bad_conf)
        cases.append(("空矩阵配置报错", Report(), {"<应抛 ConfigError>"}, None))
    except ConfigError:
        cases.append(("空矩阵配置报错", Report(), set(), None))

    failed = 0
    for name, rep, expect, warn in cases:
        got = rep.codes("error")
        ok = got == expect and (warn is None or warn in rep.codes("warn"))
        failed += not ok
        print(f"{'PASS' if ok else 'FAIL'} {name}" + ("" if ok else f"：期望 {sorted(expect)} 警告 {warn}，实际 {sorted(got)} "
                                                      f"警告 {sorted(rep.codes('warn'))}"))
    print(f"自测 {len(cases) - failed}/{len(cases)} 通过")
    return 1 if failed else 0


def load_config_from(data):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
    try:
        return load_config(fh.name)
    finally:
        Path(fh.name).unlink()


def default_root():
    """当前目录有 .skill-arch.json 就查当前目录（五仓用法、合成夹具），否则查本脚本所在仓（底座 --project 在工程目录调用）。"""
    cwd = Path.cwd()
    return cwd if (cwd / CONFIG_NAME).is_file() else ROOT


def read_raw_config(root, path, staged):
    if staged and path is None:
        return json.loads(git(root, "show", ":" + CONFIG_NAME).decode("utf-8"))
    return json.loads(Path(path or root / CONFIG_NAME).read_text(encoding="utf-8"))


def run_docs_only(root, cfg, staged, as_json):
    """五仓配置：只有文档图。输出与五仓旧版同格式。"""
    try:
        errors, warnings, count = check_docs(Tree(root, staged), cfg)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.CalledProcessError) as exc:
        errors, warnings, count = [("config", str(exc))], [], 0
    items = [t for _, t in errors] + [t for _, t in warnings]
    out = dict(ok=not errors, errors=len(errors), warnings=len(warnings), checked=count, items=items)
    print(json.dumps(out, ensure_ascii=False) if as_json else "\n".join(items + [f"{count} 张卡，{len(errors)} 错误，{len(warnings)} 警告"]))
    return int(bool(errors))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", type=Path, help="仓库根（默认：当前目录有 .skill-arch.json 用当前目录，否则本脚本上一级）")
    ap.add_argument("--config", type=Path, help=f"配置文件（默认 <root>/{CONFIG_NAME}）")
    ap.add_argument("--project", type=Path, help="改查装配出的工程：_dev/tasks 与 ASSEMBLY.json")
    ap.add_argument("--staged", action="store_true", help="只查 Git 暂存区（底座先检出暂存区副本再查）")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    ap.add_argument("--selftest", action="store_true", help="用临时夹具跑正反例")
    ap.add_argument("--hook-check", action="store_true", help="只读自查当前仓实际使用的 pre-commit，未启用退出 1 并给指引")
    args = ap.parse_args(argv)
    root = (args.root or default_root()).resolve()
    if args.hook_check:
        items = hook_check(root)
        print(json.dumps({"ok": not items, "items": items}, ensure_ascii=False) if args.json
              else "\n".join(items or ["钩子已启用"]))
        return int(bool(items))
    if args.selftest:
        return _selftest()
    try:
        raw = read_raw_config(root, args.config, args.staged)
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        print(f"配置错误：读不到 {CONFIG_NAME}：{exc}", file=sys.stderr)
        return 2
    if not (isinstance(raw, dict) and "tasks" in raw):
        if args.project:
            print("五仓配置没有工程模式", file=sys.stderr)
            return 2
        return run_docs_only(root, raw, args.staged, args.json)
    if args.project and not args.project.is_dir():
        print(f"工程目录不存在：{args.project}", file=sys.stderr)
        return 2
    if args.staged and not args.project:
        with tempfile.TemporaryDirectory(prefix="base-arch-") as tmp:
            git(root, "checkout-index", "--all", f"--prefix={tmp}/")
            try:
                conf = load_config(args.config or Path(tmp) / CONFIG_NAME)
            except ConfigError as exc:
                print(f"配置错误：{exc}", file=sys.stderr)
                return 2
            return emit(run(Path(tmp), conf), args.json)
    try:
        conf = load_config(args.config or root / CONFIG_NAME)
    except ConfigError as exc:
        print(f"配置错误：{exc}", file=sys.stderr)
        return 2
    return emit(run(root, conf, args.project), args.json)


if __name__ == "__main__":
    sys.exit(main())
