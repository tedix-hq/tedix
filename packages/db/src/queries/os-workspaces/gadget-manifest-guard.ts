import { workDashboardSettingsIssues } from "@tedix/api-contract/schemas/os-work-dashboard";

/** A gadget revision whose manifest the app panel would refuse to render. */
export class OsGadgetManifestUnrenderableError extends Error {
	override readonly name = "OsGadgetManifestUnrenderableError";
}

/**
 * Refuse a revision write whose Work dashboard settings cannot render. Every
 * query that inserts a gadget revision calls this, so a direct save, a
 * blueprint install, an upgrade and an accepted draft hold the same rule.
 */
export function assertOsGadgetManifestRenders(manifest: string): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(manifest);
	} catch {
		return;
	}
	const issues = workDashboardSettingsIssues(parsed);
	if (issues.length === 0) return;
	throw new OsGadgetManifestUnrenderableError(
		`Work dashboard settings cannot render: ${issues
			.map((issue) =>
				[
					["config", "settings", ...issue.path.map(String)].join("."),
					issue.message,
				].join(": "),
			)
			.join("; ")}`,
	);
}
