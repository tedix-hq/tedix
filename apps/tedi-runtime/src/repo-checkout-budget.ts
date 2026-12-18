import { withTimeout } from "./with-timeout";

/**
 * Native-clone ceiling on the bytes a shallow checkout actually
 * materialises (sum of tip-tree blob sizes, KB). Deliberately *not*
 * GitHub's repo `size`, which counts packed full history and overestimates
 * a depth-1 working tree several-fold. The ceiling exists because the clone lands in the
 * Durable Object's ~128MB memory envelope and the container-side
 * filesystem is held in memory, so the quantity that matters is
 * materialised bytes, not history. isomorphic-git holds the downloaded pack,
 * its index and the inflated objects at once, and the isolate already carries
 * the Worker bundle and every concurrent turn, so the ceiling stays at a
 * quarter of the envelope rather than near it.
 */
export const REPO_CLONE_MAX_CHECKOUT_KB = 32_000; // ~32 MB materialised
const REPO_CHECKOUT_PROBE_TIMEOUT_MS = 3_000;

/** Why a repository was judged too large for the in-DO clone path. */
export type RepoCheckoutOversizeReason = "tree_bytes" | "tree_truncated";

export type RepoCheckoutProbeResult =
	| { ok: true; checkoutKb: number }
	| { ok: true; checkoutKb: null } // probe unavailable — fail open
	| {
			ok: false;
			error: "too_large_for_native";
			checkoutKb: number | null;
			reason: RepoCheckoutOversizeReason;
	  };

/**
 * Pre-flight checkout-size probe via the GitHub git/trees REST API.
 *
 * `GET /repos/{owner}/{repo}/git/trees/{ref}?recursive=1` enumerates the tip
 * tree and reports every blob's byte size, so summing the blobs yields the
 * bytes a depth-1 checkout writes — exactly what the DO memory envelope
 * constrains. The repos endpoint's `size` cannot answer that question: it is
 * the packed repository including all history.
 *
 * A `truncated: true` response is itself a verdict rather than a failure:
 * GitHub truncates above 100,000 entries / ~7MB of tree JSON, and a working
 * tree with that many files is past agent scale whatever its byte total.
 *
 * Returns a typed `too_large_for_native` above the ceiling. clone_repo
 * consumes that result by loading supplied exact paths through repo_load; it
 * preserves the `escalate: "workstation"` signal when no native file fallback
 * is possible. FAIL-OPEN on probe error (rate limit, network, unresolvable
 * ref): the shallow clone's own bounds remain, and blocking a clone on a
 * flaky metadata call would be worse than proceeding — the ceiling is defense
 * in depth, not the only guard. Credentials are never echoed in errors.
 */
export async function probeRepoCheckoutKb(
	auth: { owner: string; repo: string; token: string; ref?: string },
	fetchImpl: typeof fetch = fetch,
): Promise<RepoCheckoutProbeResult> {
	const safeRef =
		auth.ref && /^[A-Za-z0-9._/-]+$/.test(auth.ref) ? auth.ref : undefined;
	// A branch name containing "/" is ambiguous against the trees route, so
	// keep the remote default tip as a second candidate rather than silently
	// losing the gate on a 404.
	const refs = safeRef && safeRef !== "HEAD" ? [safeRef, "HEAD"] : ["HEAD"];
	try {
		for (const ref of refs) {
			const signal = AbortSignal.timeout(REPO_CHECKOUT_PROBE_TIMEOUT_MS);
			// Bound the entire attempt even if the fetch or body reader ignores abort.
			const body = await withTimeout(
				(async () => {
					const res = await fetchImpl(
						`https://api.github.com/repos/${auth.owner}/${auth.repo}/git/trees/${ref}?recursive=1`,
						{
							headers: {
								Authorization: `Bearer ${auth.token}`,
								Accept: "application/vnd.github+json",
								"User-Agent": "tedix-repo-clone",
							},
							signal,
						},
					);
					if (!res.ok) {
						await res.body?.cancel();
						return undefined;
					}
					return (await res.json()) as {
						tree?: unknown;
						truncated?: unknown;
					};
				})(),
				REPO_CHECKOUT_PROBE_TIMEOUT_MS,
				"GitHub checkout-size probe",
			);
			if (body === undefined) continue;
			if (body.truncated === true) {
				return {
					ok: false,
					error: "too_large_for_native",
					checkoutKb: null,
					reason: "tree_truncated",
				};
			}
			if (!Array.isArray(body.tree)) continue;
			let bytes = 0;
			for (const entry of body.tree as Array<{
				type?: unknown;
				size?: unknown;
			}>) {
				if (entry?.type === "blob" && typeof entry.size === "number") {
					bytes += entry.size;
				}
			}
			const checkoutKb = Math.ceil(bytes / 1024);
			if (checkoutKb > REPO_CLONE_MAX_CHECKOUT_KB) {
				return {
					ok: false,
					error: "too_large_for_native",
					checkoutKb,
					reason: "tree_bytes",
				};
			}
			return { ok: true, checkoutKb };
		}
		return { ok: true, checkoutKb: null };
	} catch {
		return { ok: true, checkoutKb: null };
	}
}
