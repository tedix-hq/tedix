/** The runtime release this profile was written and checked against. */
export const SELFHOST_RUNTIME_VERSION = "0.6.3";

/** SHA-256 of the gzip each runtime release asset ships as, from the release page. */
export const SELFHOST_RUNTIME_RELEASE_SHA256: Record<string, string> = {
	"aarch64-apple-darwin":
		"2df6b08369345db8c1f9a5edcf3932cecaa6fb35f4658575a6db17df28c22371",
	"aarch64-unknown-linux-gnu":
		"6d617cdf9f049e43ca6a4e37c4cce5d8e35395c8e86b371c984d32ba7d803bf5",
	"x86_64-unknown-linux-gnu":
		"5084a083472cf036551a7eac63fa24d22bb9a56323c517f63205724c12783047",
};

export const CORE_APP_IDS = [
	"api",
	"os",
	"workspace-do",
	"tedi-runtime",
	"mcp",
] as const;
export type CoreAppId = (typeof CORE_APP_IDS)[number];

/** The checked-in config each core app is built from. */
export const CORE_APP_SOURCE_CONFIGS: Record<CoreAppId, string> = {
	api: "wrangler.jsonc",
	os: "cloudflare.config.ts",
	"workspace-do": "wrangler.jsonc",
	"tedi-runtime": "wrangler.jsonc",
	mcp: "cloudflare.config.ts",
};

/** Self-host variable names that replace the Hyperdrive bindings. */
export const CORE_DATABASE_VARS = {
	CORE_HYPERDRIVE: "CORE_DATABASE_URL",
	CORE_HYPERDRIVE_CACHED: "CORE_DATABASE_CACHED_URL",
} as const;

/** Where each app's vite build leaves the static files its Worker serves. */
export const ASSET_DIRECTORIES: Partial<Record<CoreAppId, string>> = {
	os: ".cloudflare/output/v1/workers/default/assets",
};
