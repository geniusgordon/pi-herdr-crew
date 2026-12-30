import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = join(process.cwd(), "skills/orchestrate/scripts/snapshot.sh");

test("snapshot covers new files and modes, detects drift, and matches the committed tree", () => {
  const root = mkdtempSync(join(tmpdir(), "crew snapshot-"));
  const repo = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const snap = (name: string) => {
    execFileSync(script, [repo, join(root, name)]);
    return (file: string) => readFileSync(join(root, name, file), "utf8");
  };
  const same = (a: string, b: string) => spawnSync("diff", ["-r", join(root, a), join(root, b)]).status === 0;
  try {
    execFileSync("git", ["init", "-q", repo]);
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
    writeFileSync(join(repo, "a.txt"), "one\n");
    writeFileSync(join(repo, "gone.txt"), "x\n");
    git("add", "-A");
    git("commit", "-qm", "base");

    writeFileSync(join(repo, "a.txt"), "two\n");
    writeFileSync(join(repo, "new.sh"), "echo new\n");
    chmodSync(join(repo, "new.sh"), 0o755);
    rmSync(join(repo, "gone.txt"));
    const status = git("status", "--porcelain");
    const objects = git("count-objects");
    const first = snap("first");
    assert.match(first("change.diff"), /new file mode 100755[\s\S]*echo new/);
    assert.match(first("change.diff"), /deleted file/);
    assert.equal(first("index.diff"), "");
    assert.equal(git("status", "--porcelain"), status);
    assert.equal(git("count-objects"), objects);

    snap("again");
    assert.ok(same("first", "again"));
    writeFileSync(join(repo, "new.sh"), "echo drift\n");
    snap("drift");
    assert.ok(!same("first", "drift"));
    writeFileSync(join(repo, "new.sh"), "echo new\n");

    git("add", "-A");
    assert.equal(git("write-tree"), first("tree").trim());
    git("commit", "-qm", "change");
    assert.equal(git("rev-parse", "HEAD^{tree}"), first("tree").trim());

    assert.notEqual(spawnSync(script, [repo, join(repo, "inside")]).status, 0);
    assert.ok(!existsSync(join(repo, "inside")));
    assert.notEqual(spawnSync(script, [repo, join(root, "first")]).status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("snapshot output is private and the index of a linked worktree stays unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "crew-snapshot-"));
  const repo = join(root, "repo");
  const tree = join(root, "linked tree");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  try {
    execFileSync("git", ["init", "-q", repo]);
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "base");
    git(repo, "worktree", "add", "-q", "-b", "side", tree);
    const index = git(tree, "rev-parse", "--path-format=absolute", "--git-path", "index");
    // A stale timestamp makes a plain `git status` rewrite the index.
    utimesSync(join(tree, "a.txt"), new Date(1_000_000), new Date(1_000_000));
    const before = readFileSync(index);
    execFileSync("sh", ["-c", 'umask 022; exec "$0" "$@"', script, tree, join(root, "out")]);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(statSync(join(root, "out")).mode & 0o777, 0o700);
    assert.equal(statSync(join(root, "out", "change.diff")).mode & 0o777, 0o600);
    git(tree, "status");
    assert.notDeepEqual(readFileSync(index), before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
