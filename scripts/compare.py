#!/usr/bin/env python3
"""Compares the Node and Rust versions on real commits: same JSON, same triage.

Usage: scripts/compare.py REPO [REPO...]   [--commits N]
"""
import json, pathlib, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
NODE = ["node", str(ROOT / "bin/archdiff.js")]
RUST = [str(ROOT / "target/release/archdiff")]


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True).stdout.split()


def run(cmd, repo, args):
    r = subprocess.run([*cmd, *args, "--repo", repo], capture_output=True, text=True)
    return r.returncode, r.stdout, r.stderr


def first_difference(a, b, path="$"):
    if type(a) is not type(b):
        return path, a, b
    if isinstance(a, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a or k not in b:
                return f"{path}.{k}", a.get(k, "<absent>"), b.get(k, "<absent>")
            if found := first_difference(a[k], b[k], f"{path}.{k}"):
                return found
    elif isinstance(a, list):
        if len(a) != len(b):
            return path + ".length", len(a), len(b)
        for i, (x, y) in enumerate(zip(a, b)):
            if found := first_difference(x, y, f"{path}[{i}]"):
                return found
    elif a != b:
        return path, a, b
    return None


def main():
    args = sys.argv[1:]
    commits = int(args.pop(args.index("--commits") + 1)) if "--commits" in args else 20
    repos = [a for a in args if a != "--commits"]
    total = failed = files = 0
    for repo in repos:
        head = git(repo, "rev-list", "--first-parent", f"--max-count={commits + 1}", "HEAD")
        ranges = [(head[i + 1], head[i]) for i in range(len(head) - 1)]
        if len(head) > 2:
            ranges.append((head[-1], head[0]))  # one large diff
        ranges.append(("HEAD", "WORKTREE"))
        for mode in ([], ["--by", "package"]):
            for start, end in ranges:
                total += 1
                label = f"{pathlib.Path(repo).name} {start[:8]}..{end[:8]} {' '.join(mode)}"
                a = run(NODE, repo, ["diff", start, end, "--json", *mode])
                b = run(RUST, repo, ["diff", start, end, "--json", *mode])
                if a[0] != b[0]:
                    failed += 1
                    print(f"DIFF {label}: exit {a[0]} / {b[0]} {a[2][:200]!r} {b[2][:200]!r}")
                    continue
                if a[0] == 2:
                    continue
                x, y = json.loads(a[1]), json.loads(b[1])
                files += len(x["triage"]["files"])
                if found := first_difference(x, y):
                    failed += 1
                    path, left, right = found
                    print(f"DIFF {label}: {path}\n   node {json.dumps(left, ensure_ascii=False)[:300]}\n   rust {json.dumps(right, ensure_ascii=False)[:300]}")
                for command in (["triage"], ["report"]):
                    one, two = run(NODE, repo, [*command, start, end, *mode]), run(RUST, repo, [*command, start, end, *mode])
                    if one[1] != two[1]:
                        failed += 1
                        lines = [(p, q) for p, q in zip(one[1].split("\n"), two[1].split("\n")) if p != q]
                        print(f"DIFF {label}: {command[0]} {lines[:1]}")
    print(f"{total} comparaisons, {files} fichiers triés, {failed} écarts")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
