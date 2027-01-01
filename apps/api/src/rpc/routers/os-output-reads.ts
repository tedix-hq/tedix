import { readWorkspaceFileStanding } from "@tedix/db/queries/workspace-feed/output-body-search";
import { authorNames } from "../../services/author-names";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { OsOutputSchema } from "@tedix/api-contract/schemas/os-output-content";
import type { PivotCountRead } from "@tedix/api-contract/schemas/os-output-pivot-count";
import { findKernelRuntimeRunForOutputRevision } from "@tedix/db/queries/kernel-run-lookups";
import { resolveKernelConversationAccess } from "../../kernel/conversation-access";
import {
	listOsOutputRevisions,
	listOsOutputs,
} from "../../services/workspace-output-storage-reads";
import {
	readFullOutputRevision,
	readOutputRevisionCell,
} from "../../services/workspace-output-revisions";
import { suggestionAuthorName } from "../../services/suggested-changes";
import {
	buildOsOutputLibrary,
	mapOsOutputRevisionRow,
	mapOsOutputRevisionMetadata,
	mapOsOutputRow,
} from "../../services/os-output-library";
import { previewSheetRangeRecovery } from "./os-sheet-recovery";
import { requireOrgId } from "../org-scope";
import {
	assertOsAuthorAuthorization,
	AUTHZ,
	hasOsAuthorAuthorization,
	hasTedisReadAuthorization,
} from "../orpc-authorization";
import {
	createError,
	ErrorCodes,
	skipOutputValidation,
	type BaseContext,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { listOsShareSessionPeople } from "@tedix/db/queries/os-share-guests";
import { listTedixPeople } from "@tedix/db/queries/os-collaborators/people";
import { SHARE_SESSION_PRINCIPAL_KIND } from "../../lib/os-share-app-scope";
import { resolveOsWorkspaceContentViewer } from "../../services/os-workspace-visibility";
import { queryDb, resolveCreator } from "./workspace-request-context";
import {
	requireOutput,
	requireSharedOutput,
	requireWorkspace,
} from "./workspace-guards";
import { renderSheetChartSnapshot } from "@tedix/api-contract/utils/os-sheet-chart-snapshot";
import { slideSheetValues } from "@tedix/api-contract/utils/slide-sheet-values";
import { base64UrlEncode } from "@tedix/auth/utils";
import {
	deriveHkdfHmacKey,
	hmacSha256,
	timingSafeEqual,
} from "@tedix/worker-kit/crypto";
import { documentFields } from "@tedix/api-contract/utils/os-document-template";
import { describePresentationLook } from "@tedix/api-contract/utils/presentation-patch";
import {
	canReadDerivedRevision,
	filterReadableListedOutputs,
	requireDerivedRevisionAccess,
	requireDerivedRevisionsAccess,
	readVisibleOutputRevision,
} from "./os-output-access";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);

export const outputsList = readOs.outputs.list.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		let mark = Date.now();
		const lap = (name: string) => {
			const now = Date.now();
			context.serverTiming?.push(`${name};dur=${now - mark}`);
			mark = now;
		};
		const workspace = input.workspaceId
			? await requireWorkspace(context, input.workspaceId)
			: undefined;
		if ((input.presentationLooks || input.savedAs) && !workspace)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"workspaceId is required to find saved looks and templates",
			);
		lap("workspace");
		const viewer = await resolveOsWorkspaceContentViewer(context);
		lap("viewer");
		const reads = input.presentationLooks || input.savedAs === "template";
		const limit = reads ? Math.min(input.limit, 20) : input.limit;
		const rows = await listOsOutputs(
			queryDb(context),
			{ workspaceId: input.workspaceId, organizationId: organizationId },
			viewer,
			{
				kind: input.presentationLooks ? "presentation" : input.kind,
				status:
					input.presentationLooks || input.savedAs ? "active" : input.status,
				savedAs: input.savedAs,
				limit: limit + 1,
				offset: input.offset,
			},
			workspace,
		);
		lap("query");
		const readable = await filterReadableListedOutputs(
			context,
			organizationId,
			rows.slice(0, limit),
		);
		lap("source-access");
		const truncated = rows.length > limit;
		const matches = input.presentationLooks
			? (
					await Promise.all(
						readable.map(async (row) => ({
							row,
							looks: describePresentationLook(
								row,
								(await readVisibleOutputRevision(context, row)).content,
							),
						})),
					)
				).filter(({ looks }) => looks.length)
			: undefined;
		const saved = input.savedAs
			? await Promise.all(
					readable.map(async (row) => {
						const content =
							input.savedAs === "template"
								? (await readVisibleOutputRevision(context, row)).content
								: undefined;
						return {
							id: row.id,
							title: row.title,
							savedAs: input.savedAs!,
							fields:
								content?.kind === "document" ? documentFields(content) : [],
						};
					}),
				)
			: undefined;
		return {
			...(saved && { saved }),
			items: (matches?.map(({ row }) => row) ?? readable).map(mapOsOutputRow),
			...(matches && { looks: matches.flatMap(({ looks }) => looks) }),
			truncated,
			nextOffset: truncated ? input.offset + limit : null,
		};
	},
);

export const outputsSourceStatus = readOs.outputs.sourceStatus.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		return {
			items: await readWorkspaceFileStanding(queryDb(context), {
				organizationId: workspace.organizationId,
				workspaceId: workspace.id,
			}),
		};
	},
);

export const outputsLibrary = readOs.outputs.library.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		return buildOsOutputLibrary(queryDb(context), {
			organizationId,
			viewer: await resolveOsWorkspaceContentViewer(context),
			creator: resolveCreator(context),
			workspaceId: input.workspaceId,
			kind: input.kind,
			status: input.status,
			search: input.search,
			recoverSearch: input.recoverSearch,
			before: input.before,
			maker: input.maker,
			createdFrom: input.createdFrom,
			createdBefore: input.createdBefore,
			includeMakers: input.includeMakers,
			limit: input.limit,
			canReadRevision: (revision) => canReadDerivedRevision(context, revision),
			readRevision: (output, revision) =>
				readVisibleOutputRevision(context, output, revision),
		});
	},
);

/**
 * The people behind versions saved through a share link, keyed by the
 * version's `createdById`. Such a version is recorded under its share
 * session, which holds the email the visitor confirmed.
 */
async function shareLinkSavers(
	context: BaseContext,
	organizationId: string,
	revisions: readonly { createdByKind: string; createdById: string }[],
) {
	const prefix = `${SHARE_SESSION_PRINCIPAL_KIND}:`;
	const ids = revisions
		.filter(
			(revision) =>
				revision.createdByKind === "service" &&
				revision.createdById.startsWith(prefix),
		)
		.map((revision) => revision.createdById.slice(prefix.length));
	if (!ids.length)
		return new Map<string, { email: string; name: string | null }>();
	const people = await listOsShareSessionPeople(queryDb(context), {
		organizationId,
		sessionIds: ids,
	});
	return new Map(
		[...people].map(([sessionId, person]) => [`${prefix}${sessionId}`, person]),
	);
}

export const outputsHistory = readOs.outputs.history.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		if (input.previewSheetRestore) {
			if (
				input.cell ||
				input.revision ||
				input.revisionId ||
				input.beforeRevision ||
				input.namedOnly
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Request the range preview separately from other history reads.",
				);
			const preview = await previewSheetRangeRecovery(
				context,
				output,
				input.previewSheetRestore,
			);
			return {
				revisions: [],
				nextBeforeRevision: null,
				pending: [],
				sheetRestore: preview,
			};
		}
		const scope = {
			organizationId: output.organizationId,
			outputId: output.id,
		};
		const cell = input.cell;
		if (
			input.namedOnly &&
			(output.kind !== "sheet" || cell || input.revision || input.revisionId)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Named versions can only filter the version list for a Sheet.",
			);
		if (cell && (output.kind !== "sheet" || input.revision || input.revisionId))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Choose either a sheet cell or an exact version.",
			);
		const limit = cell ? 20 : 50;
		const selected = input.revisionId
			? await readFullOutputRevision(queryDb(context), {
					organizationId: output.organizationId,
					workspaceId: output.workspaceId ?? undefined,
					revisionId: input.revisionId,
				})
			: input.revision
				? await readFullOutputRevision(queryDb(context), {
						...scope,
						revision: input.revision,
					})
				: null;
		const exact =
			selected?.outputId === output.id &&
			(!input.revision || input.revision === selected.revision)
				? selected
				: null;
		const pinned = Boolean(input.revision || input.revisionId);
		const rows = pinned
			? exact
				? [exact]
				: []
			: await listOsOutputRevisions(queryDb(context), scope, {
					limit,
					beforeRevision: input.beforeRevision,
					namedOnly: input.namedOnly,
				});
		await requireDerivedRevisionsAccess(context, rows);
		const { factoryCardRevisionRequests } =
			await import("../../services/factory-card-revisions");
		const newest =
			output.kind === "sheet" &&
			!cell &&
			!pinned &&
			!input.namedOnly &&
			!input.beforeRevision &&
			rows[0]
				? await readFullOutputRevision(queryDb(context), {
						organizationId: output.organizationId,
						revisionId: rows[0].id,
					})
				: null;
		const pending = newest
			? await factoryCardRevisionRequests(
					context,
					mapOsOutputRevisionRow(newest),
				)
			: [];
		const people = await shareLinkSavers(context, output.organizationId, rows);
		const authors = new Map(
			(
				await listTedixPeople(
					queryDb(context),
					rows
						.filter((revision) => revision.createdByKind === "user")
						.map((revision) => revision.createdById),
				)
			).map((person) => [person.userId, person.name?.trim() || person.email]),
		);
		const agents = await authorNames(
			context,
			output.organizationId,
			rows.flatMap(({ createdByKind, createdById }) =>
				createdByKind === "tedi" || createdByKind === "external_agent"
					? [{ authorType: createdByKind, authorId: createdById }]
					: [],
			),
		);
		const callerId =
			context.authType === "user" ? context.user?.sub : undefined;
		const byAgent = new Set(
			rows.flatMap((row) =>
				row.createdByKind === "user" && row.agentTurnId ? [row.id] : [],
			),
		);
		const named = <
			Revision extends {
				id: string;
				createdByKind: string;
				createdById: string;
			},
		>(
			revision: Revision,
		) => {
			const person = people.get(revision.createdById);
			if (person)
				return {
					...revision,
					savedBy: { through: "share_link" as const, ...person },
				};
			const name =
				revision.createdByKind === "user"
					? authors.get(revision.createdById)
					: agents.get(revision.createdById);
			return {
				...revision,
				...(name
					? { author: { name, self: revision.createdById === callerId } }
					: {}),
				...(byAgent.has(revision.id) ? { throughAgent: true as const } : {}),
			};
		};
		const snapshots: Awaited<ReturnType<typeof readOutputRevisionCell>>[] = [];
		if (cell) {
			// A large sheet's manifest may span many rows even when we read just one.
			for (let start = 0; start < rows.length; start += 4) {
				const cells = await Promise.all(
					rows.slice(start, start + 4).map((row) =>
						readOutputRevisionCell(
							queryDb(context),
							{
								organizationId: scope.organizationId,
								workspaceId: output.workspaceId ?? undefined,
								revisionId: row.id,
							},
							output.id,
							cell,
						),
					),
				);
				snapshots.push(...cells);
			}
		}
		return {
			revisions: exact
				? [named(mapOsOutputRevisionRow(exact))]
				: rows.map((row, index) => ({
						...named(mapOsOutputRevisionMetadata(row)),
						...(cell ? { cell: snapshots[index] } : {}),
					})),
			nextBeforeRevision:
				!pinned && rows.length === limit ? rows.at(-1)!.revision : null,
			pending,
			...(output.kind === "sheet" && {
				canNameVersions:
					output.status === "active" && hasOsAuthorAuthorization(context),
			}),
		};
	},
);

async function pivotCountRows(
	context: BaseContext,
	output: Awaited<ReturnType<typeof requireSharedOutput>>,
	current: Awaited<ReturnType<typeof readVisibleOutputRevision>>,
	selection: PivotCountRead,
) {
	if (output.kind !== "sheet" || output.status !== "active") return null;
	let revision = current;
	if (
		selection.revision !== undefined &&
		selection.revision !== current.revision
	) {
		// A current-only share does not grant access to previous versions.
		await requireOutput(context, output.id);
		const saved = await readFullOutputRevision(queryDb(context), {
			organizationId: output.organizationId,
			workspaceId: output.workspaceId ?? undefined,
			outputId: output.id,
			revision: selection.revision,
		});
		if (!saved || saved.outputId !== output.id)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Saved workbook version not found",
			);
		await requireDerivedRevisionAccess(context, saved);
		revision = mapOsOutputRevisionRow(saved);
	}
	if (revision.content.kind !== "sheet") return null;
	const { readOsWorkbookPivotCount } =
		await import("@tedix/api-contract/utils/os-workbook-pivot");
	const rows = readOsWorkbookPivotCount(revision.content.workbook, selection);
	return rows && { ...rows, revision: revision.revision };
}

// The revision's content is checked when it is read, and a large sheet is slow
// to check twice. The file's own row is checked here.
export const outputsGet = skipOutputValidation(
	readOs.outputs.get.handler(async ({ input, context }) => {
		let mark = Date.now();
		const lap = (name: string) => {
			const now = Date.now();
			context.serverTiming?.push(`${name};dur=${now - mark}`);
			mark = now;
		};
		const output = await requireSharedOutput(
			context,
			input.outputId,
			"comment",
			"outputs.read",
			input.workspaceId,
		);
		lap("output-resolve");
		const currentRevision = await readVisibleOutputRevision(context, output);
		lap("output-revision");
		let sheetValues = null;
		let sheetLinkProof: string | undefined;
		const { sheetSelection, sheetLink } = input;
		if (sheetSelection) {
			if (sheetSelection.outputId !== output.id)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Sheet selection must belong to this output",
				);
			if (sheetLink) {
				if (!sheetLink.proof) assertOsAuthorAuthorization(context);
				const deck = await requireSharedOutput(
					context,
					sheetLink.presentationId,
					sheetLink.proof ? "comment" : "edit",
					sheetLink.proof ? "outputs.read" : "outputs.write",
				);
				if (deck.kind !== "presentation" || deck.status !== "active")
					throw createError(
						ErrorCodes.NOT_FOUND,
						"Presentation is unavailable",
					);
				if (!sheetLink.proof) await readVisibleOutputRevision(context, deck);
				// Attest that someone could read this selection and edit this
				// deck when linking it. Refresh also requires the current reader
				// to be able to open the sheet; the proof grants no read access.
				const key = await deriveHkdfHmacKey(
					context.env.SECRETS_MASTER_KEY,
					"tedix-slide-sheet-link:v1",
				);
				const expected = base64UrlEncode(
					await hmacSha256(
						key,
						JSON.stringify([
							output.organizationId,
							deck.id,
							output.id,
							sheetSelection.sheetId,
							sheetSelection.kind,
							sheetSelection.kind === "chart"
								? sheetSelection.chartId
								: sheetSelection.range,
						]),
					),
				);
				if (sheetLink.proof && !timingSafeEqual(expected, sheetLink.proof))
					throw createError(ErrorCodes.FORBIDDEN, "Sheet link is unavailable");
				if (!sheetLink.proof) sheetLinkProof = expected;
			}
			const { content } = currentRevision;
			if (output.status === "active" && content.kind === "sheet") {
				const { evaluateWorkbook } =
					await import("@tedix/api-contract/utils/workbook-formulas");
				const workbook = evaluateWorkbook(content.workbook);
				const sheet = workbook.sheets.find(
					({ id }) => id === sheetSelection.sheetId,
				);
				if (sheet)
					sheetValues = slideSheetValues(workbook, sheet, sheetSelection);
			}
		}
		const candidate = hasTedisReadAuthorization(context)
			? await findKernelRuntimeRunForOutputRevision(queryDb(context), {
					organizationId: output.organizationId,
					outputId: output.id,
					revisionId: currentRevision.id,
				})
			: null;
		const access = candidate
			? await resolveKernelConversationAccess(context.db, {
					organizationId: output.organizationId,
					conversationId: candidate.conversationId,
					descopeUserId: context.descopeUserId ?? context.user?.sub ?? null,
					required: "read",
				})
			: null;
		lap("output-authoring-run");
		const authorName =
			input.includeSuggestionAuthorName && output.kind === "document"
				? await suggestionAuthorName(context, output.organizationId)
				: undefined;
		return {
			output: OsOutputSchema.parse(mapOsOutputRow(output)),
			currentRevision,
			...(input.pivotCount
				? {
						pivotCountRows: await pivotCountRows(
							context,
							output,
							currentRevision,
							input.pivotCount,
						),
					}
				: {}),
			...(authorName ? { suggestionAuthorName: authorName } : {}),
			...(input.sheetSelection ? { sheetValues } : {}),
			...(sheetValues && sheetLinkProof ? { sheetLinkProof } : {}),
			...(input.sheetTabId && input.sheetChartId
				? {
						sheetChart: await renderSheetChartSnapshot(
							currentRevision.content,
							input.sheetTabId,
							input.sheetChartId,
						),
					}
				: {}),
			authoringHomeRun:
				candidate && access?.allowed ? { runId: candidate.id } : null,
		};
	}),
);
