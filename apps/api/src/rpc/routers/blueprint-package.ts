import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsBlueprintDefinition,
	parseStoredOsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import {
	type OsBlueprintUpgradeReport,
	type OsWorkspaceBlueprintDecision,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	getOsBlueprint,
	getOsBlueprintRevision,
	importOsBlueprint,
} from "@tedix/db/queries/os-workspaces/blueprints";
import {
	applyOsBlueprintUpgrade,
	type OsBlueprintUpgradeGadgetInsert,
	type OsBlueprintUpgradeGadgetSync,
	recordOsWorkspaceBlueprintDecision,
} from "@tedix/db/queries/os-workspaces/upgrade";
import { getOrganizationDisplayName } from "@tedix/db/queries/organizations/records";
import { getOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import { listOsGadgets } from "@tedix/db/queries/os-workspaces/gadgets";
import type {
	OsBlueprintRevisionRow,
	OsBlueprintRow,
} from "@tedix/db/schema/os-blueprints";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { canonicalJson } from "../../lib/blueprint-digest";
import { chosenStewardTediId } from "../../services/blueprint-steward-decisions";
import {
	installBlueprintPortableAssets,
	linkBlueprintPortableAssets,
} from "../../services/os-blueprint-portable-assets";
import {
	buildForkLineage,
	buildOsBlueprintExport,
	verifyOsBlueprintExport,
} from "../../services/os-blueprint-portability";
import {
	resolveOsBlueprintUpgradeReport,
	summarizeOsBlueprintUpgradeReport,
} from "../../services/os-blueprint-upgrade";
import {
	mapBlueprint,
	mapBlueprintRevision,
	mapWorkspace,
	parseInstantiationPreflight,
} from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { rethrowNameConflict } from "./workspace-errors";
import { requireBlueprint, requireWorkspace } from "./workspace-guards";
import { requireInstantiablePreflight } from "./blueprint-preflight";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);
const publishOs = authed.use(AUTHZ.osPublish);

/** Read one revision of a blueprint the caller's organization owns, bound to that blueprint. */
async function requireBlueprintRevision(
	context: BaseContext,
	blueprint: OsBlueprintRow,
	revisionId: string,
): Promise<OsBlueprintRevisionRow> {
	const revisionRow = await getOsBlueprintRevision(queryDb(context), {
		organizationId: blueprint.organizationId,
		revisionId,
	});
	// Org-scoped by the query AND pinned to this blueprint: a revision id that
	// belongs to a different blueprint of the same tenant is not this
	// blueprint's revision, and must not resolve here.
	if (!revisionRow || revisionRow.blueprintId !== blueprint.id) {
		throw createError(ErrorCodes.NOT_FOUND, "OS blueprint revision not found");
	}
	return revisionRow;
}

export const blueprintsExport = readOs.blueprints.export.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const revisionId = input.revisionId ?? blueprint.currentRevisionId;
		if (!revisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Blueprint has no revision to export; record one with blueprints.revise first",
			);
		}
		const revisionRow = await requireBlueprintRevision(
			context,
			blueprint,
			revisionId,
		);
		return {
			export: await buildOsBlueprintExport({
				blueprint,
				revision: revisionRow,
				// The PARSED definition: the envelope carries the declared schema, not
				// whatever bytes the column happens to hold.
				definition: parseStoredOsBlueprintDefinition(revisionRow.definition),
				organizationName:
					(await getOrganizationDisplayName(
						context.db,
						blueprint.organizationId,
					)) ?? null,
				exportedByKind: resolveCreator(context).kind,
				exportedAt: new Date().toISOString(),
			}),
		};
	},
);

export const blueprintsImport = authorOs.blueprints.import.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const envelope = input.export;
		// Validate BEFORE persisting: the contract already rejected an envelope
		// with unknown keys, and this proves the recorded digest actually
		// describes the definition the envelope carries — without it the lineage
		// digest would name an ancestor whose content is not present.
		const verified = await verifyOsBlueprintExport(envelope);
		if (!verified.ok) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Export envelope digest does not match its definition (declared ${verified.expected}, computed ${verified.actual})`,
			);
		}
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		const blueprintId = crypto.randomUUID();
		const revisionId = crypto.randomUUID();
		try {
			const result = await importOsBlueprint(queryDb(context), {
				blueprint: {
					id: blueprintId,
					organizationId,
					name: input.name ?? envelope.blueprint.name,
					description: envelope.blueprint.description,
					// An import never inherits the source's lifecycle or catalog
					// decision: it lands as a private draft the importer reviews and
					// publishes, so it can never republish another org's blueprint.
					status: "draft",
					visibility: "org",
					currentRevisionId: revisionId,
					// The envelope's `source` is CALLER-SUPPLIED. Its digest proves the
					// envelope is self-consistent, not that the named organization ever
					// published that revision — an importer can name any org and any
					// real ids. Recorded as an assertion, never as proof.
					lineage: JSON.stringify(
						buildForkLineage(
							{ ...envelope.source, attested: false },
							envelope.lineage,
						),
					),
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					updatedAt: now,
				},
				revision: {
					id: revisionId,
					organizationId,
					blueprintId,
					revision: 1,
					// The PARSED definition, re-serialized — never the submitted bytes.
					// Copying raw bytes is how unvalidated keys previously crossed a
					// tenant boundary and landed persisted while being invisible in the
					// response (zod strips them on the way out).
					definition: JSON.stringify(envelope.definition),
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					publishedAt: null,
				},
			});
			return {
				blueprint: mapBlueprint(result.blueprint),
				revision: mapBlueprintRevision(result.revision),
			};
		} catch (error) {
			rethrowNameConflict(
				error,
				"A template with this name already exists in the organization; import it under a different name",
			);
		}
	},
);

/**
 * Everything an upgrade preview or decision needs, resolved read-only: the
 * workspace, the blueprint it came from, the revision it is pinned to, the
 * candidate revision, and the compatibility report between them.
 *
 * Every read binds `organizationId` — the CALLER's, passed in explicitly rather
 * than read back off the workspace row, so the tenant fence never depends on a
 * column of the record being fenced. The revisions are additionally pinned to
 * the blueprint the workspace records, so a hand-created workspace, a deleted
 * blueprint, or a revision belonging to some other blueprint all fail here
 * rather than producing a comparison that was never made.
 */
async function resolveWorkspaceUpgrade(
	context: BaseContext,
	organizationId: string,
	input: {
		workspaceId: string;
		candidateRevisionId?: string;
		tediId?: string;
		stewardTediId?: string;
	},
): Promise<{
	workspace: OsWorkspaceRow;
	blueprint: OsBlueprintRow;
	pinnedRevision: OsBlueprintRevisionRow;
	pinnedDefinition: OsBlueprintDefinition;
	candidateRevision: OsBlueprintRevisionRow;
	candidateDefinition: OsBlueprintDefinition;
	report: OsBlueprintUpgradeReport;
	stewardTediId: string | null;
}> {
	const workspace = await requireWorkspace(context, input.workspaceId);
	if (
		!workspace.sourceBlueprintId ||
		!workspace.sourceBlueprintRevisionId ||
		workspace.sourceBlueprintRevisionNumber === null
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This workspace was not instantiated from a blueprint, so there is no pinned revision to upgrade from",
		);
	}
	const blueprint = await getOsBlueprint(queryDb(context), {
		organizationId,
		blueprintId: workspace.sourceBlueprintId,
	});
	if (!blueprint) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The blueprint this workspace was instantiated from no longer exists in this organization; there is nothing to compare against",
		);
	}
	const pinnedRevision = await requireBlueprintRevision(
		context,
		blueprint,
		workspace.sourceBlueprintRevisionId,
	);
	if (!blueprint.currentRevisionId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The source blueprint has no current revision to compare against",
		);
	}
	const candidateRevision = await requireBlueprintRevision(
		context,
		blueprint,
		input.candidateRevisionId ?? blueprint.currentRevisionId,
	);
	const pinnedDefinition = parseStoredOsBlueprintDefinition(
		pinnedRevision.definition,
	);
	const candidateDefinition = parseStoredOsBlueprintDefinition(
		candidateRevision.definition,
	);
	const preflightAtInstantiation = parseInstantiationPreflight(
		workspace.instantiationPreflight,
	);
	// A workspace keeps the steward it was bound to unless the caller names
	// another; a slug lookup could otherwise create or pick a different tedi.
	const stewardTediId =
		input.stewardTediId ?? chosenStewardTediId(preflightAtInstantiation);
	const report = await resolveOsBlueprintUpgradeReport({
		db: context.db,
		env: context.env,
		organizationId,
		workspaceId: workspace.id,
		blueprintId: blueprint.id,
		pinned: {
			id: pinnedRevision.id,
			revision: pinnedRevision.revision,
			definition: pinnedDefinition,
		},
		candidate: {
			id: candidateRevision.id,
			revision: candidateRevision.revision,
			definition: candidateDefinition,
		},
		preflightAtInstantiation,
		tediId: input.tediId ?? null,
		stewardTediId,
		ownerUserId:
			context.authType === "user" ? (context.user?.sub ?? null) : null,
	});
	return {
		workspace,
		blueprint,
		pinnedRevision,
		pinnedDefinition,
		candidateRevision,
		candidateDefinition,
		report,
		stewardTediId,
	};
}

export const workspacesPreviewBlueprintUpgrade =
	readOs.workspaces.previewBlueprintUpgrade.handler(
		async ({ input, context }) => {
			const { report } = await resolveWorkspaceUpgrade(
				context,
				requireOrgId(context),
				input,
			);
			return { report };
		},
	);

/**
 * D1 executes a batch as one transaction; an upgrade whose reconcile plan needs
 * more statements than this is not an upgrade, it is a re-instantiation. Two
 * statements per added gadget, up to two per synced gadget, one per archived
 * gadget, plus the workspace re-pin.
 */
const MAX_UPGRADE_STATEMENTS = 120;

/**
 * How many of a workspace's gadgets the reconcile reads. It matches the cap
 * `listOsGadgets` enforces, so a full page means the read was truncated — see
 * the refusal at the call site.
 */
const WORKSPACE_GADGET_READ_LIMIT = 500;

export const workspacesDecideBlueprintUpgrade =
	publishOs.workspaces.decideBlueprintUpgrade.handler(
		async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const resolved = await resolveWorkspaceUpgrade(
				context,
				organizationId,
				input,
			);
			const { workspace, report, candidateRevision } = resolved;
			const creator = resolveCreator(context);
			const now = new Date().toISOString();
			const summary = summarizeOsBlueprintUpgradeReport(report);
			const pinnedRevisionId = workspace.sourceBlueprintRevisionId as string;
			const pinnedRevisionNumber =
				workspace.sourceBlueprintRevisionNumber as number;
			const db = queryDb(context);

			if (input.decision === "stay_pinned") {
				// A recorded review that moves nothing. This is the whole point of the
				// branch: "we looked at revision N and chose to stay" is a fact a
				// reader can find, which the absence of an upgrade can never state.
				const decision: OsWorkspaceBlueprintDecision = {
					version: 1,
					decision: "stay_pinned",
					decidedAt: now,
					decidedByKind: creator.kind,
					reviewedRevisionId: candidateRevision.id,
					reviewedRevision: candidateRevision.revision,
					pinnedRevisionId,
					pinnedRevision: pinnedRevisionNumber,
					reason: input.reason ?? null,
					summary,
				};
				const row = await recordOsWorkspaceBlueprintDecision(db, {
					organizationId,
					workspaceId: workspace.id,
					expectedRevisionId: pinnedRevisionId,
					blueprintDecision: JSON.stringify(decision),
					now,
				});
				if (!row) {
					throw createError(
						ErrorCodes.CONFLICT,
						"The workspace moved to a different blueprint revision while the decision was being recorded; re-read the preview and decide again",
					);
				}
				return {
					workspace: mapWorkspace(row),
					report,
					decision,
					installed: null,
				};
			}

			if (report.upToDate) {
				throw createError(
					ErrorCodes.CONFLICT,
					"The workspace is already pinned to this revision; record a stay_pinned decision to note the review instead",
				);
			}
			// The same gate instantiation uses, against the candidate resolved in
			// THIS organization — an upgrade may not materialize a pin that does not
			// resolve here.
			requireInstantiablePreflight(report.candidatePreflightNow);
			if (!report.applyAllowed) {
				throw createError(
					ErrorCodes.UNPROCESSABLE_CONTENT,
					`This upgrade cannot be applied: ${report.blockingReasons.join("; ")}`,
				);
			}

			const existing = await listOsGadgets(db, organizationId, {
				workspaceId: workspace.id,
				limit: WORKSPACE_GADGET_READ_LIMIT,
			});
			if (existing.length >= WORKSPACE_GADGET_READ_LIMIT) {
				// The reconcile decides which gadgets are new and which the candidate
				// dropped by comparing the declaration against THIS list. A truncated
				// list would make it archive gadgets it simply did not read, so refuse
				// rather than act on a partial view.
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`This workspace carries at least ${WORKSPACE_GADGET_READ_LIMIT} apps, more than an upgrade can reconcile in one pass; instantiate the revision as a new workspace instead`,
				);
			}
			const existingByName = new Map(existing.map((row) => [row.name, row]));
			const declaredNames = new Set<string>();
			const added: OsBlueprintUpgradeGadgetInsert[] = [];
			const synced: OsBlueprintUpgradeGadgetSync[] = [];
			for (const declared of resolved.candidateDefinition.gadgets) {
				if (declaredNames.has(declared.name)) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Blueprint revision declares the app name twice: ${declared.name}`,
					);
				}
				declaredNames.add(declared.name);
				const current = existingByName.get(declared.name);
				const accountability = {
					organizationId,
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
				};
				if (!current) {
					const gadgetId = crypto.randomUUID();
					const gadgetRevisionId = crypto.randomUUID();
					added.push({
						gadget: {
							...accountability,
							id: gadgetId,
							workspaceId: workspace.id,
							name: declared.name,
							description: null,
							status: "active",
							currentRevisionId: gadgetRevisionId,
							sourceBlueprintRevisionId: candidateRevision.id,
							updatedAt: now,
						},
						revision: {
							...accountability,
							id: gadgetRevisionId,
							gadgetId,
							revision: 1,
							manifest: JSON.stringify(declared.manifest),
							sourceArtifactRef: null,
							note: "First version, from a template.",
						},
					});
					continue;
				}
				const currentRevision = current.currentRevisionId
					? await getOsGadgetRevision(db, {
							organizationId,
							revisionId: current.currentRevisionId,
						})
					: undefined;
				// A manifest counts as changed only when its canonical JSON differs
				// from what the gadget actually serves — never assumed from the
				// blueprint diff alone.
				const servedManifest = currentRevision
					? canonicalJson(
							OsGadgetManifestSchema.parse(
								JSON.parse(currentRevision.manifest),
							),
						)
					: null;
				const nextManifest = canonicalJson(declared.manifest);
				synced.push({
					gadgetId: current.id,
					append:
						servedManifest === nextManifest
							? null
							: {
									revisionId: crypto.randomUUID(),
									manifest: JSON.stringify(declared.manifest),
									createdByKind: creator.kind,
									createdById: creator.id,
								},
				});
			}
			const archivedGadgetIds = existing
				.filter(
					(row) => !declaredNames.has(row.name) && row.status === "active",
				)
				.map((row) => row.id);

			const statements =
				added.length * 2 +
				synced.reduce((total, sync) => total + (sync.append ? 2 : 1), 0) +
				archivedGadgetIds.length +
				1;
			if (statements > MAX_UPGRADE_STATEMENTS) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`This upgrade would reconcile ${added.length + synced.length + archivedGadgetIds.length} apps in one transaction, beyond what a single D1 batch should carry; instantiate the revision as a new workspace instead`,
				);
			}

			// The candidate's preflight reported a missing carried skill or steward
			// as installable, so install them exactly as instantiation does: before
			// the batch, idempotent, reused when a retry follows a failed apply.
			const installed = await installBlueprintPortableAssets(
				context,
				organizationId,
				resolved.candidateDefinition,
				{ stewardTediId: resolved.stewardTediId },
			);
			const decision: OsWorkspaceBlueprintDecision = {
				version: 1,
				decision: "applied",
				decidedAt: now,
				decidedByKind: creator.kind,
				reviewedRevisionId: candidateRevision.id,
				reviewedRevision: candidateRevision.revision,
				pinnedRevisionId: candidateRevision.id,
				pinnedRevision: candidateRevision.revision,
				reason: input.reason ?? null,
				summary,
			};
			const result = await applyOsBlueprintUpgrade(db, {
				organizationId,
				workspaceId: workspace.id,
				expectedRevisionId: pinnedRevisionId,
				expectedRevisionNumber: pinnedRevisionNumber,
				// Retained, not overwritten: skills and policy packs version in place,
				// so the envelope recorded on the old pin cannot be reconstructed.
				expectedInstantiationPreflight: workspace.instantiationPreflight,
				nextRevisionId: candidateRevision.id,
				nextRevisionNumber: candidateRevision.revision,
				nextInstantiationPreflight: JSON.stringify(
					report.candidatePreflightNow,
				),
				blueprintDecision: JSON.stringify(decision),
				added,
				synced,
				archivedGadgetIds,
				now,
			});
			if (!result.ok) {
				throw createError(
					ErrorCodes.CONFLICT,
					"The workspace moved to a different blueprint revision while the upgrade was being applied; nothing was written — re-read the preview and decide again",
				);
			}
			await linkBlueprintPortableAssets(context, {
				organizationId,
				workspaceId: workspace.id,
				definition: resolved.candidateDefinition,
				installed,
			});
			return {
				workspace: mapWorkspace(result.workspace),
				report,
				decision,
				installed,
			};
		},
	);
