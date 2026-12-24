import { CallNotApplied, parseInput } from "./call-failure";
import { z } from "zod";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { operationAllowed } from "@tedix/api-contract/schemas/os-collaborators";
import {
	diffAppText,
	mergeAppFiles,
	mergeAppText,
} from "@tedix/api-contract/utils/app-draft-merge";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import {
	getOsCollaborationProposal,
	listOsCollaborationProposals,
	takeOverOsAppDraft,
} from "@tedix/db/queries/os-workspaces/collaboration";
import type {
	AppChangeConflict,
	AppCode,
	TakenOverAppChange,
	WaitingAppChange,
} from "./data-port";
import { activeGadget, getAppCode } from "./data-port-app-queries";
import { stagedAppDraft } from "./data-port-app-drafts";
import type { AppHost } from "./data-port-apps";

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
	const schema = z
		.object({
			appId: z.string().min(1),
			proposalId: z.string().min(1),
			expectedSequence: z.number().int().nonnegative(),
		})
		.strict();
	const parsed = parseInput(schema, input);
	const { actingUserId, conversationId } = host.deps;
	if (!actingUserId || !conversationId)
		throw new CallNotApplied(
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
		throw new CallNotApplied(
			"Only someone with build access to this workspace can take over app changes",
		);
	const current = await getAppCode(host, { appId: parsed.appId });
	if (current.proposalId)
		throw new CallNotApplied(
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
		throw new CallNotApplied(CHANGE_MOVED);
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
		throw new CallNotApplied(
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
	if (!row) throw new CallNotApplied(CHANGE_MOVED);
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
