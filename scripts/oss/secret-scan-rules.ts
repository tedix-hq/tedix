import { isRecord } from "@tedix/api-contract/utils/is-record";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Deploy configs whose account/database ids and vars the private export
 * rewrites before they reach the public tree. The infrastructure-id rules skip
 * these paths only in the private source checkout. Public configs scan as-is.
 */
export const EXPORT_REWRITTEN_WRANGLER_PATH =
	/^(?:apps\/[^/]+|apps\/cms\/templates\/[^/]+|packages\/db)\/wrangler\.jsonc$/;
export const EXPORT_REWRITTEN_CLOUDFLARE_CONFIG_PATH =
	/^apps\/[^/]+\/cloudflare\.config\.ts$/;

/** Hash-bound allowlist for reviewed synthetic fixtures. */
export const SECRET_SCAN_ALLOWLIST_PATH =
	"scripts/oss/secret-scan-allowlist.json";

/** The private export manifest; present only in the private source repository. */
export const EXPORT_MANIFEST_PATH = "scripts/oss/public-files.json";

export interface SecretScanFinding {
	kind: "allowlist" | "commit" | "content" | "path";
	path: string;
	rule: string;
	line?: number;
}

/**
 * Customer names, customer hostnames and the live installation's Cloudflare
 * account, D1 and organization ids live in ONE private file, never here: this
 * scanner is published, and a pattern that names a customer publishes the
 * customer list. The file is never exported. A push to tedix-hq/tedix requires
 * it and fails closed without it; a fork, or a bare `scan:secrets` in a clone
 * without it, scans with the generic credential rules alone. `exemptExportRewritten`
 * rules skip the paths the exporter rewrites or regenerates. Integrations the
 * product ships (klarna, nosana, promptwatch) are not customers and do not
 * belong in the file.
 */
export const PRIVATE_SCAN_RULES_PATH = resolve(
	import.meta.dirname,
	"private-scan-rules.json",
);

/**
 * A maintainer checkout points at the private rules kept outside this
 * repository: `TEDIX_PRIVATE_SCAN_RULES`, else the local, uncommitted
 * `git config tedix.privateScanRules <path>`. Configured rules are required,
 * so a moved or missing file fails the scan instead of silently passing.
 */
export function configuredPrivateRulesPath(
	environment: NodeJS.ProcessEnv = process.env,
	gitConfig: () => string = () =>
		spawnSync("git", ["config", "--get", "tedix.privateScanRules"], {
			cwd: import.meta.dirname,
			encoding: "utf8",
		}).stdout?.trim() ?? "",
): string | undefined {
	const configured =
		environment.TEDIX_PRIVATE_SCAN_RULES?.trim() || gitConfig();
	return configured ? resolve(configured) : undefined;
}

export const CONFIGURED_PRIVATE_RULES_PATH = configuredPrivateRulesPath();
const DEFAULT_PRIVATE_RULES_PATH =
	CONFIGURED_PRIVATE_RULES_PATH ?? PRIVATE_SCAN_RULES_PATH;

interface PrivateScanRule {
	rule: string;
	pattern: string;
	flags?: string;
	exemptExportRewritten?: boolean;
	examples: string[];
}

export function readPrivateScanRules(
	path = DEFAULT_PRIVATE_RULES_PATH,
): PrivateScanRule[] {
	if (!existsSync(path)) return [];
	const file: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isRecord(file) || !Array.isArray(file.rules)) {
		throw new Error(`private scan rules are invalid: ${path}`);
	}
	return file.rules as PrivateScanRule[];
}

/** Fail closed when a private-source scan was expected to load its overlay. */
export function requirePrivateScanRules(
	path = DEFAULT_PRIVATE_RULES_PATH,
): PrivateScanRule[] {
	const rules = readPrivateScanRules(path);
	if (rules.length === 0) {
		throw new Error(
			`required private scan rules are absent or empty: ${path}\n` +
				"Configure them with: git config tedix.privateScanRules " +
				"<path to tedix-cloud-ops/configuration/private-scan-rules.json>",
		);
	}
	return rules;
}
