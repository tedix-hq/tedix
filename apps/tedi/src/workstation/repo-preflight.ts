import { managedPlatformEmail } from "@tedix/worker-kit/platform-hosts";
import type { TediConfig } from "../types";
import { startCheckoutOperation } from "./checkout-lock";
import {
	WorkstationDispatchUnknownError,
	type WorkstationRuntimeBody,
} from "./computer-body";
import { WORKSTATION_REPOS_DIR } from "./paths";
import { repoStrategyFromOptions } from "./repo-clone-execution";
import type { RepoSyncOptions } from "./repo-sync";
import {
	normalizeReposRoot,
	resolveRepoWorkdir,
	shellSingleQuote,
	validateRepoBranch,
} from "./repo-workdir";

/**
 * Outcome of the clean-tree preflight the runtime performs before a delegated
 * coding turn is allowed to touch the shared workstation checkout.
 *
 * - `clean`      — the tree was already provably empty; nothing was touched.
 * - `quarantined` — leftovers were committed to a rescue branch first, then the
 *   tree was reset to the fetched base. Nothing was destroyed.
 * - `refused`    — the tree could not be made provably clean (or quarantine
 *   itself failed). The turn must not proceed; `reason` is model-visible.
 */
export type RepoTreePreflightOutcome = "clean" | "quarantined" | "refused";

export type RepoTreePreflight = {
	at: string;
	branch: string;
	outcome: RepoTreePreflightOutcome;
	workdir: string;
	/** Stable digest of the porcelain lines that were found dirty. */
	fingerprint?: string;
	quarantinedPaths?: number;
	reason?: string;
	rescueBranch?: string;
	/**
	 * The sha this checkout was prepared at — the fetched `origin/<branch>` tip
	 * the turn is allowed to build on. Recorded into the checkout's git config
	 * so the pre-push hook can refuse a branch that does not descend from it.
	 * Present only on a non-refused outcome.
	 */
	startSha?: string;
	/**
	 * Why the checkout could not be prepared at the start of the task's saved
	 * work. The checkout then stands at the branch tip without that work.
	 */
	resumeError?: string;
	turnKey?: string;
	/** Returned by the native transaction, never trusted from persisted marker bytes. */
	authoritySource?:
		| "fresh_preparation"
		| "observed_marker"
		| "restored_authority";
};

/** All Git decisions and mutations run under one native checkout operation. */
const REPO_TRANSACTION = String.raw`
const fs = require("node:fs"),
	path = require("node:path"),
	cp = require("node:child_process");
const i = JSON.parse(process.argv[1]),
	w = i.workdir;
function git(args, tolerated = false, timeout = 60000) {
	const r = cp.spawnSync("git", ["-C", w, ...args], {
		encoding: "utf8",
		timeout,
		maxBuffer: 4 * 1024 * 1024,
	});
	if (r.error || r.signal || r.status === null)
		throw new Error(
			"Git transaction output unavailable: " + (r.error?.message || r.signal),
		);
	if (r.status !== 0 && !tolerated)
		throw new Error(r.stderr || r.stdout || "git exited " + r.status);
	return r;
}
function read(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (e) {
		if (e.code === "ENOENT") return null;
		throw e;
	}
}
function write(file, value) {
	const tmp = file + "." + i.nonce + ".tmp";
	fs.writeFileSync(tmp, JSON.stringify(value) + "\n", {
		flag: "wx",
		mode: 0o600,
	});
	fs.renameSync(tmp, file);
}
function status() {
	return git([
		"-c",
		"core.fsmonitor=false",
		"status",
		"--porcelain=v1",
		"--untracked-files=all",
	]).stdout.trim();
}
// Read-only fast path: a current native checkout, not a persisted ready flag.
function settledPreflight() {
 const marker = read(w + ".tree-preflight.json");
 if (!marker) return null;
 if (typeof marker.turnKey !== "string" || typeof marker.workdir !== "string" || typeof marker.branch !== "string" || !["clean", "quarantined", "refused"].includes(marker.outcome))
  throw new Error("Invalid native preflight marker");
 if (marker.turnKey !== i.turnKey) {
  if (i.original?.turnKey === i.turnKey) throw new Error("Native prepared base does not match task authority");
  return null;
 }
 if (i.original?.turnKey === i.turnKey && (i.original.workdir !== w || i.original.branch !== i.branch)) throw new Error("Original prepared repository identity mismatch");
 if (marker.workdir !== w || marker.branch !== i.branch) throw new Error("Native preflight repository identity mismatch");
 // A refused/in-progress claim never grants permission to reset again.
 if (marker.outcome === "refused") return {...marker, authoritySource: "observed_marker"};
 if (!/^[a-f0-9]{40}$/.test(marker.startSha) ||
  (i.original?.turnKey === i.turnKey && marker.startSha !== i.original.startSha))
  throw new Error("Native prepared base does not match task authority");
 if (!fs.existsSync(path.join(w, ".git"))) return null;
 if (git(["rev-parse", "--is-inside-work-tree"]).stdout.trim() !== "true") throw new Error("Native checkout is not a work tree");
 const prepared = git(["config", "--get", "tedix.preparedStartSha"], true);
 if (prepared.status === 1) return null;
 if (prepared.status !== 0 || prepared.stdout.trim() !== marker.startSha)
  throw new Error("Native checkout no longer proves its prepared base");
 // HEAD and dirty paths may legitimately have changed during this turn.
 git(["cat-file", "-e", marker.startSha + "^{commit}"]);
 return {...marker, authoritySource: "observed_marker"};
}
// Checkouts are cloned with one commit, so an older start is fetched by its SHA.
// Keep a shallow checkout shallow: the full history would not fit the time limit.
function checkoutStart(sha) {
	if (git(["cat-file", "-e", sha + "^{commit}"], true).status !== 0) {
		const shallow =
			git(["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true";
		git(
			["fetch", "--no-tags", ...(shallow ? ["--depth=1"] : []), "origin", sha],
			false,
			120000,
		);
	}
	git([
		"-c",
		"core.hooksPath=/dev/null",
		"checkout",
		"--detach",
		"--no-overwrite-ignore",
		sha,
	]);
}
function preflight(perTurn) {
 if (perTurn) { const settled = settledPreflight(); if (settled) return settled; }
	const marker = w + ".tree-preflight.json",
		previous = read(marker);
	if (i.original?.turnKey === i.turnKey) {
		if (previous) {
			if (
				previous.turnKey !== i.turnKey ||
				previous.startSha !== i.original.startSha
			)
				throw new Error("Native prepared base does not match task authority");
		}
		const original = i.original;
		if (!/^[a-f0-9]{40}$/.test(original.startSha))
			throw new Error("Invalid original prepared base");
		if (status()) throw new Error("refusing replacement over dirty checkout");
		if (
			git(["rev-parse", "HEAD"]).stdout !==
			git(["rev-parse", "refs/remotes/origin/" + original.branch]).stdout
		)
			throw new Error("refusing replacement over unrelated HEAD");
		checkoutStart(original.startSha);
		git(["config", "tedix.preparedStartSha", original.startSha]);
		write(marker, original);
		return {...original, authoritySource: "restored_authority"};
	}
	if (perTurn && previous?.turnKey === i.turnKey) throw new Error("Native prepared base unavailable for same-turn restoration");
 const base = {
		at: i.at,
		branch: i.branch,
		outcome: "refused",
		reason: "clean-tree preflight did not complete",
		turnKey: i.turnKey,
		workdir: w,
	};
	if (perTurn) write(marker, base);
	let fingerprint, quarantinedPaths, rescueBranch;
	try {
		const cleared = git(
			["config", "--unset-all", "tedix.preparedStartSha"],
			true,
		);
		if (cleared.status !== 0 && cleared.status !== 5)
			throw new Error("could not revoke previous prepared start");
		const dirty = status();
		if (dirty) {
			const lines = dirty
				.split("\n")
				.map((s) => s.trim())
				.filter(Boolean);
			quarantinedPaths = lines.length;
			let hash = 0x811c9dc5;
			const sorted = lines.sort().join("\n");
			for (let n = 0; n < sorted.length; n++) {
				hash ^= sorted.charCodeAt(n);
				hash = Math.imul(hash, 0x01000193) >>> 0;
			}
			fingerprint = hash.toString(16).padStart(8, "0");
			const symbolic = git(
				["symbolic-ref", "--quiet", "--short", "HEAD"],
				true,
			);
			const previousRef = (
				symbolic.status === 0
					? symbolic.stdout
					: git(["rev-parse", "HEAD"]).stdout
			).trim();
			const segment =
				i.turnKey
					.trim()
					.replace(/[^A-Za-z0-9._-]+/g, "-")
					.replace(/^[-.]+|[-.]+$/g, "")
					.slice(0, 64) || "run";
			const rescue =
				"tedi/rescue/" + segment + "/" + i.at.replace(/[:.]/g, "-");
			git(["checkout", "-b", rescue]);
			git(["add", "-A"]);
			const trailers = [
				"Quarantined-From: " + previousRef,
				"Workstation-Run: " + i.turnKey,
				...(i.workItemId ? ["Work-Item: " + i.workItemId] : []),
				"Tree-Fingerprint: " + fingerprint,
			].join("\n");
			git([
				"-c",
				"user.name=Tedix Workstation",
				"-c",
				${JSON.stringify(`user.email=${managedPlatformEmail("workstation")}`)},
				"commit",
				"--no-verify",
				"-m",
				"chore(workstation): quarantine dirty checkout " + fingerprint,
				"-m",
				trailers,
			]);
			rescueBranch = rescue;
			git(["checkout", previousRef]);
		}
		git(["fetch", "origin", i.branch]);
		if (git(["checkout", i.branch], true).status !== 0)
			git(["checkout", "-b", i.branch, "--track", "origin/" + i.branch]);
		git(["reset", "--hard", "origin/" + i.branch]);
		const first = git(["clean", "-ffd"], true);
		const failed = new Set();
		for (const line of (first.stdout + "\n" + first.stderr).split("\n")) {
			const p = /failed to remove\s+(.+?)\s*$/.exec(line)?.[1];
			if (p && !p.includes("..") && !p.startsWith("/"))
				failed.add(p.replace(/\/+$/, ""));
		}
		for (const p of failed)
			fs.rmSync(path.join(w, p), { recursive: true, force: true });
		if (failed.size) git(["clean", "-ffd"], true);
		const remaining = status();
		if (remaining)
			throw new Error(
				"checkout is STILL dirty after reset and clean: " +
					remaining.split("\n").slice(0, 10).join("; "),
			);
		// The reset removed any work restored here, so it has to be restored again.
		const gitDir = git(["rev-parse", "--absolute-git-dir"]).stdout.trim();
		for (const name of fs.readdirSync(gitDir))
			if (name.startsWith("tedix-recovery-")) fs.rmSync(path.join(gitDir, name));
		// Saved work continues from its own start, not from where the branch is now.
		let resumeError;
		if (i.resumeSha) {
			try {
				checkoutStart(i.resumeSha);
			} catch (e) {
				resumeError = e.message.trim().slice(-600);
			}
		}
		const startSha = git(["rev-parse", "HEAD"]).stdout.trim();
		if (!/^[a-f0-9]{40}$/.test(startSha))
			throw new Error("Invalid prepared HEAD");
		git(["config", "core.hooksPath", ".githooks"]);
		git(["config", "tedix.workstationCheckout", "true"]);
		git(["config", "tedix.preparedBranch", i.branch]);
		git(["config", "tedix.preparedStartSha", startSha]);
		const result = {
			...base,
			outcome: rescueBranch ? "quarantined" : "clean",
			reason: undefined,
			resumeError,
			startSha,
			fingerprint,
			quarantinedPaths,
			rescueBranch,
		};
		if (perTurn) write(marker, result);
		return {...result, authoritySource: "fresh_preparation"};
	} catch (e) {
		try {
			git(["config", "--unset-all", "tedix.preparedStartSha"], true);
		} catch {}
		const result = {
			...base,
			fingerprint,
			quarantinedPaths,
			rescueBranch,
			reason:
				"workstation checkout could not be verified clean: " +
				e.message +
				". The turn must not start from this tree.",
		};
		if (perTurn) {
			try {
				write(marker, result);
			} catch {}
		}
		return result;
	}
}
function main() {
 if (i.mode === "observe-preflight") return settledPreflight();
	if (i.mode === "preflight") return preflight(true);
	const marker = w + ".sync-process.json",
		existing = read(marker);
	if (
		existing &&
		(!existing.processId || !existing.branch || !existing.repoUrl)
	)
		throw new Error("Invalid clone launch identity");
	if (i.mode === "clone") {
		if (
			!existing ||
			existing.processId !== i.processId ||
			existing.repoUrl !== i.repoUrl ||
			existing.branch !== i.branch
		)
			throw new Error("Clone authority changed");
		if (fs.existsSync(w))
			throw new Error(
				"Clone destination appeared after admission; preserving it",
			);
		const cloneTimeoutMs = 300000;
		const r = cp.spawnSync(
			"git",
			[
				"clone",
				"--depth",
				"1",
				"--single-branch",
				"--no-tags",
				"--branch",
				i.branch,
				i.repoUrl,
				w,
			],
			{ stdio: "inherit", timeout: cloneTimeoutMs },
		);
		if (r.error?.code === "ETIMEDOUT")
			throw new Error("Git clone timed out after " + cloneTimeoutMs / 1000 + " seconds");
		if (r.error || r.signal)
			throw new Error("Git clone failed: " + (r.error?.message || r.signal));
		if (r.status !== 0) process.exit(r.status || 1);
		return { cloned: true };
	}
	if (existing && existing.processId !== i.terminalId)
		return {
			status: "syncing",
			executionId: existing.processId,
			executionState: "admitting",
		};
	if (
		existing &&
		(existing.repoUrl !== i.repoUrl || existing.branch !== i.branch)
	)
		throw new Error(
			"Prior clone repository identity changed; refusing replacement",
		);
	const isGit =
		fs.existsSync(path.join(w, ".git")) &&
		git(["rev-parse", "--is-inside-work-tree"], true).status === 0;
	if (isGit) {
		git(["remote", "set-url", "origin", i.repoUrl]);
		const treePreflight = preflight(false);
		if (treePreflight.outcome === "refused") {
			write(w + ".sync-error.json", {
				at: i.at,
				error: treePreflight.reason,
				status: "refused",
			});
			return { status: "refused", error: treePreflight.reason, treePreflight };
		}
		git(["config", "core.hooksPath", ".githooks"]);
		git(["config", "tedix.workstationCheckout", "true"]);
		fs.rmSync(w + ".sync-error.json", { force: true });
		fs.rmSync(marker, { force: true });
		write(path.join(w, i.markerFile), i.repoMarker);
		return { status: "updated", treePreflight };
	}
	if (existing)
		throw new Error(
			"Terminal clone did not produce a verified Git worktree; preserving its identity",
		);
	fs.mkdirSync(path.dirname(w), { recursive: true });
	let orphanedPath;
	if (fs.existsSync(w)) {
		orphanedPath = w + ".orphan." + i.nonce;
		fs.renameSync(w, orphanedPath);
	}
	write(marker, {
		branch: i.branch,
		processId: i.processId,
		repoUrl: i.repoUrl,
		startedAt: i.at,
	});
	return {
		status: "syncing",
		executionId: i.processId,
		executionState: "admitting",
		needsClone: true,
		orphanedPath,
	};
}
try {
	console.log(JSON.stringify(main()));
} catch (e) {
	console.error(e.message);
	process.exitCode = 1;
}
`;

export function repoTransactionCommand(input: Record<string, unknown>): string {
	return `bun -e ${shellSingleQuote(REPO_TRANSACTION)} ${shellSingleQuote(JSON.stringify({ ...input, nonce: crypto.randomUUID() }))}`;
}

export async function runRepoTransaction<T>(
	body: WorkstationRuntimeBody,
	input: Record<string, unknown>,
	authorize: () => Promise<void>,
	mode: "shared" | "exclusive" = "exclusive",
): Promise<T> {
	const operation = await startCheckoutOperation(body, {
		command: repoTransactionCommand(input),
		mode,
		timeout: 360000,
		authorize,
	});
	const result = await operation.process
		.output({ encoding: "utf8", maxBytes: 1024 * 1024, timeout: 375000 })
		.catch(() => {
			throw new WorkstationDispatchUnknownError(operation.id);
		});
	if (
		result.exitCode !== 0 ||
		result.truncated ||
		result.timedOut ||
		result.signal !== undefined
	)
		throw new Error(result.stderr || "Repository transaction failed");
	return JSON.parse(result.stdout) as T;
}

export async function ensureCleanRepoTreeForTurn(
	sandbox: WorkstationRuntimeBody,
	tediConfig: TediConfig,
	options: RepoSyncOptions & {
		turnKey: string;
		now?: Date;
		/** The start of the task's saved work, when it has some to restore. */
		resumeSha?: string;
		workItemId?: string | null;
	},
): Promise<RepoTreePreflight | null> {
	const repo = tediConfig.repoConfig;
	if (!repo || repoStrategyFromOptions(options) !== "clone") return null;
	const workdir = resolveRepoWorkdir(
		repo,
		normalizeReposRoot(options.reposRoot ?? WORKSTATION_REPOS_DIR),
		options.workdirSource ?? "configured-or-derived",
	);
	const branch = validateRepoBranch(repo.branch || "main");
	const input = {
		workdir,
		branch,
		turnKey: options.turnKey,
		at: (options.now ?? new Date()).toISOString(),
		workItemId: options.workItemId,
		original: options.originalPreflight,
		resumeSha: options.resumeSha,
	};
	const authorize = options.authorize ?? (async () => {});
	const observed = await runRepoTransaction<RepoTreePreflight | null>(
		sandbox,
		{ ...input, mode: "observe-preflight" },
		authorize,
		"shared",
	);
	if (observed) return observed;
	// The shared process has exited. The exclusive transaction rechecks all state.
	return runRepoTransaction(
		sandbox,
		{ ...input, mode: "preflight" },
		authorize,
	);
}
