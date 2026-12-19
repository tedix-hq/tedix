import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { OsBlueprintStewardTediIdSchema } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import {
	OsBlueprintUpgradeReportSchema,
	OsWorkspaceBlueprintDecisionSchema,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsBlueprintInstalledAssetsSchema } from "@tedix/api-contract/schemas/os-blueprints";
import {
	preflightBlockedErrors,
	workspaceIdInput,
} from "../schemas/os-workspace-procedure-schemas";
import { OsWorkspaceSchema } from "../schemas/os-workspaces";

export const workspaceBlueprintUpgradeContract = oc.router({
	previewBlueprintUpgrade: oc
		.route({
			method: "GET",
			path: "/workspaces/{workspaceId}/blueprint-upgrade",
			summary: "Preview a blueprint upgrade for a Tedix OS workspace",
			description:
				"Read-only compatibility report between the revision the workspace is PINNED to and a candidate revision of the same blueprint (its current revision by default). It resolves three preflights against the CALLER's organization — the stored instantiation envelope, the pinned revision re-resolved now, and the candidate resolved now — and diffs them in the platform's single preflight vocabulary, so requirement drift under an unchanged pin is reported as drift rather than blamed on the upgrade. Nothing is written and no authority is minted. A hand-created workspace, or one whose source blueprint no longer exists in this organization, fails BAD_REQUEST rather than reporting a comparison it could not make.",
		})
		.route({
			mcp: {
				tool: "preview_os_blueprint_upgrade",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(
			workspaceIdInput
				.extend({
					candidateRevisionId: z
						.string()
						.uuid()
						.optional()
						.describe(
							"Revision of the workspace's source blueprint to evaluate; defaults to that blueprint's current revision",
						),
					tediId: z
						.string()
						.uuid()
						.optional()
						.describe(
							"Tedi whose runtime profile model/runtime compatibility resolves against; without it a declared runtime requirement resolves `missing` on BOTH sides, never assumed satisfied",
						),
					stewardTediId: OsBlueprintStewardTediIdSchema.describe(
						"A tedi to steward the workspace from now on; defaults to the tedi chosen when it was instantiated, else the steward the blueprint names by slug",
					),
				})
				.strict(),
		)
		.output(z.object({ report: OsBlueprintUpgradeReportSchema })),
	decideBlueprintUpgrade: oc
		.errors(preflightBlockedErrors)
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/blueprint-upgrade",
			summary: "Apply or explicitly stay pinned on a blueprint upgrade",
			description:
				"Records the operator's explicit decision about a named candidate revision, backed by the same report previewBlueprintUpgrade returns (it is re-resolved here, so the recorded evidence is never stale). `stay_pinned` changes no pin and no app — it writes the decision, which is what separates a reviewed workspace from an unreviewed one. `apply` re-pins the workspace and reconciles its apps in ONE D1 batch: apps the candidate adds are created at revision 1, apps whose manifest changed get an appended revision, apps the candidate drops are archived, and the workspace keeps the revision it left as its rollback reference together with the preflight envelope recorded there. Before that batch an apply installs what the candidate carries as source, exactly as blueprints.instantiate does, keeping the steward chosen at instantiation unless stewardTediId names another: a missing steward tedi is created from the steward template and each missing skill asset is recorded as a DRAFT owned by the steward; these survive a later failed batch, are reused on retry, and `installed` names them. Creating them needs the caller's tedi-create and skill-write authority. Every write in the batch is fenced on the pin the decision was computed against, so a concurrent apply fails CONFLICT with nothing half-written. An apply whose candidate has an unresolvable definitional pin fails UNPROCESSABLE_CONTENT carrying the preflight; an apply the report marks not allowed (for example a changed factory contract) fails UNPROCESSABLE_CONTENT; staying pinned is always allowed, since a blocked candidate is exactly when an operator chooses to stay.",
		})
		.route({
			mcp: {
				tool: "decide_os_blueprint_upgrade",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			workspaceIdInput.extend({
				decision: z
					.enum(["apply", "stay_pinned"])
					.describe("The explicit choice being recorded"),
				candidateRevisionId: z
					.string()
					.uuid()
					.describe(
						"The revision reviewed. Required: a decision names what was looked at",
					),
				reason: z
					.string()
					.max(2000)
					.optional()
					.describe("Operator's stated reason, recorded with the decision"),
				tediId: z
					.string()
					.uuid()
					.optional()
					.describe(
						"Tedi to resolve model/runtime compatibility against; required in practice whenever the candidate declares runtime requirements",
					),
				stewardTediId: OsBlueprintStewardTediIdSchema.describe(
					"A tedi to steward the workspace from now on; defaults to the tedi chosen when it was instantiated, else the steward the blueprint names by slug",
				),
			}),
		)
		.output(
			z.object({
				workspace: OsWorkspaceSchema,
				/** The report the decision was recorded against. */
				report: OsBlueprintUpgradeReportSchema,
				decision: OsWorkspaceBlueprintDecisionSchema,
				/** The steward tedi and draft skills an apply installed from the candidate's source; null for stay_pinned. */
				installed: OsBlueprintInstalledAssetsSchema.nullable(),
			}),
		),
});
