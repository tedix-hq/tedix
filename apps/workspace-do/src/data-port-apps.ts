import type {
	DiscardAppDraft,
	PublishAppDraft,
	StagedAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	AppOperations,
	ListAppOperations,
	RunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import {
	createOsGadget,
	createOsGadgetRevision,
	deleteOsGadget,
	listOsGadgets,
	getOsGadget,
	getOsGadgetRevision,
	getOsGadgetCode,
	listOsGadgetRevisions,
	setOsAppTriggerEnabled,
} from "@tedix/db/queries/os-workspaces/gadgets";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprints";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	APP_RUNTIME_ENTRY,
	AllowAppReadInputSchema,
	AppRuntimeFilesSchema,
	AppRuntimeConfigSchema,
	AppRuntimeReadsSchema,
	appTriggerDefinition,
	type AllowAppReadInput,
	type AppRuntimeReads,
	RegisterAppScheduleInputSchema,
	type RegisterAppScheduleInput,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	appRuntimeCodeLength,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import { z } from "zod";
import {
	countOsAppDraftsFromElsewhere,
	getOsAppEditDraft,
	proposeOsAppFileEdits,
} from "@tedix/db/queries/os-workspaces/collaboration-app-edit";
import {
	getOsCollaborationProposal,
	listOsCollaborationProposals,
	takeOverOsAppDraft,
} from "@tedix/db/queries/os-workspaces/collaboration";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import {
	diffAppText,
	mergeAppFiles,
	mergeAppText,
} from "@tedix/api-contract/utils/app-draft-merge";
import {
	ensureOsWorkspaceResource,
	findOsWorkspaceTenantResource,
	projectOsWorkspaceResource,
} from "@tedix/db/queries/os-workspaces/resources";
import type {
	AppChangeConflict,
	AppCode,
	AppVersion,
	TakenOverAppChange,
	WaitingAppChange,
	CreateAppInput,
	CreatedApp,
	EditAppFilesInput,
} from "./data-port";
import type { TenantDataPortDeps } from "./data-port-tenant";
import { locateOutput, canReadOutput } from "./data-port-outputs";
import { runActor } from "./data-port-work";

interface AppHost {
	deps: Pick<
		TenantDataPortDeps,
		| "actingUserId"
		| "actorKind"
		| "agentTurnId"
		| "appDraftStaged"
		| "appDraftTakenOver"
		| "assertWorkspaceAuthority"
		| "commitResource"
		| "conversationId"
		| "core"
		| "listAppOperations"
		| "organizationId"
		| "publishAppDraft"
		| "discardAppDraft"
		| "runAppOperation"
		| "tenant"
		| "validateAppSource"
		| "workspaceId"
	>;
	scope: Pick<TenantDataPortDeps, "organizationId" | "workspaceId">;
}

const APP_NAME_TAKEN = "An app with this name already exists in this workspace";

/** The same name and description limits the API applies to a new app. */
const CreateAppInputSchema = z
	.object({
		name: z.string().trim().min(1).max(120),
		description: z.string().max(2000).optional(),
		files: AppRuntimeFilesSchema,
		reads: AppRuntimeReadsSchema.optional(),
	})
	.strict();

function readableInputError(error: unknown): never {
	if (error instanceof z.ZodError)
		throw new Error(
			error.issues
				.map((issue) =>
					issue.path.length
						? `${issue.path.join(".")}: ${issue.message}`
						: issue.message,
				)
				.join("; ")
				.slice(0, 2000),
		);
	throw error;
}

export async function listApps(
	host: AppHost,
	options?: { status?: "active" | "archived" },
) {
	const rows = await listOsGadgets(host.deps.core, host.deps.organizationId, {
		workspaceId: host.deps.workspaceId,
		status: options?.status === "archived" ? "archived" : "active",
	});
	return rows.map((row) => ({
		id: row.id,
		name: row.name,
		description: row.description,
		status: row.status,
		updatedAt: row.updatedAt,
	}));
}

async function activeGadget(host: AppHost, appId: string) {
	const app = await getOsGadget(host.deps.core, {
		organizationId: host.deps.organizationId,
		gadgetId: appId,
	});
	if (
		!app ||
		app.workspaceId !== host.deps.workspaceId ||
		app.status !== "active"
	)
		throw new Error("App not found in this workspace");
	return app;
}

export async function getAppAccess(host: AppHost, input: { appId: string }) {
	const { appId } = z
		.object({ appId: z.string().min(1) })
		.strict()
		.parse(input);
	const app = await activeGadget(host, appId);
	if (!app.currentRevisionId) throw new Error("App has no saved version");
	const revision = await getOsGadgetRevision(host.deps.core, {
		organizationId: host.deps.organizationId,
		revisionId: app.currentRevisionId,
	});
	if (!revision || revision.gadgetId !== app.id)
		throw new Error("App version not found");
	const manifest = OsGadgetManifestSchema.parse(JSON.parse(revision.manifest));
	return manifest.resourceGrants ?? [];
}

export async function listAppVersions(
	host: AppHost,
	input: { appId: string },
): Promise<AppVersion[]> {
	const { appId } = z
		.object({ appId: z.string().min(1) })
		.strict()
		.parse(input);
	const app = await activeGadget(host, appId);
	const rows = await listOsGadgetRevisions(
		host.deps.core,
		{ organizationId: host.deps.organizationId, gadgetId: app.id },
		{ limit: 50 },
	);
	return rows.map((row) => ({
		revision: row.revision,
		revisionId: row.id,
		current: row.id === app.currentRevisionId,
		savedAt: row.createdAt,
		savedBy:
			row.createdByKind === "user"
				? "person"
				: row.createdByKind === "service"
					? "automation"
					: "agent",
	}));
}

export async function getAppCode(
	host: AppHost,
	input: {
		appId: string;
		revisionId?: string;
	},
): Promise<AppCode> {
	const parsed = z
		.object({
			appId: z.string().min(1),
			revisionId: z.string().min(1).optional(),
		})
		.strict()
		.parse(input);
	const app = await activeGadget(host, parsed.appId);

	const pending =
		!parsed.revisionId && host.deps.conversationId
			? await getOsAppEditDraft(host.deps.core, {
					...host.scope,
					gadgetId: app.id,
					sourceKind: "chat",
					sourceId: host.deps.conversationId,
				})
			: undefined;
	const revisionId =
		parsed.revisionId ?? pending?.baseRevisionId ?? app.currentRevisionId;
	if (!revisionId) throw new Error("App has no revision");
	const params = { organizationId: host.deps.organizationId, revisionId };
	const revision = await getOsGadgetRevision(host.deps.core, params);
	if (!revision || revision.gadgetId !== app.id)
		throw new Error("App revision not found");
	const manifest = OsGadgetManifestSchema.parse(JSON.parse(revision.manifest));
	if (!isAppRuntimeManifest(manifest))
		throw new Error("This app has no editable runtime source");
	const code = await getOsGadgetCode(host.deps.core, params);
	if (!code || code.gadgetId !== app.id)
		throw new Error("App source not found");
	const draft = pending
		? OsAppDraftContentSchema.parse(JSON.parse(pending.content))
		: undefined;
	const otherDraftCount = !parsed.revisionId
		? await countOsAppDraftsFromElsewhere(host.deps.core, {
				...host.scope,
				gadgetId: app.id,
				conversationId: host.deps.conversationId,
			})
		: undefined;
	return {
		id: app.id,
		name: app.name,
		revision: revision.revision,
		revisionId,
		manifest: draft?.manifest ?? manifest,
		files: draft?.files ?? AppRuntimeFilesSchema.parse(JSON.parse(code.files)),
		...(otherDraftCount !== undefined ? { otherDraftCount } : {}),
		...(pending ? { proposalId: pending.id, sequence: pending.sequence } : {}),
	};
}

export async function editAppFiles(
	host: AppHost,
	input: EditAppFilesInput & { actorId: string },
): Promise<AppCode> {
	const parsed = z
		.object({
			appId: z.string().min(1),
			expectedRevisionId: z.string().min(1),
			proposalId: z.string().min(1).optional(),
			expectedSequence: z.number().int().nonnegative().optional(),
			edits: z
				.array(
					z
						.object({
							path: z.string().min(1),
							before: z.string().min(1).optional(),
							after: z.string(),
						})
						.strict(),
				)
				.max(24),
			restoreRevisionId: z.string().min(1).optional(),
			actorId: z.string().min(1),
		})
		.strict()
		.refine((value) => value.edits.length > 0 || value.restoreRevisionId, {
			message: "An app edit needs at least one change",
		})
		.parse(input);
	if (!host.deps.conversationId)
		throw new Error("App edits require a workspace conversation");
	const current = await getAppCode(host, { appId: parsed.appId });
	if (current.revisionId !== parsed.expectedRevisionId)
		throw new Error(
			"App revision conflict; read the current source before editing again",
		);
	// Going back keeps today's settings and access; only the files return.
	const earlier = parsed.restoreRevisionId
		? await getAppCode(host, {
				appId: parsed.appId,
				revisionId: parsed.restoreRevisionId,
			})
		: undefined;
	if (
		earlier &&
		earlier.revisionId === current.revisionId &&
		!current.proposalId
	)
		throw new Error("That is already the app's current version");
	const proposal = await proposeOsAppFileEdits(
		host.deps.core,
		{
			...host.scope,
			gadgetId: current.id,
			sourceKind: "chat",
			sourceId: host.deps.conversationId,
			proposalId: parsed.proposalId,
			expectedSequence: parsed.expectedSequence,
			baseRevisionId: current.revisionId,
			baseRevision: current.revision,
			content: { manifest: current.manifest, files: current.files },
			edits: parsed.edits,
			replaceFiles: earlier?.files,
			createdByKind: host.deps.actorKind,
			createdById: parsed.actorId,
		},
		(content) =>
			host.deps.validateAppSource(
				content.files,
				content.manifest.config?.compatibilityDate,
			),
	);
	const files = OsAppDraftContentSchema.parse(
		JSON.parse(proposal.content),
	).files;
	const staged = {
		...current,
		files,
		proposalId: proposal.id,
		sequence: proposal.sequence,
	};
	host.deps.appDraftStaged?.(await stagedAppDraft(host, staged));
	return staged;
}

async function stagedAppDraft(
	host: AppHost,
	draft: AppCode & { proposalId: string; sequence: number },
): Promise<StagedAppDraft> {
	const base = await getAppCode(host, {
		appId: draft.id,
		revisionId: draft.revisionId,
	});
	return {
		appId: draft.id,
		name: draft.name,
		proposalId: draft.proposalId,
		sequence: draft.sequence,
		baseRevisionId: draft.revisionId,
		files: [
			...new Set([...Object.keys(base.files), ...Object.keys(draft.files)]),
		]
			.filter((path) => base.files[path] !== draft.files[path])
			.sort(),
	};
}

/**
 * This conversation's undecided draft of an app, read from the proposal
 * itself. The chat uses it when it holds no record of the draft, as for
 * one staged before chats kept draft cards.
 */
export async function openAppDraft(
	host: AppHost,
	appId: string,
): Promise<StagedAppDraft | undefined> {
	const current = await getAppCode(host, { appId });
	if (!current.proposalId || current.sequence === undefined) return undefined;
	return stagedAppDraft(host, {
		...current,
		proposalId: current.proposalId,
		sequence: current.sequence,
	});
}

export async function publishAppDraft(
	host: AppHost,
	input: PublishAppDraft,
): Promise<CreatedApp> {
	if (!host.deps.publishAppDraft)
		throw new Error("Publishing requires a workspace conversation");
	return host.deps.publishAppDraft(input);
}

export async function discardAppDraft(
	host: AppHost,
	input: DiscardAppDraft,
): Promise<{ discarded: true }> {
	if (!host.deps.discardAppDraft)
		throw new Error(
			"Only a person's own message in a workspace chat can discard its draft; use Discard on the draft's card",
		);
	return host.deps.discardAppDraft(input);
}

const MADE_IN: Record<
	"user" | "chat" | "run" | "agent_session",
	WaitingAppChange["madeIn"]
> = {
	user: "Code",
	chat: "another chat",
	run: "a skill run",
	agent_session: "a coding agent",
};

const CHANGE_MOVED =
	"That change was edited, published or discarded meanwhile; list the waiting changes again";

function changedPaths(
	before: Record<string, string>,
	after: Record<string, string>,
): string[] {
	return [...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((path) => before[path] !== after[path])
		.sort();
}

/** Bounds what waitingChanges shows of each change; takeOver returns the whole of it. */
const WAITING_EDIT_LINES = 80;
const WAITING_EDIT_CHARS = 6000;
const WAITING_LINE_CHARS = 300;

function changeEdits(
	before: Record<string, string>,
	after: Record<string, string>,
	paths: string[],
): Pick<WaitingAppChange, "edits" | "editsTruncated"> {
	const result: WaitingAppChange["edits"] = [];
	let lines = 0;
	let chars = 0;
	for (const path of paths) {
		const hunks = diffAppText(before[path], after[path]);
		if (!hunks) return { edits: result, editsTruncated: true };
		for (const hunk of hunks) {
			const removed = hunk.removed.map((l) => l.slice(0, WAITING_LINE_CHARS));
			const added = hunk.added.map((l) => l.slice(0, WAITING_LINE_CHARS));
			lines += removed.length + added.length;
			chars += [...removed, ...added].reduce((n, l) => n + l.length, 0);
			if (lines > WAITING_EDIT_LINES || chars > WAITING_EDIT_CHARS)
				return { edits: result, editsTruncated: true };
			result.push({ path, removed, added });
		}
	}
	return { edits: result, editsTruncated: false };
}

/**
 * Pending changes this conversation did not make, to one app or to every app
 * in the workspace: what each does and whether it overlaps the newer version.
 */
export async function listWaitingAppChanges(
	host: AppHost,
	input: { appId?: string },
): Promise<WaitingAppChange[]> {
	const { appId } = z
		.object({ appId: z.string().min(1).optional() })
		.strict()
		.parse(input ?? {});
	const only = appId ? await activeGadget(host, appId) : undefined;
	const rows = await listOsCollaborationProposals(
		host.deps.core,
		host.deps.organizationId,
		{
			workspaceId: host.deps.workspaceId,
			documentType: "gadget",
			...(only ? { documentId: only.id } : {}),
			statuses: ["open", "accepted"],
			limit: only ? 20 : 50,
		},
	);
	const waiting: WaitingAppChange[] = [];
	const apps = new Map<
		string,
		Promise<Awaited<ReturnType<typeof activeGadget>> | undefined>
	>();
	const code = new Map<string, Promise<AppCode | undefined>>();
	const readCode = (gadgetId: string, revisionId: string) => {
		if (!code.has(revisionId))
			code.set(
				revisionId,
				getAppCode(host, { appId: gadgetId, revisionId }).catch(
					() => undefined,
				),
			);
		return code.get(revisionId)!;
	};
	for (const row of rows) {
		if (
			row.sourceAttestationVersion !== 1 ||
			(row.sourceKind === "chat" && row.sourceId === host.deps.conversationId)
		)
			continue;
		const draft = OsAppDraftContentSchema.safeParse(JSON.parse(row.content));
		if (!draft.success) continue;
		if (!apps.has(row.documentId))
			apps.set(
				row.documentId,
				only
					? Promise.resolve(only)
					: activeGadget(host, row.documentId).catch(() => undefined),
			);
		const app = await apps.get(row.documentId)!;
		if (!app?.currentRevisionId) continue;
		// A change whose starting version cannot be read cannot be taken over either.
		const base = await readCode(app.id, row.baseRevisionId);
		if (!base) continue;
		const outOfDate = row.baseRevisionId !== app.currentRevisionId;
		const current = outOfDate
			? await readCode(app.id, app.currentRevisionId)
			: base;
		if (!current) continue;
		const files = changedPaths(base.files, draft.data.files);
		const manifestText = (value: unknown) => JSON.stringify(value, null, 2);
		const overlaps = outOfDate
			? [
					...mergeAppFiles(base.files, draft.data.files, current.files)
						.conflicts,
					...(mergeAppText(
						manifestText(base.manifest),
						manifestText(draft.data.manifest),
						manifestText(current.manifest),
					).conflict
						? ["manifest.json"]
						: []),
				]
			: [];
		waiting.push({
			appId: app.id,
			appName: app.name,
			proposalId: row.id,
			sequence: row.sequence,
			madeIn: MADE_IN[row.sourceKind],
			status: row.status === "accepted" ? "approved" : "waiting",
			outOfDate,
			files,
			...changeEdits(base.files, draft.data.files, files),
			overlaps: overlaps.sort(),
			updatedAt: row.updatedAt,
		});
	}
	return waiting;
}

/**
 * Moves a pending change made elsewhere into this conversation's draft, on
 * the app's current version. Files both sides edited keep the current text
 * and come back with the three versions, so the agent re-applies the change.
 * Only a person with build access may ask for it; publishing it is decided
 * again like any draft of this chat.
 */
export async function takeOverAppChange(
	host: AppHost,
	input: { appId: string; proposalId: string; expectedSequence: number },
): Promise<TakenOverAppChange> {
	const parsed = z
		.object({
			appId: z.string().min(1),
			proposalId: z.string().min(1),
			expectedSequence: z.number().int().nonnegative(),
		})
		.strict()
		.parse(input);
	const { actingUserId, conversationId } = host.deps;
	if (!actingUserId || !conversationId)
		throw new Error(
			"A person must ask for this in a workspace chat to take over an app change",
		);
	if (
		!operationAllowed(
			await readWorkspaceRuntimeRole(host.deps.core, host.scope, {
				actorKind: "user",
				actorId: actingUserId,
			}),
			"app.chat",
		)
	)
		throw new Error(
			"Only someone with build access to this workspace can take over app changes",
		);
	const current = await getAppCode(host, { appId: parsed.appId });
	if (current.proposalId)
		throw new Error(
			"This chat already has a draft of this app. Publish or discard it before taking over another change.",
		);
	const proposal = await getOsCollaborationProposal(host.deps.core, {
		organizationId: host.deps.organizationId,
		proposalId: parsed.proposalId,
	});
	if (
		!proposal ||
		proposal.workspaceId !== host.deps.workspaceId ||
		proposal.documentType !== "gadget" ||
		proposal.documentId !== current.id ||
		!["open", "accepted"].includes(proposal.status) ||
		proposal.sourceAttestationVersion !== 1 ||
		proposal.sequence !== parsed.expectedSequence
	)
		throw new Error(CHANGE_MOVED);
	const draft = OsAppDraftContentSchema.parse(JSON.parse(proposal.content));
	const base =
		proposal.baseRevisionId === current.revisionId
			? current
			: await getAppCode(host, {
					appId: current.id,
					revisionId: proposal.baseRevisionId,
				});
	const merged = mergeAppFiles(base.files, draft.files, current.files);
	const files = merged.files;
	const conflicts: AppChangeConflict[] = [];
	for (const path of merged.conflicts) {
		conflicts.push({
			path,
			...(base.files[path] !== undefined ? { original: base.files[path] } : {}),
			...(draft.files[path] !== undefined
				? { changed: draft.files[path] }
				: {}),
			...(current.files[path] !== undefined
				? { current: current.files[path] }
				: {}),
		});
		if (current.files[path] !== undefined) files[path] = current.files[path];
		else delete files[path];
	}
	const manifestText = (value: unknown) => JSON.stringify(value, null, 2);
	const manifest = mergeAppText(
		manifestText(base.manifest),
		manifestText(draft.manifest),
		manifestText(current.manifest),
	);
	if (manifest.conflict)
		conflicts.push({
			path: "manifest.json",
			original: manifestText(base.manifest),
			changed: manifestText(draft.manifest),
			current: manifestText(current.manifest),
		});
	const content = OsAppDraftContentSchema.parse({
		manifest: manifest.conflict
			? current.manifest
			: JSON.parse(manifest.text ?? manifestText(current.manifest)),
		files,
		...(draft.sourceBlueprintRevisionId
			? { sourceBlueprintRevisionId: draft.sourceBlueprintRevisionId }
			: {}),
		takenOver: {
			fromSourceKind: draft.takenOver?.fromSourceKind ?? proposal.sourceKind,
			at: new Date().toISOString(),
		},
	});
	try {
		await host.deps.validateAppSource(
			content.files,
			content.manifest.config?.compatibilityDate,
		);
	} catch (error) {
		throw new Error(
			`Combined with the current version, this change does not pass the app's checks, so it was not taken over: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const row = await takeOverOsAppDraft(host.deps.core, {
		organizationId: host.deps.organizationId,
		proposalId: proposal.id,
		expectedSequence: proposal.sequence,
		conversationId,
		baseRevisionId: current.revisionId,
		baseRevision: current.revision,
		content: JSON.stringify(content),
	});
	if (!row) throw new Error(CHANGE_MOVED);
	const taken: TakenOverAppChange = {
		...current,
		manifest: content.manifest,
		files: content.files,
		otherDraftCount: Math.max(0, (current.otherDraftCount ?? 1) - 1),
		proposalId: row.id,
		sequence: row.sequence,
		conflicts,
	};
	host.deps.appDraftTakenOver?.(
		await stagedAppDraft(host, taken),
		conflicts.length > 0,
	);
	return taken;
}

export async function listAppOperations(
	host: AppHost,
	input: ListAppOperations,
): Promise<AppOperations> {
	if (!host.deps.listAppOperations)
		throw new Error("App steps need a person's workspace conversation");
	return host.deps.listAppOperations(input);
}

export async function runAppOperation(
	host: AppHost,
	input: RunAppOperation,
): Promise<{ result: unknown }> {
	if (!host.deps.runAppOperation)
		throw new Error("App steps need a person's workspace conversation");
	return host.deps.runAppOperation(input);
}

async function checkedNewApp(host: AppHost, input: CreateAppInput) {
	let parsed: z.infer<typeof CreateAppInputSchema>;
	try {
		parsed = CreateAppInputSchema.parse(input);
	} catch (error) {
		readableInputError(error);
	}
	// A name is taken by an archived app too.
	const existing = await listOsGadgets(
		host.deps.core,
		host.deps.organizationId,
		{ workspaceId: host.deps.workspaceId, limit: 500 },
	);
	if (existing.some((app) => app.name === parsed.name))
		throw new Error(APP_NAME_TAKEN);
	await host.deps.validateAppSource(parsed.files);
	return { ...parsed, readable: await readableFiles(host, parsed.reads) };
}

/**
 * The files a `reads` map names. Each must be an active file of this
 * workspace that is not removed from its connections.
 */
async function readableFiles(host: AppHost, reads: AppRuntimeReads = {}) {
	const files = [];
	for (const [name, outputId] of Object.entries(reads)) {
		const located = await locateOutput(host, outputId);
		if (
			!located ||
			located.row.status !== "active" ||
			!canReadOutput(located.revision)
		)
			throw new Error(
				`reads.${name}: no file with this id in this workspace; list files with env.outputs.list()`,
			);
		const resource = await findOsWorkspaceTenantResource(host.deps.tenant, {
			...host.scope,
			providerId: "tedix",
			resourceType: "output",
			providerResourceId: outputId,
		});
		if (resource && (resource.status !== "active" || !resource.slot))
			throw new Error(
				`reads.${name}: "${located.row.title}" was removed from this workspace's connections; a person can add it back`,
			);
		files.push({ name, output: located.row, slot: resource?.slot ?? null });
	}
	return files;
}

export async function readableFileTitles(
	host: AppHost,
	reads: unknown,
): Promise<string[]> {
	const parsed = AppRuntimeReadsSchema.safeParse(reads ?? {});
	if (!parsed.success) return [];
	const files = await readableFiles(host, parsed.data);
	return [...new Set(files.map((file) => file.output.title))];
}

/**
 * Gives each file the workspace connection apps read files through, the
 * same row a file's editor uses, and returns what the manifest needs: one
 * read-only grant per file and the slot behind each name. The app's reads
 * are then checked like any app's: grant, role and the reader's own access.
 */
async function bindReads(
	host: AppHost,
	files: Awaited<ReturnType<typeof readableFiles>>,
	actorId: string,
) {
	const slots: Record<string, string> = {};
	for (const { name, output, slot: bound } of files) {
		let slot = bound;
		if (!slot) {
			const now = new Date().toISOString();
			const key = {
				...host.scope,
				providerId: "tedix",
				resourceType: "output",
				providerResourceId: output.id,
			};
			slot = await host.deps.commitResource(async () => {
				await ensureOsWorkspaceResource(host.deps.tenant, {
					...key,
					id: crypto.randomUUID(),
					slot: `file_${output.id.replaceAll("-", "")}`,
					connectionScope: "tenant",
					name: output.title.slice(0, 200),
					metadata: JSON.stringify({ kind: output.kind }),
					status: "active",
					createdByKind: host.deps.actorKind,
					createdById: actorId,
					createdAt: now,
					updatedAt: now,
				});
				const row = await findOsWorkspaceTenantResource(host.deps.tenant, key);
				if (row?.status !== "active" || !row.slot)
					throw new Error(
						`"${output.title}" could not be connected to the app`,
					);
				// List screens read the shared copy of the row.
				await projectOsWorkspaceResource(host.deps.core, row);
				return row.slot;
			});
		}
		slots[name] = slot;
	}
	return {
		slots,
		grants: [...new Set(Object.values(slots))].map((slot) => ({
			slot,
			operations: ["outputs.read"],
		})),
	};
}

export async function checkNewApp(
	host: AppHost,
	input: CreateAppInput,
): Promise<void> {
	await checkedNewApp(host, input);
}

export async function createApp(
	host: AppHost,
	input: CreateAppInput & { actorId: string },
): Promise<CreatedApp> {
	const { actorId, ...request } = input;
	if (typeof actorId !== "string" || !actorId)
		throw new Error("A new app needs the actor who creates it");
	const parsed = await checkedNewApp(host, request);
	const reads = await bindReads(host, parsed.readable, actorId);
	const id = crypto.randomUUID();
	const revisionId = crypto.randomUUID();
	const now = new Date().toISOString();
	const scope = { organizationId: host.deps.organizationId, gadgetId: id };
	try {
		await createOsGadget(host.deps.core, {
			id,
			organizationId: host.deps.organizationId,
			workspaceId: host.deps.workspaceId,
			name: parsed.name,
			description: parsed.description ?? null,
			status: "active",
			currentRevisionId: null,
			createdByKind: host.deps.actorKind,
			createdById: actorId,
			createdAt: now,
			updatedAt: now,
		});
	} catch (error) {
		for (let cause = error; cause instanceof Error; cause = cause.cause)
			if (/unique constraint/i.test(cause.message))
				throw new Error(APP_NAME_TAKEN);
		throw error;
	}
	// The app and its first revision belong together: an app whose code
	// could not be saved is removed again.
	const saved = await createOsGadgetRevision(host.deps.core, {
		id: revisionId,
		organizationId: host.deps.organizationId,
		gadgetId: id,
		// A new app reads and writes its own storage, and reads only the
		// workspace files the person approved with it.
		manifest: JSON.stringify({
			entry: APP_RUNTIME_ENTRY,
			capabilities: [],
			config: reads.grants.length
				? { version: 1, settings: { reads: reads.slots } }
				: { version: 1 },
			...(reads.grants.length ? { resourceGrants: reads.grants } : {}),
		}),
		createdByKind: host.deps.actorKind,
		createdById: actorId,
		expectedRevision: 0,
		code: {
			files: JSON.stringify(parsed.files),
			codeLength: appRuntimeCodeLength(parsed.files),
		},
	}).catch(async (error: unknown) => {
		await deleteOsGadget(host.deps.core, scope).catch(() => false);
		throw error;
	});
	if (!saved.ok) {
		await deleteOsGadget(host.deps.core, scope).catch(() => false);
		throw new Error("The new app's first revision could not be saved");
	}
	return {
		id,
		name: parsed.name,
		revision: saved.revision.revision,
		revisionId,
	};
}

export async function allowAppRead(
	host: AppHost,
	input: AllowAppReadInput & { actorId: string },
) {
	const { actorId, ...request } = input;
	let parsed: AllowAppReadInput;
	try {
		parsed = AllowAppReadInputSchema.parse(request);
	} catch (error) {
		readableInputError(error);
	}
	const current = await getAppCode(host, { appId: parsed.appId });
	if (current.proposalId || current.revisionId !== parsed.expectedRevisionId)
		throw new Error(
			"The app changed. Finish its pending edits and read the current source first.",
		);
	const reads = await bindReads(
		host,
		await readableFiles(host, parsed.reads),
		actorId,
	);
	const config = AppRuntimeConfigSchema.parse(
		current.manifest.config ?? { version: 1 },
	);
	const named = config.settings?.reads;
	const kept = current.manifest.resourceGrants ?? [];
	const manifest = OsGadgetManifestSchema.parse({
		...current.manifest,
		config: {
			...config,
			settings: {
				...config.settings,
				reads: {
					...(named && typeof named === "object" && !Array.isArray(named)
						? named
						: {}),
					...reads.slots,
				},
			},
		},
		// A slot the app already holds keeps what it was granted.
		resourceGrants: [
			...kept,
			...reads.grants.filter(
				(grant) => !kept.some((held) => held.slot === grant.slot),
			),
		],
	});
	const revisionId = crypto.randomUUID();
	const saved = await createOsGadgetRevision(host.deps.core, {
		id: revisionId,
		organizationId: host.deps.organizationId,
		gadgetId: current.id,
		manifest: JSON.stringify(manifest),
		expectedRevision: current.revision,
		createdByKind: host.deps.actorKind,
		createdById: actorId,
		code: {
			files: JSON.stringify(current.files),
			codeLength: appRuntimeCodeLength(current.files),
		},
	});
	if (!saved.ok)
		throw new Error("The app changed. Read the current source and try again.");
	return {
		id: current.id,
		name: current.name,
		revision: saved.revision.revision,
		revisionId,
	};
}

export async function registerAppSchedule(
	host: AppHost,
	input: RegisterAppScheduleInput & { actorId: string },
) {
	await runActor(host);
	const parsed = RegisterAppScheduleInputSchema.parse({
		appId: input.appId,
		expectedRevisionId: input.expectedRevisionId,
		schedule: input.schedule,
	});
	const current = await getAppCode(host, { appId: parsed.appId });
	if (current.proposalId || current.revisionId !== parsed.expectedRevisionId)
		throw new Error(
			"The app changed. Finish its pending edits and read the current source first.",
		);
	const config = AppRuntimeConfigSchema.parse(current.manifest.config);
	if (config.triggers?.some((trigger) => trigger.id === parsed.schedule.id))
		throw new Error("This automatic run already exists. Choose a new name.");
	const manifest = OsGadgetManifestSchema.parse({
		...current.manifest,
		config: {
			...config,
			triggers: [...(config.triggers ?? []), parsed.schedule],
		},
	});
	const switched = await setOsAppTriggerEnabled(host.deps.core, {
		...host.scope,
		gadgetId: current.id,
		revisionId: current.revisionId,
		triggerId: parsed.schedule.id,
		enabled: false,
		definition: appTriggerDefinition(parsed.schedule),
	});
	if (!switched)
		throw new Error("The app changed. Read the current source and try again.");
	const saved = await createOsGadgetRevision(host.deps.core, {
		id: crypto.randomUUID(),
		organizationId: host.deps.organizationId,
		gadgetId: current.id,
		manifest: JSON.stringify(manifest),
		expectedRevision: current.revision,
		createdByKind: host.deps.actorKind,
		createdById: input.actorId,
		code: {
			files: JSON.stringify(current.files),
			codeLength: appRuntimeCodeLength(current.files),
		},
	});
	if (!saved.ok)
		throw new Error("The app changed. Read the current source and try again.");
	return {
		gadgetId: current.id,
		triggerId: parsed.schedule.id,
		name: current.name,
	};
}
