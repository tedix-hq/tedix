import { spawnSync } from "node:child_process";

const mainRefCollision =
	/^error: cannot lock ref 'refs\/remotes\/origin\/main': is at [a-f0-9]{40,64} but expected [a-f0-9]{40,64}$/;

export function fetchPushMain(cwd = process.cwd(), env = process.env) {
	const fetch = () =>
		spawnSync("git", ["fetch", "--quiet", "origin", "main"], {
			cwd,
			encoding: "utf8",
			env: { ...env, LC_ALL: "C" },
		});
	const result = fetch();
	const diagnostic = result.stderr?.trim() ?? "";
	if (result.status !== 1 || !mainRefCollision.test(diagnostic)) return result;

	// A sibling fetch changed the shared tracking ref after Git read it.
	// Fetch again so the caller still runs its fences against a fresh main.
	console.error(diagnostic);
	return fetch();
}
