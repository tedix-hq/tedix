import { renderDownloadLink } from "./components/kumo/download-link";
import { renderLink } from "./components/kumo/release-page";

export const downloads = "https://downloads.tedix.dev";
export const releasePrefix = "desktop/releases/";
export const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const nightlyVersionPattern =
	/^\d+\.\d+\.\d+-nightly\.\d{8}\.(?:0|[1-9]\d*)$/;
const nightlyReleasePrefix = "desktop/nightly/releases/";
const chips = [
	{ arch: "arm64", label: "Apple Silicon" },
	{ arch: "x64", label: "Intel" },
];

export async function readJson(
	bucket: R2Bucket,
	key: string,
): Promise<unknown> {
	try {
		return await (await bucket.get(key))?.json();
	} catch {
		return null;
	}
}

export function versionFrom(
	value: unknown,
	pattern = versionPattern,
): string | null {
	if (typeof value !== "object" || !value || !("version" in value)) return null;
	const version = value.version;
	return typeof version === "string" && pattern.test(version) ? version : null;
}

export async function desktopRelease(
	bucket: R2Bucket,
	version: string,
	nightly = false,
) {
	const prefix = nightly ? nightlyReleasePrefix : releasePrefix;
	const manifest = await readJson(bucket, `${prefix}${version}/manifest.json`);
	if (
		typeof manifest !== "object" ||
		!manifest ||
		versionFrom(manifest, nightly ? nightlyVersionPattern : versionPattern) !==
			version ||
		!("assets" in manifest)
	)
		return null;
	const { assets } = manifest;
	if (!Array.isArray(assets)) return null;
	const links = chips.flatMap(({ arch, label }) => {
		const files = ["dmg", "zip"].map(
			(ext) =>
				`${nightly ? "Tedix-Nightly" : "Tedix"}-${version}-darwin-${arch}.${ext}`,
		);
		const filename = files.find((name) =>
			assets.some((asset) => asset?.name === name),
		);
		return filename ? [{ label, filename }] : [];
	});
	return { version, links, prefix };
}

export function detailLink(href: string, label: string) {
	return renderLink(href, label, { className: "detail" });
}

export function downloadLinks(
	release: NonNullable<Awaited<ReturnType<typeof desktopRelease>>>,
) {
	return release.links
		.map(({ label, filename }, index) => {
			const extension = filename.endsWith(".dmg") ? "DMG" : "ZIP";
			// Apple Silicon comes first and is the one most people need.
			return renderDownloadLink(
				`${downloads}/${release.prefix}${release.version}/${filename}`,
				`${label} · ${extension} ↓`,
				index === 0 ? "primary" : "secondary",
			);
		})
		.join("");
}
