import { log } from "./log";
import { changed, safe, tedix, working } from "./setup-runtime";
import { activeProfile, scopeArgs, signedIn } from "./setup-sign-ins";
import { lastLine } from "./shell";

export type Reach =
	| "unchecked"
	| "checking"
	| "ok"
	| "signed-out"
	| "unavailable";

export let reach: Reach = "unchecked";
export let reachDetail = "";
/** A live check was asked for while a step was running; it runs afterwards. */
export let reachWanted = false;

/** The signed-in profile changed, so the last live check no longer applies. */
export function resetReach(): void {
	reach = "unchecked";
}

/**
 * The one live check: the command-line tool reaches Tedix with this sign-in.
 * It asks Tedix to describe itself, which Tedix refuses without a sign-in
 * and answers in about a second. A slow or busy Tedix is tried once more and
 * then reported as "could not check", never as a failed sign-in. It waits
 * while a step is running, because steps restart this Mac's runners.
 */
let checking: Promise<void> | undefined;
export function checkReach(): Promise<void> {
	if (!signedIn) {
		if (reach !== "unchecked") {
			reach = "unchecked";
			changed();
		}
		return Promise.resolve();
	}
	if (working()) {
		reachWanted = true;
		return Promise.resolve();
	}
	checking ??= (async () => {
		const selectors = scopeArgs();
		const profile = activeProfile?.name;
		reachWanted = false;
		reach = "checking";
		changed();
		let output = "";
		for (let attempt = 0; attempt < 2 && reach === "checking"; attempt++) {
			if (attempt) await new Promise((resolve) => setTimeout(resolve, 3000));
			const result = await tedix(
				[...selectors, "mcp", "call", "server/discover"],
				{ timeoutMs: 20_000 },
			);
			output = safe(result.output);
			if (profile !== activeProfile?.name) {
				checking = undefined;
				return checkReach();
			}
			let answered = false;
			try {
				answered =
					result.ok &&
					Array.isArray(
						(JSON.parse(result.output) as { supportedVersions?: unknown })
							.supportedVersions,
					);
			} catch {
				/* Not the answer Tedix gives. */
			}
			if (answered) reach = "ok";
			else if (
				/\b401\b|not (logged|signed) in|tedix login|sign in again|invalid_grant|unauthori[sz]ed/i.test(
					output,
				)
			)
				reach = "signed-out";
		}
		if (reach === "checking") reach = "unavailable";
		reachDetail = reach === "ok" ? "" : output.trim().slice(-2000);
		log(
			`setup: live check ${
				reach === "ok"
					? "passed"
					: reach === "signed-out"
						? "says the command-line tool is not signed in"
						: `could not run (${lastLine(output) || "no answer"})`
			}`,
		);
		checking = undefined;
		changed();
	})();
	return checking;
}
