import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { z } from "zod";

const downloads = "https://downloads.tedix.dev";
const releaseChannels = new Map([
	["/desktop/latest.json", "Desktop Stable"],
	["/desktop/nightly/latest.json", "Desktop Nightly"],
	["/latest.json", "CLI"],
]);
export const releasePointerUrls = [...releaseChannels.keys()].map(
	(path) => `${downloads}${path}`,
);
const manifestSchema = z.object({
	schemaVersion: z.literal(1),
	version: z.string().max(80),
	sourceSha: z.string().regex(/^[0-9a-f]{40}$/),
});
const latestSchema = manifestSchema.extend({ manifestUrl: z.string() });
const nightlyVersion = /^\d+\.\d+\.\d+-nightly\.\d{8}\.(?:0|[1-9]\d*)$/;
const stableVersion = /^\d+\.\d+\.\d+$/;

async function readReleaseJson(response: Response, signal: AbortSignal) {
	const bytes = await readBytesCapped(response, 32 * 1024, signal);
	if (!bytes) throw new Error("Release metadata exceeded the size limit");
	return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

/** Direct, anonymous reads for allowlisted first-party release pointers only. */
export async function readReleaseManifest(input: unknown) {
	const rawUrl = (input as { url?: unknown } | null)?.url;
	if (typeof rawUrl !== "string") return;
	const url = URL.parse(rawUrl);
	if (url?.origin !== downloads) return;
	const channel = releaseChannels.get(url.pathname);
	if (!channel) return;

	const latestUrl = `${downloads}${url.pathname}`;
	const releaseBase = latestUrl.slice(0, -"/latest.json".length);
	const unverified = (reason: string) => ({
		status: "unverified" as const,
		latestUrl,
		reason,
		note: `Do not report a current ${channel} version from this read.`,
	});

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
			(channel !== "CLI" && !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(cacheControl))
		) {
			await pointer.body?.cancel();
			return unverified("latest.json did not confirm a cache-bypassing read.");
		}
		const latest = latestSchema.parse(await readReleaseJson(pointer, signal));
		const versionPattern =
			channel === "Desktop Nightly" ? nightlyVersion : stableVersion;
		if (!versionPattern.test(latest.version))
			return unverified("latest.json did not contain a valid release version.");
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
