/**
 * The workerd release this profile was written and checked against. It is
 * pinned on its own: the repository's tests run the version Wrangler and
 * Miniflare bring.
 */
export const SELFHOST_WORKERD_VERSION = "1.20261223.1";

/** What `workerd --version` prints for that release. */
export const SELFHOST_WORKERD_REPORTED = "workerd 2026-12-23";

/** SHA-256 of the gzip each release asset ships as, from the release page. */
export const SELFHOST_WORKERD_SHA256: Record<string, string> = {
	"workerd-darwin-64.gz":
		"9443941a71d8bff67f432354d6a8b44889e5cecd0d2aa7f550569eeeb0003efd",
	"workerd-darwin-arm64.gz":
		"aeb93fc5c47838fe97735bbfbbc5c91899227b5a5be59db6a9be8e42289f317c",
	"workerd-linux-64.gz":
		"2e748c9b469139bd740d01a7ed9cadc6b54f071c5e371b72921a7efe48ac4dc6",
	"workerd-linux-arm64.gz":
		"6c6e315297d1d40b2a3d663ff5f380e84d53681b67944223d21250b624b42098",
};

export const CORE_APP_IDS = [
	"api",
	"os",
	"workspace-do",
	"tedi-runtime",
	"gateway-auth",
	"mcp",
] as const;
export type CoreAppId = (typeof CORE_APP_IDS)[number];

/** The checked-in config each core app is built from. */
export const CORE_APP_SOURCE_CONFIGS: Record<CoreAppId, string> = {
	api: "wrangler.jsonc",
	os: "cloudflare.config.ts",
	"workspace-do": "wrangler.jsonc",
	"tedi-runtime": "wrangler.jsonc",
	"gateway-auth": "cloudflare.config.ts",
	mcp: "cloudflare.config.ts",
};

/** The loopback port each core Worker listens on. */
export const CORE_APP_PORTS: Record<CoreAppId, number> = {
	api: 8787,
	os: 8788,
	"workspace-do": 8789,
	"tedi-runtime": 8790,
	mcp: 8791,
	"gateway-auth": 8792,
};

/** Where a Vite build leaves a Worker's modules and static files. */
export const VITE_BUILD_OUTPUT = ".cloudflare/output/v1/workers/default";

/** The value the public export writes in place of a private var. */
export const OVERLAY_PLACEHOLDER = "configured-via-private-overlay";
