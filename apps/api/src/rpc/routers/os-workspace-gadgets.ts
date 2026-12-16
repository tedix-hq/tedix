import { ensureWorkspaceTediRole } from "../../services/os-workspace-tedi-role";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { upgradeStaleOutputEditor } from "../../services/os-output-editor";
import { validateAppSource } from "../../services/os-app-validation";
import { appDraftCatchUpHooks } from "../../services/os-app-draft-lifecycle";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { getPersonalResourceDelegation } from "@tedix/db/queries/personal-resource-delegations";
import {
	personalDelegationSource,
	validatePersonalRunSources,
} from "../../services/personal-resource-delegation-authority";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsDerivedResourceAccess,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import type { WorkItemExecutionPreflight } from "@tedix/api-contract/schemas/work-execution";
import { createApprovalRequest } from "@tedix/db/queries/approvals";
import {
	createOsGadgetExecution,
	getOsGadgetExecution,
} from "@tedix/db/queries/os-workspaces/executions";
import { getTediOrganizationId } from "@tedix/db/queries/tedi-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import {
	createOsGadget,
	createOsGadgetRevision,
	getOsGadget,
	getOsGadgetCode,
	getOsGadgetCodeHash,
	getOsGadgetRevision,
	listOsGadgetRevisions,
	listOsGadgets,
	restoreOsGadget,
	searchOsWorkspaceApps,
	updateOsGadget,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { osGadgetCodeSha256 } from "@tedix/db/queries/os-workspaces/gadget-code";
import { catchUpOsAppDrafts } from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import { AppRuntimeFilesSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import {
	appRuntimeCodeLength,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import { listOsWorkspaceResources } from "@tedix/db/queries/os-workspaces/resources";
import type {
	NewOsGadgetExecutionRow,
	OsGadgetExecutionRow,
} from "@tedix/db/schema/os-workspaces";
import {
	authorizeGadgetInference,
	dispatchGovernedGadgetExecution,
	dispatchedReceiptStatus,
	gadgetPreflightSubject,
	resolveGadgetExecutable,
} from "../../services/os-gadget-approval-settlement";
import { resolveWorkItemExecutionPreflight } from "../../services/work-item-execution-preflight";
import { resolveWorkspaceResourceAvailability } from "../../services/os-workspace-resource-availability";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import {
	mapGadget,
	mapGadgetExecution,
	mapGadgetRevision,
} from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { rethrowNameConflict, revisionConflict } from "./workspace-errors";
import { requireGadget, requireWorkspace } from "./workspace-guards";
import { requireOrgId } from "../org-scope";
import { assertRowDependentsClear } from "../row-dependents";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { readWorkspaceExecutionOutput } from "./os-workspace-executions";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);
const runOs = authed.use(AUTHZ.osRun);

export const gadgetsSearch = readOs.gadgets.search.handler(
	async ({ input, context }) => {
		const { resolveOsWorkspaceViewer } =
			await import("../../services/os-workspace-visibility");
		return {
			items: await searchOsWorkspaceApps(
				queryDb(context),
				requireOrgId(context),
				await resolveOsWorkspaceViewer(context),
				input,
			),
		};
	},
);

export const gadgetsList = readOs.gadgets.list.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const rows = await listOsGadgets(
			queryDb(context),
			workspace.organizationId,
			{
				workspaceId: workspace.id,
				status: input.status,
				limit: input.limit + 1,
				offset: input.offset,
			},
		);
		return {
			items: rows.slice(0, input.limit).map(mapGadget),
			truncated: rows.length > input.limit,
			nextOffset:
				rows.length > input.limit ? (input.offset ?? 0) + input.limit : null,
		};
	},
);

export const gadgetsCreate = authorOs.gadgets.create.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		try {
			const row = await createOsGadget(queryDb(context), {
				id: crypto.randomUUID(),
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
				name: input.name,
				description: input.description ?? null,
				status: "active",
				currentRevisionId: null,
				createdByKind: creator.kind,
				createdById: creator.id,
				createdAt: now,
				updatedAt: now,
			});
			return { gadget: mapGadget(row) };
		} catch (error) {
			rethrowNameConflict(
				error,
				"An app with this name already exists in the workspace",
			);
		}
	},
);

export const gadgetsGet = readOs.gadgets.get.handler(
	async ({ input, context }) => {
		let gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		let currentRevision = gadget.currentRevisionId
			? await getOsGadgetRevision(queryDb(context), {
					organizationId: gadget.organizationId,
					revisionId: gadget.currentRevisionId,
				})
			: undefined;
		// A stale Doc, Sheet or Slides editor is brought current before it is
		// served, wherever the gadget was opened from; anything else answers
		// with the revision it found.
		if (currentRevision) {
			const upgraded = await upgradeStaleOutputEditor(
				context,
				gadget,
				currentRevision,
			);
			if (upgraded) {
				gadget = upgraded.gadget;
				currentRevision = upgraded.revision;
			}
		}
		return {
			gadget: mapGadget(gadget),
			currentRevision: currentRevision
				? mapGadgetRevision(currentRevision)
				: null,
		};
	},
);

export const gadgetsRevise = authorOs.gadgets.revise.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const creator = resolveCreator(context);
		const db = queryDb(context);
		const revisionId = crypto.randomUUID();
		// A runtime app is its code: the files and the manifest land together or
		// not at all, and no other kind of app may smuggle code in.
		const runtimeApp = isAppRuntimeManifest(input.manifest);
		if (runtimeApp && !input.files)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A runtime app revision needs its files (server.js and client.js)",
			);
		if (!runtimeApp && input.files)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a tedix:runtime/v1 app carries source files",
			);
		if (runtimeApp && input.files)
			await validateAppSource(
				context.env,
				input.files,
				input.manifest.config?.compatibilityDate,
			);
		const result = await createOsGadgetRevision(db, {
			id: revisionId,
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
			manifest: JSON.stringify(input.manifest),
			sourceArtifactRef: input.sourceArtifactRef ?? null,
			createdByKind: creator.kind,
			createdById: creator.id,
			expectedRevision: input.expectedRevision,
			code: input.files
				? {
						files: JSON.stringify(input.files),
						codeLength: appRuntimeCodeLength(input.files),
					}
				: undefined,
		});
		if (!result.ok) {
			if (result.reason === "gadget_not_found") {
				throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
			}
			const [latest] = await listOsGadgetRevisions(
				db,
				{ organizationId: gadget.organizationId, gadgetId: gadget.id },
				{ limit: 1 },
			);
			throw revisionConflict(
				"Gadget",
				input.expectedRevision ?? 0,
				latest?.revision ?? null,
			);
		}
		if (runtimeApp)
			await catchUpOsAppDrafts(
				db,
				{
					organizationId: gadget.organizationId,
					workspaceId: gadget.workspaceId,
					gadgetId: gadget.id,
				},
				appDraftCatchUpHooks(context.env),
			);
		const advanced = await getOsGadget(db, {
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
		});
		return {
			gadget: mapGadget(advanced ?? gadget),
			revision: mapGadgetRevision(result.revision),
		};
	},
);

export const gadgetsGetCode = readOs.gadgets.getCode.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const db = queryDb(context);
		const revisionId = input.revisionId ?? gadget.currentRevisionId;
		if (!revisionId) return { code: null };
		const revision = await getOsGadgetRevision(db, {
			organizationId: gadget.organizationId,
			revisionId,
		});
		if (!revision || revision.gadgetId !== gadget.id)
			throw createError(ErrorCodes.NOT_FOUND, "OS app revision not found");
		const scope = {
			organizationId: gadget.organizationId,
			revisionId: revision.id,
		};
		// A caller that already holds these files gets the hash alone; the
		// files themselves are not read from the database.
		if (input.knownFilesSha256?.length) {
			const known = await getOsGadgetCodeHash(db, scope);
			if (!known) return { code: null };
			if (
				known.filesSha256 &&
				input.knownFilesSha256.includes(known.filesSha256)
			)
				return {
					manifest: mapGadgetRevision(revision).manifest,
					code: {
						revisionId: revision.id,
						revision: revision.revision,
						filesSha256: known.filesSha256,
						codeLength: known.codeLength,
						createdAt: known.createdAt,
					},
				};
		}
		const row = await getOsGadgetCode(db, scope);
		if (!row) return { code: null };
		return {
			manifest: mapGadgetRevision(revision).manifest,
			code: {
				revisionId: revision.id,
				revision: revision.revision,
				filesSha256: row.filesSha256 ?? (await osGadgetCodeSha256(row.files)),
				files: AppRuntimeFilesSchema.parse(JSON.parse(row.files)),
				codeLength: row.codeLength,
				createdAt: row.createdAt,
			},
		};
	},
);

export const gadgetsArchive = authorOs.gadgets.archive.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		await assertRowDependentsClear(
			context,
			{
				kind: "gadget",
				workspaceId: gadget.workspaceId,
				id: gadget.id,
				orgId: gadget.organizationId,
				noun: "app",
				action: "archived",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		const row = await updateOsGadget(
			queryDb(context),
			{ organizationId: gadget.organizationId, gadgetId: gadget.id },
			{ status: "archived" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		}
		return { gadget: mapGadget(row) };
	},
);

export const gadgetsRestore = authorOs.gadgets.restore.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const row = await restoreOsGadget(queryDb(context), {
			organizationId: gadget.organizationId,
			gadgetId: gadget.id,
		});
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
		}
		return { gadget: mapGadget(row) };
	},
);

export const gadgetsRename = authorOs.gadgets.rename.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		try {
			const row = await updateOsGadget(
				queryDb(context),
				{ organizationId: gadget.organizationId, gadgetId: gadget.id },
				{ name: input.name },
			);
			if (!row) {
				throw createError(ErrorCodes.NOT_FOUND, "OS app not found");
			}
			return { gadget: mapGadget(row) };
		} catch (error) {
			rethrowNameConflict(
				error,
				"An app with this name already exists in the workspace",
			);
		}
	},
);

// =============================================================================
// GOVERNED GADGET EXECUTION — dispatch through skill-runtime
// =============================================================================

/**
 * Deterministic execution id for a caller idempotency key, mirroring
 * skill-runtime's `deriveIdempotentRunId` (SHA-256 → UUID-shaped, version 8):
 * the execution id IS the dispatched run id, so a duplicate key derives the
 * same receipt identity here and the same run identity in the runtime.
 */
async function deriveGadgetExecutionId(input: {
	orgId: string;
	gadgetId: string;
	runtimeEnvironment: string;
	approvalMode: "policy" | "required";
	idempotencyKey: string;
}): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			[
				"os-gadget-execution",
				input.orgId,
				input.gadgetId,
				`runtime-environment:${input.runtimeEnvironment}`,
				`approval-mode:${input.approvalMode}`,
				input.idempotencyKey,
			].join("\0"),
		),
	);
	const bytes = new Uint8Array(digest).slice(0, 16);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The template's owned-tedi guard: the tedi must live in the caller's organization. */
async function requireOwnedTedi(
	context: BaseContext,
	tediId: string,
	organizationId: string,
): Promise<void> {
	const tediOrganizationId = await getTediOrganizationId(context.db, tediId);
	if (tediOrganizationId !== organizationId) {
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found");
	}
}

/**
 * Park a governed run for human approval as a REAL approval card.
 *
 * The shared approval Workflow is the durable continuation owner. A resolver
 * only flips the D1 approval latch and signals that Workflow; the Workflow
 * rechecks policy and budget, claims this exact receipt, and resumes it without
 * a second browser or API action.
 */
async function parkGadgetApproval(
	context: BaseContext,
	params: {
		executionId: string;
		orgId: string;
		tediId: string;
		gadgetId: string;
		gadgetName: string;
		skillSlug: string;
	},
): Promise<string> {
	const id = crypto.randomUUID();
	const now = new Date();
	const ttlHours = 72;
	const workflowId = `approval-${id}`;
	await createApprovalRequest(context.db, {
		id,
		tediId: params.tediId,
		orgId: params.orgId,
		actionType: "os_gadget_execution",
		description: `Gadget "${params.gadgetName}" requests dispatch of skill ${params.skillSlug} (execution ${params.executionId})`,
		payload: {
			executionId: params.executionId,
			gadgetId: params.gadgetId,
			skillSlug: params.skillSlug,
		},
		createdAt: now.toISOString(),
		expiresAt: new Date(
			now.getTime() + ttlHours * 60 * 60 * 1000,
		).toISOString(),
		workflowId,
	});
	try {
		await context.env.APPROVAL_WORKFLOW?.create({
			id: workflowId,
			params: {
				approvalRequestId: id,
				tediId: params.tediId,
				orgId: params.orgId,
				ttlHours,
			},
		});
	} catch (error) {
		console.error("Failed to start gadget approval workflow", {
			exception: safeExceptionTopology(error),
		});
	}
	return id;
}

export const gadgetsRun = runOs.gadgets.run.handler(
	async ({ input, context }) => {
		const gadget = await requireGadget(
			context,
			input.workspaceId,
			input.gadgetId,
		);
		const workspace = await requireWorkspace(context, input.workspaceId);
		const creator = resolveCreator(context);
		const db = queryDb(context);
		const orgId = gadget.organizationId;

		// Deterministic receipt identity: a caller idempotencyKey derives the
		// execution id, so a duplicate admission returns the recorded receipt
		// instead of admitting (and paying for) the run twice.
		const executionId = input.idempotencyKey
			? await deriveGadgetExecutionId({
					orgId,
					gadgetId: gadget.id,
					runtimeEnvironment: context.env.ENVIRONMENT,
					approvalMode: input.approvalMode,
					idempotencyKey: input.idempotencyKey,
				})
			: crypto.randomUUID();
		if (input.idempotencyKey) {
			const existing = await getOsGadgetExecution(db, {
				organizationId: orgId,
				executionId,
			});
			if (existing && existing.gadgetId === gadget.id) {
				return {
					execution: mapGadgetExecution(
						await readWorkspaceExecutionOutput(context, existing),
					),
				};
			}
		}

		const reasons: string[] = [];
		if (gadget.status !== "active") {
			reasons.push("app is archived");
		}
		const revision = gadget.currentRevisionId
			? await getOsGadgetRevision(db, {
					organizationId: orgId,
					revisionId: gadget.currentRevisionId,
				})
			: undefined;
		if (!revision) {
			reasons.push("app has no revision to run");
		}
		const manifest = revision
			? OsGadgetManifestSchema.parse(JSON.parse(revision.manifest))
			: null;
		const declared = manifest?.capabilities ?? [];
		const requested = input.capabilities ?? declared;
		for (const capability of new Set(requested)) {
			if (!declared.includes(capability)) {
				reasons.push(`undeclared capability: ${capability}`);
			}
		}
		const declaredResourceGrants = manifest?.resourceGrants ?? [];
		const executable = manifest
			? await resolveGadgetExecutable(context, orgId, manifest)
			: "App has no executable revision";
		const grantedResources: Array<
			OsDerivedResourceAccess & { slot: string; name: string }
		> = [];
		if (declaredResourceGrants.length > 0) {
			const resources = await listOsWorkspaceResources(db, {
				organizationId: orgId,
				workspaceId: gadget.workspaceId,
				status: "active",
				limit: 200,
			});
			const resourcesBySlot = new Map(
				resources
					.filter((resource) => resource.slot)
					.map((resource) => [resource.slot, resource]),
			);
			let personalDelegationRows:
				| Promise<Awaited<ReturnType<typeof getPersonalResourceDelegation>>[]>
				| undefined;
			for (const grant of declaredResourceGrants) {
				const resource = resourcesBySlot.get(grant.slot);
				if (!resource) {
					reasons.push(`resource slot ${grant.slot} has no active selection`);
					continue;
				}
				if (resource.connectionScope === "user") {
					try {
						if (typeof executable === "string")
							throw baseErrorConstructors.BAD_REQUEST({ message: executable });
						personalDelegationRows ??= Promise.all(
							input.resourceDelegationIds.map((id) =>
								getPersonalResourceDelegation(context.db, {
									organizationId: orgId,
									id,
								}),
							),
						);
						const rows = await personalDelegationRows;
						const matching = rows.filter(
							(row) =>
								row?.resourceId === resource.id &&
								row.workspaceId === resource.workspaceId &&
								row.tediId === input.tediId &&
								row.skillId === executable.skill.id,
						);
						if (
							matching.length !== 1 ||
							!matching[0] ||
							grant.operations.some(
								(operation) => !matching[0]!.operations.includes(operation),
							)
						)
							throw baseErrorConstructors.BAD_REQUEST({
								message:
									"Select exactly one valid personal resource consent covering this app grant",
							});
						const source = {
							...personalDelegationSource(matching[0]),
							operations: grant.operations,
						};
						await validatePersonalRunSources(context, {
							tediId: input.tediId,
							skillId: executable.skill.id,
							resourceAccessEnvelope: { version: 1, sources: [source] },
						});
						grantedResources.push({
							...source,
							slot: grant.slot,
							name: resource.name,
						});
					} catch (error) {
						reasons.push(
							`resource slot ${grant.slot}: ${error instanceof Error ? error.message : "personal consent denied"}`,
						);
					}
					continue;
				}
				const availability = await resolveWorkspaceResourceAvailability(
					context,
					{
						...resource,
						requiredScopes: JSON.parse(resource.requiredScopes) as string[],
					},
				);
				if (availability.status !== "available") {
					reasons.push(
						`resource slot ${grant.slot} is unavailable: ${availability.status}`,
					);
					continue;
				}
				grantedResources.push({
					workspaceResourceId: resource.id,
					workspaceId: resource.workspaceId,
					slot: grant.slot,
					providerId: resource.providerId,
					connectionScope: "tenant",
					requiredScopes: JSON.parse(resource.requiredScopes) as string[],
					resourceType: resource.resourceType,
					providerResourceId: resource.providerResourceId,
					name: resource.name,
					operations: grant.operations,
				});
			}
		}

		const baseReceipt = {
			id: executionId,
			organizationId: orgId,
			workspaceId: gadget.workspaceId,
			gadgetId: gadget.id,
			revisionId: revision?.id ?? null,
			revision: revision?.revision ?? null,
			input: input.input === undefined ? null : JSON.stringify(input.input),
			tediId: input.tediId,
			workItemId: input.workItemId ?? null,
			runtimeEnvironment: context.env.ENVIRONMENT ?? null,
			agentSessionId: context.externalAgentSessionId ?? null,
			createdByKind: creator.kind,
			createdById: creator.id,
			createdAt: new Date().toISOString(),
			resourceAccessEnvelope: JSON.stringify({
				version: 1,
				sources: grantedResources.map(
					({ slot: _slot, name: _name, ...source }) => source,
				),
			}),
		};

		/** Insert the receipt; a concurrent duplicate of the same idempotent id resolves to the first admission's receipt. */
		const persistReceipt = async (
			receipt: NewOsGadgetExecutionRow,
		): Promise<OsGadgetExecutionRow> => {
			try {
				return await createOsGadgetExecution(db, receipt);
			} catch (error) {
				if (isUniqueConstraintError(error)) {
					const existing = await getOsGadgetExecution(db, {
						organizationId: orgId,
						executionId,
					});
					if (existing && existing.gadgetId === gadget.id) return existing;
				}
				throw error;
			}
		};

		const denyReceipt = async (
			denialReasons: string[],
			decisions?: WorkItemExecutionPreflight["decisions"],
		) => {
			const row = await persistReceipt({
				...baseReceipt,
				status: "denied",
				grantedCapabilities: JSON.stringify([]),
				policyDecision: JSON.stringify({
					allowed: false,
					reasons: denialReasons,
					...(decisions ? { decisions } : {}),
				}),
			});
			return { execution: mapGadgetExecution(row) };
		};

		// Fast local denial — manifest-level failures deny before governed
		// capability, policy, and budget resolution.
		if (reasons.length > 0 || !manifest) {
			return denyReceipt(
				reasons.length > 0 ? reasons : ["app has no revision to run"],
			);
		}
		if (!revision) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Runnable app revision disappeared after admission",
			);
		}

		// ---- Governed dispatch: the gadget run IS a skill-runtime run ----
		await requireOwnedTedi(context, input.tediId, orgId);
		if (input.workItemId) {
			const workItem = await getWorkItemById(context.db, input.workItemId);
			if (!workItem || workItem.orgId !== orgId) {
				throw createError(ErrorCodes.NOT_FOUND, "Work Item not found");
			}
		}

		if (typeof executable === "string") {
			return denyReceipt([executable]);
		}

		// Capability/policy/approval preflight via the shared work-item execution
		// machinery, on a synthetic subject derived from the gadget manifest.
		const preflight = await resolveWorkItemExecutionPreflight({
			db: context.db,
			env: context.env,
			workItem: gadgetPreflightSubject({
				subjectId: input.workItemId ?? executionId,
				orgId,
				tediId: input.tediId,
				requestedCapabilities: requested,
			}),
		});
		if (
			preflight.status === "blocked" ||
			preflight.status === "not_configured"
		) {
			return denyReceipt(
				preflight.blockingReasons.length > 0
					? preflight.blockingReasons
					: ["capability preflight blocked the dispatch"],
				preflight.decisions,
			);
		}
		if (
			preflight.status === "needs_approval" ||
			input.approvalMode === "required"
		) {
			const approvalRequestId = await parkGadgetApproval(context, {
				executionId,
				orgId,
				tediId: input.tediId,
				gadgetId: gadget.id,
				gadgetName: gadget.name,
				skillSlug: executable.slug,
			});
			const row = await persistReceipt({
				...baseReceipt,
				status: "awaiting_approval",
				approvalRequestId,
				grantedCapabilities: JSON.stringify(requested),
				policyDecision: JSON.stringify({
					allowed: false,
					reasons: [
						input.approvalMode === "required"
							? "the caller requires explicit human approval before dispatch"
							: "the active policy requires human approval before autonomous dispatch",
					],
					decisions: preflight.decisions,
				}),
			});
			return { execution: mapGadgetExecution(row) };
		}

		// Inference-budget admission; a denial is a receipt, not an exception.
		const budget = await authorizeGadgetInference(context, {
			orgId,
			tediId: input.tediId,
			runtimeProfileId: preflight.runtimeProfile?.id ?? null,
			executionId,
		});
		if (!budget.allowed) {
			return denyReceipt(
				[`billing_denied: ${budget.code}`],
				preflight.decisions,
			);
		}
		// The run is admitted, so this tedi works in the Workspace from now on. A
		// parked run records no role, not even when its approval resumes it.
		await ensureWorkspaceTediRole(context, {
			organizationId: orgId,
			workspaceId: workspace.id,
			tediId: input.tediId,
			note: "App run executor",
		});

		// Dispatch through skill-runtime — the receipt id IS the run id, so the
		// runtime's own admission dedupes an idempotent retry onto the same run.
		const dispatched = await dispatchGovernedGadgetExecution(context, {
			executionId,
			orgId,
			tediId: input.tediId,
			workItemId: input.workItemId ?? null,
			executable,
			input: input.input,
			idempotencyKey: input.idempotencyKey ?? crypto.randomUUID(),
			resourceAccessEnvelope: OsDerivedAccessEnvelopeSchema.parse(
				JSON.parse(baseReceipt.resourceAccessEnvelope),
			),
			contextEnvelope: {
				version: 1,
				organizationId: orgId,
				workspace: { id: workspace.id, name: workspace.name },
				gadget: {
					id: gadget.id,
					name: gadget.name,
					revisionId: revision.id,
					revision: revision.revision,
				},
				resources: grantedResources.map(
					({
						slot,
						providerId,
						resourceType,
						providerResourceId,
						name,
						operations,
					}) => ({
						slot,
						providerId,
						resourceType,
						providerResourceId,
						name,
						operations,
					}),
				),
			},
		});
		const row = await persistReceipt({
			...baseReceipt,
			status: dispatchedReceiptStatus(dispatched.status),
			grantedCapabilities: JSON.stringify(requested),
			policyDecision: JSON.stringify({
				allowed: true,
				reasons: [],
				decisions: preflight.decisions,
			}),
			runId: dispatched.runId,
			workflowInstanceId: dispatched.workflowInstanceId ?? null,
			executionEpoch: dispatched.executionEpoch ?? 0,
			billingReservationId: budget.reservationId,
		});
		return { execution: mapGadgetExecution(row) };
	},
);
