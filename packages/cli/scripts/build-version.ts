import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Release CI stamps the tag's version without editing the certified source. */
export function buildVersion(packageDir: string): string {
	const version = process.env.TEDIX_BUILD_CLI_VERSION;
	if (version === undefined) {
		const pkg = JSON.parse(
			readFileSync(join(packageDir, "package.json"), "utf8"),
		) as { version: string };
		return pkg.version;
	}
	if (
		!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(
			version,
		)
	) {
		throw new Error("TEDIX_BUILD_CLI_VERSION must be an exact release version");
	}
	return version;
}
