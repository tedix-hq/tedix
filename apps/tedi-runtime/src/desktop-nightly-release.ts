import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { z } from "zod";

const releaseBase = "https://downloads.tedix.dev/desktop/nightly";
const latestUrl = `${releaseBase}/latest.json`;
const manifestSchema = z.object({
	schemaVersion: z.literal(1),
	version: z.string().regex(/^\d+\.\d+\.\d+-nightly\.\d{8}\.(?:0|[1-9]\d*)$/),
	sourceSha: z.string().regex(/^[0-9a-f]{40}$/),
});
const latestSchema = manifestSchema.extend({ manifestUrl: z.string() });

function unverified(reason: string) {
	return {
		status: "unverified" as const,
		latestUrl,
		reason,
		note: "Do not report a current Desktop Nightly version from this read.",
	};
}

async function readReleaseJson(response: Response, signal: AbortSignal) {
	const bytes = await readBytesCapped(response, 32 * 1024, signal);
	if (!bytes) throw new Error("Release metadata exceeded the size limit");
	return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

/** Only the first-party Nightly pointer gets a direct, anonymous read. */
export async function readDesktopNightlyRelease(input: unknown) {
	const rawUrl = (input as { url?: unknown } | null)?.url;
	if (typeof rawUrl !== "string") return;
	const url = URL.parse(rawUrl);
	if (!url || `${url.origin}${url.pathname}` !== latestUrl) return;

	const signal = AbortSignal.timeout(10_000);
	const request: RequestInit = {
		cache: "no-store",
		redirect: "manual",
		signal,
	};
	try {
		// Use a unique URL as well as no-store: Browser Run and the CDN can
		// otherwise reuse the mutable pointer independently of one another.
		const freshUrl = new URL(latestUrl);
		freshUrl.searchParams.set("_fresh", crypto.randomUUID());
		const pointer = await fetch(freshUrl, request);
		if (!pointer.ok) {
			await pointer.body?.cancel();
			return unverified("Could not read latest.json.");
		}
		const age = pointer.headers.get("age");
		const cacheStatus = pointer.headers.get("cf-cache-status");
		const cacheControl = pointer.headers.get("cache-control") ?? "";
		if (
			(age !== null && age !== "0") ||
			(cacheStatus !== null && !/^(DYNAMIC|BYPASS|MISS)$/i.test(cacheStatus)) ||
			!/(?:^|,)\s*no-store\s*(?:,|$)/i.test(cacheControl)
		) {
			await pointer.body?.cancel();
			return unverified("latest.json did not confirm a cache-bypassing read.");
		}
		const latest = latestSchema.parse(await readReleaseJson(pointer, signal));
		// Construct the only allowed second URL. Never follow a feed-supplied
		// destination or redirect to another host.
		const manifestUrl = `${releaseBase}/releases/${latest.version}/manifest.json`;
		if (latest.manifestUrl !== manifestUrl)
			return unverified(
				"latest.json did not name the expected release manifest.",
			);

		const response = await fetch(manifestUrl, request);
		if (!response.ok) {
			await response.body?.cancel();
			return unverified("Could not read the versioned release manifest.");
		}
		const manifest = manifestSchema.parse(
			await readReleaseJson(response, signal),
		);
		if (
			latest.version !== manifest.version ||
			latest.sourceSha !== manifest.sourceSha
		)
			return unverified(
				"latest.json and the release manifest disagree on version or source SHA.",
			);

		return {
			status: "verified" as const,
			latestUrl,
			manifestUrl,
			version: manifest.version,
			sourceSha: manifest.sourceSha,
			checkedAt: new Date().toISOString(),
		};
	} catch {
		return unverified("Could not verify the release metadata.");
	}
}
