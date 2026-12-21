import { spawnSync } from "node:child_process";
import { detachedGitEnv } from "../oss/git-env";
import { runBounded, TIMED_OUT } from "./push-timeout";

export function git(
	cwd: string,
	args: string[],
	ranges?: string[],
	peers?: Record<string, string>,
	timeoutMs?: number,
) {
	const options = {
		cwd,
		env: {
			...detachedGitEnv(),
			TEDIX_PUSH_TRAIN_RANGES: JSON.stringify(ranges ?? []),
			TEDIX_PUSH_TRAIN_PEERS:
				peers && Object.keys(peers).length ? JSON.stringify(peers) : "",
		},
		encoding: "utf8" as const,
		maxBuffer: 16 * 1024 * 1024,
	};
	if (timeoutMs !== undefined && timeoutMs <= 0)
		return { ok: false, status: TIMED_OUT, out: "", err: "" };
	const command = args[0] === "-c" ? args[2] : args[0];
	const handlesChildren = ["worktree", "cherry-pick", "reset", "push"].includes(
		command!,
	);
	const result =
		timeoutMs === undefined || !handlesChildren
			? spawnSync("git", args, {
					...options,
					timeout: Math.min(5000, timeoutMs ?? 5000),
					killSignal: "SIGKILL",
				})
			: runBounded(["git", ...args], timeoutMs, options);
	return {
		ok: result.status === 0,
		status: result.signal === "SIGKILL" ? TIMED_OUT : result.status,
		out: result.stdout?.trim() ?? "",
		err: result.stderr?.trim() ?? "",
	};
}

// Git can print paths, credentials, or arbitrary text.
// Report known causes without copying that output into the receipt.
export function worktreeFailure({ status, err }: ReturnType<typeof git>) {
	const locked = /unable to create [^\r\n]+\.lock['"]?: file exists/i.test(err);
	const busy = /resource temporarily unavailable|device or resource busy/i.test(
		err,
	);
	const causes = [
		[
			/no space left on device|disk quota exceeded/i,
			"the filesystem is out of space or quota",
		],
		[
			/permission denied|operation not permitted|read-only file system/i,
			"the filesystem denied a write",
		],
		[
			/invalid reference|not a valid object name|bad object/i,
			"the requested commit could not be resolved",
		],
		[
			/already exists|already registered|already checked out/i,
			"the worktree path is already in use",
		],
		[
			/unable to checkout|could not check out|index file/i,
			"Git could not finish the checkout",
		],
	] as const;
	let cause: string =
		causes.find(([pattern]) => pattern.test(err))?.[1] ??
		"Git did not report a recognized cause";
	if (status === TIMED_OUT) cause = "Git timed out";
	else if (locked) cause = "a Git lock already exists";
	else if (busy) cause = "a filesystem resource is temporarily busy";
	return {
		timedOut: status === TIMED_OUT,
		transient: status === TIMED_OUT || locked || busy,
		detail: `Git exit status ${status ?? "unavailable"}: ${cause}`,
	};
}

export function checkoutBranch(cwd: string) {
	const branch = git(cwd, ["symbolic-ref", "-q", "HEAD"]);
	return branch.ok ? branch.out : branch.status === 1 ? null : undefined;
}
