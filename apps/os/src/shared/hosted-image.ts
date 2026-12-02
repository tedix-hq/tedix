import { useState } from "react";

/**
 * Logos and avatars stored in Cloudflare Images are saved with the `public`
 * size, which keeps up to 1366×768. Small marks ask for the account's fixed
 * `avatar` size (256×256, shrunk to fit) and fall back to the stored URL if
 * that size is missing. Other URLs are used as they are.
 */
export function smallImageSources(url: string): string[] {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return [url];
	}
	if (parsed.origin !== "https://imagedelivery.net") return [url];
	const image = parsed.pathname.match(/^(\/[^/]+\/[^/]+)\/public$/)?.[1];
	return image ? [`${parsed.origin}${image}/avatar`, url] : [url];
}

/**
 * The first source that has not failed to load. `src` is null once every
 * source has failed, so the caller shows its fallback.
 */
export function useSmallImage(url: string | null | undefined): {
	src: string | null;
	onError: () => void;
} {
	const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
	const src = url
		? (smallImageSources(url).find((source) => !failed.has(source)) ?? null)
		: null;
	return {
		src,
		onError: () => {
			if (src) setFailed((previous) => new Set(previous).add(src));
		},
	};
}
