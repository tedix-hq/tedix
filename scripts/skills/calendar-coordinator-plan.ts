import { createHash } from "node:crypto";
import type { OsBlueprintResourceRequirementSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import type { z } from "zod";
import type { InstallOptions } from "./calendar-coordinator-options";

export type OsBlueprintResourceRequirement = z.infer<
	typeof OsBlueprintResourceRequirementSchema
>;
export type Assets = { content: string; workflow: string };
const GOOGLE_EVENTS = "https://www.googleapis.com/auth/calendar.events";
const GOOGLE_LIST =
	"https://www.googleapis.com/auth/calendar.calendarlist.readonly";
export const METHOD = "reconcile_calendar_subscription";
export function sourceHash(source: string): string {
	return createHash("sha256").update(source, "utf8").digest("hex");
}
export function installPlan(options: InstallOptions, assets: Assets) {
	const manifest = parseCapabilityManifest(assets.content);
	if (
		manifest.network ||
		manifest.mcp.os?.length !== 1 ||
		manifest.mcp.os[0] !== METHOD ||
		Object.keys(manifest.mcp).length !== 1
	)
		throw new Error(
			"Asset must declare only the canonical reconciliation method and no direct network access",
		);
	if (!assets.workflow.trim()) throw new Error("Workflow source is required");
	const resources: OsBlueprintResourceRequirement[] = [];
	for (const [kind, provider, count, scopes] of [
		[
			"google",
			options.googleProvider,
			options.googleCalendars,
			[GOOGLE_EVENTS, GOOGLE_LIST],
		],
		[
			"outlook",
			options.outlookProvider,
			options.outlookCalendars,
			["Calendars.ReadWrite"],
		],
	] as const) {
		if (!provider) continue;
		for (let index = 1; index <= count; index++)
			resources.push({
				slot: `${kind}_calendar_${index}`,
				providerId: provider,
				tokenScope: "user",
				resourceType: "calendar",
				label: `${kind === "google" ? "Google" : "Outlook"} calendar ${index}`,
				scopes: [...scopes],
			});
	}
	return {
		mode: options.apply ? "apply" : "dry_run",
		organizationId: options.organizationId,
		workerId: options.workerId,
		slug: options.slug,
		blueprintName: `Calendar coordinator · ${options.slug}`,
		workflowSha256: sourceHash(assets.workflow),
		resources,
		steps: [
			"Verify worker, provider and tool catalog",
			"Create a new worker-owned draft",
			"Apply explicit operator lifecycle review",
			"Read back exact owner, revision and source",
			"Create, pin and publish an organization-local Blueprint",
		],
		next: "Instantiate the Blueprint, connect and select named calendars, grant finite consent, preview, then enable automation in the workspace",
	};
}
