/** Returning to the window checks at once; this covers one that stays open. */
const OS_VERSION_POLL_MS = 60 * 60 * 1000;

export function installOsVersionChecks({
	buildSha,
	notify,
	fetchVersion = fetch,
}: {
	buildSha: string;
	notify: (sha: string) => void;
	fetchVersion?: typeof fetch;
}): {
	check: () => Promise<void>;
	/** The newer version that is live right now, if the server names one. */
	newerVersion: () => Promise<string | undefined>;
	stop: () => void;
} {
	let disposed = false;
	let pending = false;
	let notifiedSha = "";
	let notifiedAt = -Infinity;
	const newerVersion = async () => {
		try {
			const response = await fetchVersion("/version.json", {
				cache: "no-store",
				signal: AbortSignal.timeout(15_000),
			});
			if (!response.ok) return;
			const version: unknown = await response.json();
			if (
				typeof version !== "object" ||
				version === null ||
				!("sha" in version)
			)
				return;
			const sha = version.sha;
			if (
				typeof sha === "string" &&
				/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) &&
				sha !== buildSha
			)
				return sha;
		} catch {
			// Offline tabs and old installations may have no version endpoint.
		}
	};
	const check = async () => {
		if (pending || disposed) return;
		pending = true;
		const sha = await newerVersion();
		pending = false;
		if (disposed || !sha || sha === notifiedSha) return;
		notifiedSha = sha;
		notifiedAt = Date.now();
		notify(sha);
	};
	// Several versions can go live in an hour. Someone who closed the notice
	// should not have it over their message box again on every return.
	const onFocus = () => {
		if (Date.now() - notifiedAt >= OS_VERSION_POLL_MS) void check();
	};
	window.addEventListener("focus", onFocus);
	const interval = window.setInterval(check, OS_VERSION_POLL_MS);
	return {
		check,
		newerVersion,
		stop: () => {
			disposed = true;
			window.removeEventListener("focus", onFocus);
			window.clearInterval(interval);
		},
	};
}
