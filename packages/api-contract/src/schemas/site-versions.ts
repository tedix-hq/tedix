import * as z from "zod";

export const ThemePackageVersionsSchema = z.record(
	z.string(),
	z.array(z.string().min(1)).min(1),
);
export const ActiveThemeVersionSchema = z.object({
	active: z.object({
		sourceRevision: z
			.object({
				kind: z.enum(["artifacts_commit", "editable_source_digest"]),
				value: z.string(),
			})
			.nullable(),
		release: z.object({ packages: ThemePackageVersionsSchema }),
	}),
});

/** What the CMS reports about one commit_theme_artifact_files receipt. */
export const ThemeCommitReleaseSchema = z.object({
	receipt: z
		.object({ commit: z.string(), committedAt: z.iso.datetime() })
		.nullable(),
	/** The active theme version, when it was built from this commit or a later one. */
	activeVersion: z.number().int().positive().nullable(),
});
export type ThemeCommitRelease = z.infer<typeof ThemeCommitReleaseSchema>;

export const THEME_COMMIT_EVIDENCE_KIND = "cms_theme_commit";
/** Work evidence naming a theme commit and the job ID of its commit receipt. */
export function themeCommitEvidenceUri(commit: string, jobId: string): string {
	return `tedix://cms/theme-commits/${commit}/receipts/${jobId}`;
}
export function parseThemeCommitEvidenceUri(uri: string) {
	const match =
		/^tedix:\/\/cms\/theme-commits\/([a-f0-9]{40})\/receipts\/([a-zA-Z0-9._-]{1,96})$/.exec(
			uri,
		);
	return match ? { commit: match[1]!, jobId: match[2]! } : undefined;
}

export const SiteVersionCheckConfigSchema = z.object({
	enabled: z.literal(true),
	/** Existing upgrade Work, keyed by "<siteId>:<source>", takes precedence over filing. */
	upgradeWorkItems: z.record(z.string(), z.uuid()).optional(),
});
export const SiteVersionAlertSchema = z.object({
	message: z.string(),
	workItemId: z.uuid(),
});
export const SiteVersionReportSchema = z.object({
	checkedAt: z.string(),
	productRevision: z.string(),
	sites: z.array(
		z.object({
			siteId: z.string(),
			slug: z.string(),
			themeRevision: z.string().optional(),
			packages: z.array(
				z.object({
					package: z.string(),
					source: z.enum(["runtime", "theme", "docs image"]),
					installed: z.string(),
					latest: z.string().nullable(),
					behind: z.boolean().nullable(),
				}),
			),
			errors: z.array(z.string()),
		}),
	),
	alerts: z.array(SiteVersionAlertSchema),
});
export type SiteVersionReport = z.infer<typeof SiteVersionReportSchema>;
