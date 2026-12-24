import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { LicenseClass } from "./public-surface-discovery";

const SPDX_BY_CLASS: Record<LicenseClass, string> = {
	"agpl-product": "AGPL-3.0-only",
	"apache-ecosystem": "Apache-2.0",
	"mit-ecosystem": "MIT",
};

/**
 * License metadata agrees with the classification: the root manifest declares
 * AGPL-3.0-only and every workspace manifest declares its class's SPDX id.
 */
export function licenseMetadataErrors(
	repositoryRoot: string,
	workspaces: readonly {
		declaredLicense: string | null;
		licenseClass: LicenseClass;
		path: string;
	}[],
): string[] {
	const root = JSON.parse(
		readFileSync(resolve(repositoryRoot, "package.json"), "utf8"),
	) as { license?: string };
	const errors =
		root.license === "AGPL-3.0-only"
			? []
			: ["root package.json must declare AGPL-3.0-only"];
	for (const workspace of workspaces) {
		const spdx = SPDX_BY_CLASS[workspace.licenseClass];
		if (workspace.declaredLicense !== spdx) {
			errors.push(
				`${workspace.path} declares ${workspace.declaredLicense ?? "no license"}; its class requires ${spdx}`,
			);
		}
	}
	return errors;
}
