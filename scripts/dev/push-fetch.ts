import { GIT_TIMEOUT_MS, runBounded } from "./push-timeout";

const mainRefCollision =
	/^error: cannot lock ref 'refs\/remotes\/origin\/main': is at [a-f0-9]{40,64} but expected [a-f0-9]{40,64}$/;

export function fetchPushMain(
	cwd = process.cwd(),
	env = process.env,
	deadline = Date.now() + GIT_TIMEOUT_MS,
) {
	const fetch = () =>
		runBounded(
			["git", "fetch", "--quiet", "origin", "main"],
			deadline - Date.now(),
			{
				cwd,
				encoding: "utf8",
				env: { ...env, LC_ALL: "C" },
			},
		);
	const result = fetch();
	const diagnostic = result.stderr?.trim() ?? "";
	if (result.status !== 1 || !mainRefCollision.test(diagnostic)) return result;

	// A sibling fetch changed the shared tracking ref after Git read it.
	// Fetch again so the caller still runs its fences against a fresh main.
	console.error(diagnostic);
	return fetch();
}
