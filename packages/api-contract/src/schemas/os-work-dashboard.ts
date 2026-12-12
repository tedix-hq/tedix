import * as z from "zod";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { APP_RUNTIME_ENTRY } from "./os-app-runtime";

export const WorkDashboardScopeSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("organization") }),
	z.strictObject({ kind: z.literal("project"), projectId: z.uuid() }),
	z.strictObject({
		kind: z.literal("epic"),
		projectId: z.uuid(),
		epicId: z.uuid(),
	}),
	z.strictObject({ kind: z.literal("goal"), objectiveId: z.uuid() }),
]);
export type WorkDashboardScope = z.infer<typeof WorkDashboardScopeSchema>;

export const WorkLeadTimeSchema = z.strictObject({
	thisWeekMs: z.number().nonnegative().nullable(),
	lastWeekMs: z.number().nonnegative().nullable(),
});

/**
 * The Work dashboard is a runtime gadget built from one blueprint. Each copy
 * keeps the blueprint's files and sets only `config.settings`: the scope it
 * shows and when quiet Work counts as stalled.
 */
export const WorkDashboardSettingsSchema = z.object({
	workView: z.literal("dashboard"),
	scope: WorkDashboardScopeSchema,
	/** Accepted work with no event for this long counts as stalled. */
	stalledAfterHours: z.number().int().min(1).max(168).default(12),
});
export type WorkDashboardConfig = z.infer<typeof WorkDashboardSettingsSchema>;

/**
 * Why a manifest's dashboard settings cannot render, or no issues when the
 * manifest is not a dashboard copy or its settings are valid. Every revision
 * write checks this so a stored copy never makes the panel refuse work.display.
 */
export function workDashboardSettingsIssues(
	manifest: unknown,
): z.core.$ZodIssue[] {
	if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
		return [];
	const { entry, config } = manifest as { entry?: unknown; config?: unknown };
	if (typeof entry !== "string" || entry.trim() !== APP_RUNTIME_ENTRY)
		return [];
	const settings =
		config && typeof config === "object" && !Array.isArray(config)
			? (config as { settings?: unknown }).settings
			: undefined;
	if (
		!settings ||
		typeof settings !== "object" ||
		Array.isArray(settings) ||
		(settings as { workView?: unknown }).workView !== "dashboard"
	)
		return [];
	const parsed = WorkDashboardSettingsSchema.safeParse(settings);
	return parsed.success ? [] : parsed.error.issues;
}

/** The dashboard settings of a runtime gadget, or null for any other gadget. */
export function workDashboardSettings(
	manifest: OsGadgetManifest,
): WorkDashboardConfig | null {
	if (manifest.entry !== APP_RUNTIME_ENTRY) return null;
	const parsed = WorkDashboardSettingsSchema.safeParse(
		manifest.config?.settings,
	);
	return parsed.success ? parsed.data : null;
}
