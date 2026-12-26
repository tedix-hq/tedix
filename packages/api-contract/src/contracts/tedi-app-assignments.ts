import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * Tedi App Assignments Contract
 * oRPC contract for managing tedi-to-app assignments
 *
 * Used by: apps/os (admin UI for linking tedis to apps)
 */

import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import * as z from "zod";
import { SuccessResponseSchema } from "../schemas/common";
import {
	AppFgaRelationsSchema,
	AssignmentIdParamSchema,
	CreateTediAppAssignmentInputSchema,
	ListAssignmentsByAppInputSchema,
	ListAssignmentsByTediInputSchema,
	PreviewManagedAssignmentsByTediInputSchema,
	ReconcileManagedAssignmentsByTediInputSchema,
	RepairTediMcpAccessBatchInputSchema,
	RunTediMcpAccessHealthWorkflowInputSchema,
	RunTediMcpAccessHealthWorkflowResultSchema,
	TediAppAssignmentManagedPreviewSchema,
	TediAppAssignmentManagedReconcileResultSchema,
	TediAppAssignmentMutationResultSchema,
	TediAppAssignmentSchema,
	TediFgaRelationsSchema,
	TediMcpAccessBatchResultSchema,
	TediMcpAccessHealthSchema,
	TediMcpAccessValidationSchema,
	UpdateTediAppAssignmentRoleInputSchema,
	ValidateTediMcpAccessBatchInputSchema,
	ValidateTediMcpAccessInputSchema,
} from "../schemas/tedi-app-assignments";

export const tediAppAssignmentsContract = oc
	.errors(baseErrors)
	.route({ tags: ["tedi-app-assignments"], prefix: "/tedi-app-assignments" })
	.router({
		/**
		 * List all tedi assignments for an app
		 */
		listByApp: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/by-app/{appId}",
				summary: "List tedi assignments for an app",
				description: "List tedis assigned to an organization-owned app.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(ListAssignmentsByAppInputSchema)
			.output(z.object({ data: z.array(TediAppAssignmentSchema) })),

		/**
		 * List all app assignments for a tedi
		 */
		listByTedi: oc
			.route({
				tags: ["REST"],
				method: "GET",
				path: "/by-tedi/{tediId}",
				summary: "List app assignments for a tedi",
				description: "List app assignments for an organization-owned tedi.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(ListAssignmentsByTediInputSchema)
			.output(z.object({ data: z.array(TediAppAssignmentSchema) })),

		/**
		 * Read the raw FGA relations held on an app.
		 *
		 * `listByApp` above answers "which of my tedis are assigned?" — it
		 * batch-checks a candidate list and can only ever return principals it
		 * already knew about. This answers the different question "what does the
		 * authorization plane actually say about this app?", including grants
		 * held by principals no candidate list contains. It fails loudly rather
		 * than reporting an empty relation set when Descope cannot be queried.
		 */
		listFgaRelationsByApp: oc
			.route({
				method: "GET",
				path: "/fga-relations/by-app/{appId}",

				summary: "List FGA relations held on an app",
				description:
					"Read the raw access relations held on an app straight from the authorization plane, including principals that no candidate list contains. Fails with an error instead of returning an empty list when Descope cannot be queried.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(ListAssignmentsByAppInputSchema)
			.output(AppFgaRelationsSchema),

		/**
		 * Read the raw FGA relations a tedi holds.
		 */
		listFgaRelationsByTedi: oc
			.route({
				method: "GET",
				path: "/fga-relations/by-tedi/{tediId}",

				summary: "List FGA relations held by a tedi",
				description:
					"Read the raw access relations a tedi holds straight from the authorization plane. Fails with an error instead of returning an empty list when Descope cannot be queried.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(ListAssignmentsByTediInputSchema)
			.output(TediFgaRelationsSchema),

		/**
		 * Preview config-driven managed assignments for a tedi.
		 */
		previewManagedByTedi: oc
			.route({
				method: "GET",
				path: "/managed/by-tedi/{tediId}",

				summary: "Preview managed app assignments for a tedi",
				description:
					"Compare the config-driven app assignments a tedi should have with the ones it holds now, and report which are missing, extra or unchanged. Read-only.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(PreviewManagedAssignmentsByTediInputSchema)
			.output(TediAppAssignmentManagedPreviewSchema),

		/**
		 * Materialize config-driven managed assignments into FGA.
		 */
		reconcileManagedByTedi: oc
			.route({
				method: "POST",
				path: "/managed/reconcile",

				summary: "Reconcile managed app assignments for a tedi",
				description:
					"Grant the missing config-driven app assignments to a tedi and, when pruning is requested, remove the extra ones. A dry run reports the changes without making them.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(ReconcileManagedAssignmentsByTediInputSchema)
			.output(TediAppAssignmentManagedReconcileResultSchema),

		/**
		 * Validate a tedi's MCP app access without repairing it.
		 */
		validateMcpAccess: oc
			.route({
				method: "POST",
				path: "/mcp-access/validate",

				summary: "Validate a tedi's MCP app access without repair",
				description:
					"Check that one tedi's MCP access to one assigned app is valid and report the result. Read-only: nothing is repaired.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(ValidateTediMcpAccessInputSchema)
			.output(TediMcpAccessValidationSchema),

		/**
		 * Validate all matching tedi MCP app assignments without repairing them.
		 */
		validateMcpAccessBatch: oc
			.route({
				method: "POST",
				path: "/mcp-access/validate-batch",

				summary: "Validate matching tedi MCP app assignments without repair",
				description:
					"Check every matching tedi-to-app MCP assignment in the organization and report the invalid ones. Read-only: nothing is repaired.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(ValidateTediMcpAccessBatchInputSchema)
			.output(TediMcpAccessBatchResultSchema),

		/**
		 * Validate matching tedi MCP app assignments and repair invalid rows.
		 */
		repairMcpAccessBatch: oc
			.route({
				method: "POST",
				path: "/mcp-access/repair-batch",

				summary: "Validate and repair invalid tedi MCP app assignments",
				description:
					"Check every matching tedi-to-app MCP assignment in the organization and repair the invalid ones. Writes to the app access records.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(RepairTediMcpAccessBatchInputSchema)
			.output(TediMcpAccessBatchResultSchema),

		/**
		 * Compact fleet health summary for tedi MCP app access.
		 */
		mcpAccessHealth: oc
			.route({
				method: "POST",
				path: "/mcp-access/health",

				summary: "Get compact tedi MCP access health",
				description:
					"Return a compact health summary of tedi MCP app access for the organization. Read-only: nothing is repaired.",
				mcp: {
					tool: "get_tedi_mcp_access_health",
					renameFrom: "mcp_access_health",
					kind: "read",
					scope: "mcp:tedis.read",
					endpointScope: true,
					approvedMachineScopes: ["tedis:read"],
				},
			})
			.input(ValidateTediMcpAccessBatchInputSchema)
			.output(TediMcpAccessHealthSchema),

		/**
		 * Start the durable MCP access-health workflow.
		 */
		runMcpAccessHealthWorkflow: oc
			.route({
				method: "POST",
				path: "/mcp-access/health/workflow",
				summary: "Run durable tedi MCP access health workflow",
				description:
					"Queue the durable MCP access-health workflow for the organization and return its workflow id. It only reports unless repair is requested, and it runs in the background after this call returns.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(RunTediMcpAccessHealthWorkflowInputSchema)
			.output(RunTediMcpAccessHealthWorkflowResultSchema),

		/**
		 * Create a new tedi-app assignment
		 */
		create: oc
			.route({
				tags: ["REST"],
				method: "POST",
				path: "" as `/${string}`,
				summary: "Assign a tedi to an app",
				description:
					"Assign an organization-owned tedi to an organization-owned app. The response carries `aihClientSync`: the FGA grant always succeeds, but the Descope AIH client sync can be `skipped` when the app has no MCP resource, and the caller must read that field rather than assume MCP access now works.",
				successStatus: 201,
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(CreateTediAppAssignmentInputSchema)
			.output(TediAppAssignmentMutationResultSchema),

		/**
		 * Delete an assignment
		 */
		delete: oc
			.route({
				tags: ["REST"],
				method: "DELETE",
				path: "/{assignmentId}",
				summary: "Remove a tedi-app assignment",
				description:
					"Remove an app assignment inside the caller's organization.",
			})
			.input(AssignmentIdParamSchema)
			.output(SuccessResponseSchema),

		/**
		 * Update the role of an assignment
		 */
		updateRole: oc
			.route({
				tags: ["REST"],
				method: "PATCH",
				path: "/{assignmentId}",
				summary: "Update assignment role",
				description:
					"Update the role of a tedi-app assignment inside the caller's organization. The response carries `aihClientSync`: re-scoping the Descope AIH client can be `skipped` when the app has no MCP resource, so the caller must read that field rather than assume the new role's scopes took effect.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(
				AssignmentIdParamSchema.extend(
					UpdateTediAppAssignmentRoleInputSchema.shape,
				),
			)
			.output(TediAppAssignmentMutationResultSchema),
	});

export type TediAppAssignmentsContract = typeof tediAppAssignmentsContract;
