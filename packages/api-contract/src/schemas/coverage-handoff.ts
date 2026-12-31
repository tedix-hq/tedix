import * as z from "zod";

const base = "https://workspace.invalid";

/** Keep browser navigation on an existing OS page. Share and login URLs are not source links. */
function coverageSourcePath(value: string) {
	if (/[\s\\\u0000-\u001f\u007f]/u.test(value)) return null;
	try {
		const url = new URL(value, base);
		if (
			url.origin === base &&
			!url.username &&
			!url.password &&
			/^\/(?:work|workspace|chat|outputs|files|inbox)(?:\/|$)/.test(
				url.pathname,
			)
		)
			return `${url.pathname}${url.search}${url.hash}`;
	} catch {
		return null;
	}
	return null;
}

export const CoverageHandoffSchema = z
	.strictObject({
		id: z.uuid(),
		from: z.iso.date(),
		through: z.iso.date(),
		items: z
			.array(
				z.strictObject({
					kind: z.enum(["task", "schedule", "draft", "chat"]),
					title: z.string().trim().min(1).max(120),
					path: z
						.string()
						.max(2_000)
						.refine((path) => coverageSourcePath(path) === path),
					status: z.enum([
						"ready",
						"needs_access",
						"needs_decision",
						"needs_access_and_decision",
					]),
				}),
			)
			.min(1)
			.max(10),
	})
	.refine(({ from, through }) => through >= from, {
		message: "The last coverage day must be on or after the first.",
		path: ["through"],
	})
	.refine(
		({ items }) => new Set(items.map(({ path }) => path)).size === items.length,
		{
			message: "Add each source link once.",
			path: ["items"],
		},
	);

export type CoverageHandoff = z.infer<typeof CoverageHandoffSchema>;
export const COVERAGE_HANDOFF_CAPABILITY = "work.coverageHandoff";
