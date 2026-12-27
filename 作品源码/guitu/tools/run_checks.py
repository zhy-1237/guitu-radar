#!/usr/bin/env python3
"""归途雷达发布前统一检查入口。

该脚本只运行本地回归与静态语法检查，不访问高德外部服务。
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]


def run(label: str, command: list[str], *, cwd: Path = ROOT) -> None:
    print(f"==> {label}")
    result = subprocess.run(command, cwd=cwd, check=False)
    if result.returncode:
        raise SystemExit(result.returncode)


def run_lab_tests(py: str) -> None:
    command = [py, "-X", "utf8", str(ROOT / "tests" / "test_lab.py")]
    print("==> Python 搜寻推演回归（检查实际执行数量）")
    result = subprocess.run(command, cwd=ROOT, check=False, capture_output=True,
                            text=True, encoding="utf-8", errors="replace")
    output = result.stdout + result.stderr
    print(output, end="" if output.endswith("\n") else "\n")
    if result.returncode:
        raise SystemExit(result.returncode)
    match = re.search(r"Ran\s+(\d+)\s+tests?\b", output)
    if not match or int(match.group(1)) <= 0:
        raise SystemExit("test_lab.py 未确认执行任何 unittest")
    print(f"已确认 test_lab.py 执行 {match.group(1)} 项测试。")


def main() -> int:
    py = sys.executable
    run("Python 指挥台回归", [py, "-X", "utf8", "tests/test_guide.py"])
    lab_test = ROOT / "tests" / "test_lab.py"
    if lab_test.exists():
        run_lab_tests(py)
    run("Python unittest", [py, "-X", "utf8", "-m", "unittest", "discover", "-s", "tests", "-v"])
    run("Python isolated pytest", [py, "-X", "utf8", "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests/test_evaluate.py", "tests/test_eval_content.py"])
    run("Python 全量语法编译", [py, "-X", "utf8", "-m", "compileall", "-q", "-f", str(ROOT)])

    node_tests = sorted((ROOT / "tests").glob("*.test.cjs"))
    if node_tests:
        run("Node 回归", ["node", "--test", *(str(path) for path in node_tests)])

    js_files = sorted((ROOT / "web").glob("*.js"))
    for path in js_files:
        run(f"JavaScript 语法 · {path.name}", ["node", "--check", str(path)])

    print("发布前检查全部通过。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
