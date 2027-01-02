/**
 * Scripts the publisher runs in its disposable computer. The restore script runs
 * before any repository code can, so what it writes out is the publisher's own
 * view of the change. The checks then run repository code, and only their exit
 * code and the skipped-tool lines are read.
 */

export const REPOSITORY_DIR = "/workspace/publish";
export const BUNDLE_PATH = "/workspace/saved.bundle.base64";
export const CANDIDATE_PATH = "/workspace/candidate.json";
export const CHECK_LOG_PATH = "/workspace/checks.log";
const REMOTE = "https://github.com/tedix-hq/tedix";

const RESTORE = String.raw`
const fs = require("node:fs"), cp = require("node:child_process");
const [sha, base, dir, bundle, output, remote, session] = process.argv.slice(1);
const env = {...process.env, GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null", GIT_TERMINAL_PROMPT:"0"};
function git(args, extra = {}, cwd = dir) {
 const r = cp.spawnSync("git", ["-c","core.hooksPath=/dev/null","-c","core.quotePath=false",...args], {cwd, env:{...env,...extra}, maxBuffer: 16777216});
 if (r.status !== 0) { process.stderr.write("git " + args[0] + " failed: " + String(r.stderr).slice(-400)); process.exit(1); }
 return r.stdout;
}
const text = (args, extra) => git(args, extra).toString("utf8").trim();
git(["clone","--quiet","--no-tags","--filter=blob:none",remote,dir], {}, require("node:path").dirname(dir));
const saved = output + ".bundle";
fs.writeFileSync(saved, Buffer.from(fs.readFileSync(bundle, "utf8").trim(), "base64"));
git(["fetch","--quiet",saved,"refs/tedix/refused-push/" + sha]);
if (text(["rev-parse","FETCH_HEAD"]) !== sha) process.exit(1);
git(["merge-base","--is-ancestor",base,sha]);
git(["merge-base","--is-ancestor",base,"origin/main"]);
const main = text(["rev-parse","origin/main"]);
git(["checkout","--quiet","-B","main",main]);
for (const commit of text(["rev-list","--reverse",base + ".." + sha]).split("\n").filter(Boolean)) {
 const [name,email,date] = text(["show","-s","--format=%cn%x00%ce%x00%cI",commit]).split("\0");
 const committer = {GIT_COMMITTER_NAME:name, GIT_COMMITTER_EMAIL:email, GIT_COMMITTER_DATE:date};
 git(["cherry-pick","--allow-empty-message",commit], committer);
 // The repository's scan wants a session beside Work-Item; a tedi commits without one.
 if (!/^agent-session:/im.test(text(["show","-s","--format=%B","HEAD"])))
  git(["commit","--amend","--no-edit","--allow-empty","--allow-empty-message","--trailer","Agent-Session: " + session], committer);
}
const head = text(["rev-parse","HEAD"]);
const commits = text(["rev-list","--reverse",main + ".." + head]).split("\n").filter(Boolean).map(commit => ({
 sha: commit,
 parents: text(["show","-s","--format=%P",commit]).split(" ").filter(Boolean).length,
 message: git(["show","-s","--format=%B",commit]).toString("utf8"),
 author: text(["show","-s","--format=%an <%ae> %cn <%ce>",commit]),
 workItems: text(["show","-s","--format=%(trailers:key=Work-Item,valueonly)",commit]).split("\n").map(v => v.trim()).filter(Boolean),
}));
// Every commit's own files, so a value added and removed again is still seen.
const files = [];
for (const commit of commits) {
 const raw = git(["diff-tree","-r","-z","--no-commit-id","--no-renames",commit.sha]).toString("utf8").split("\0").filter(Boolean);
 for (let i = 0; i < raw.length; i += 2) {
  const [, mode, , oid] = raw[i].slice(1).split(" "), path = raw[i + 1];
  let content = null, binary = false;
  if (mode === "100644" || mode === "100755") {
   const size = Number(text(["cat-file","-s",oid]));
   if (size <= 262144) {
    const bytes = git(["cat-file","blob",oid]);
    binary = bytes.includes(0) || !Buffer.from(bytes.toString("utf8")).equals(bytes);
    if (!binary) content = bytes.toString("utf8");
   } else binary = true;
  }
  files.push({path, mode, content, binary});
 }
}
const packed = cp.spawnSync("git", ["pack-objects","--quiet","--stdout","--revs"], {cwd:dir, env, input: head + "\n^" + main + "\n", maxBuffer: 16777216});
if (packed.status !== 0) process.exit(1);
fs.writeFileSync(output, JSON.stringify({main, head, tree: text(["rev-parse","HEAD^{tree}"]), pack: packed.stdout.toString("base64"), commits, files}));
`;

/** The session the publisher names on a commit: the stored Attempt, not the tedi's word. */
export const publisherSession = (attemptId: string) => `tedi:${attemptId}`;

export function restoreCommand(input: {
	attemptId: string;
	commitSha: string;
	baseSha: string;
}): string[] {
	return [
		"bun",
		"-e",
		RESTORE,
		input.commitSha,
		input.baseSha,
		REPOSITORY_DIR,
		BUNDLE_PATH,
		CANDIDATE_PATH,
		REMOTE,
		publisherSession(input.attemptId),
	];
}

/** The repository's own pre-push checks on the exact range, without private rules. */
export function checkCommand(main: string, head: string): string[] {
	return [
		"/bin/bash",
		"-c",
		`set -o pipefail
cd ${REPOSITORY_DIR} || exit 1
[ "$(git rev-parse HEAD)" = "$2" ] && [ -z "$(git status --porcelain)" ] || exit 1
{ bun install --frozen-lockfile &&
  bun scripts/ci/preflight-gates.mjs --local-fast --private-rules-applied-by-tedi-runtime --remote-url ${REMOTE} --base "$1" --head "$2"
} >${CHECK_LOG_PATH} 2>&1`,
		"publisher-checks",
		main,
		head,
	];
}

/** A gate that did not run has no result, so the change is not checked. */
export const SKIPPED_CHECK =
	/skipped \((?:tool|script) missing\)|skipped .+: tool missing/;
