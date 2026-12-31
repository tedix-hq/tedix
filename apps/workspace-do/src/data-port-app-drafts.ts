import {
	AppChangeOperationsSchema,
	checkChangeOperations,
	withChangeOperations,
} from "./app-change-operations";
import { CallNotApplied, parseInput } from "./call-failure";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import type {
	DiscardAppDraft,
	PublishAppDraft,
	StagedAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import { proposeOsAppFileEdits } from "@tedix/db/queries/os-workspaces/collaboration-app-edit";
import { z } from "zod";
import type { AppCode, CreatedApp, EditAppFilesInput } from "./data-port";
import { getAppCode } from "./data-port-app-queries";
import type { AppHost } from "./data-port-apps";

export async function editAppFiles(
	host: AppHost,
	input: EditAppFilesInput & { actorId: string },
): Promise<AppCode> {
	const schema = z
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
			operations: AppChangeOperationsSchema.optional(),
			actorId: z.string().min(1),
		})
		.strict()
		.refine((value) => value.edits.length > 0 || value.restoreRevisionId, {
			message: "An app edit needs at least one change",
		});
	const parsed = parseInput(schema, input);
	if (!host.deps.conversationId)
		throw new CallNotApplied("App edits require a workspace conversation");
	const current = await getAppCode(host, { appId: parsed.appId });
	if (current.revisionId !== parsed.expectedRevisionId)
		throw new CallNotApplied(
			"App revision conflict; read the current source before editing again",
		);
	// Going back keeps today's settings and access; the files return, with the
	// operations that name their functions.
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
		throw new CallNotApplied("That is already the app's current version");
	const { operations } = parsed;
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
			operations: operations
				? (declared) => withChangeOperations(declared, operations)
				: earlier && (() => earlier.manifest.operations ?? []),
			summary:
				earlier && parsed.edits.length === 0
					? `Restored from version ${earlier.revision}.`
					: undefined,
			createdByKind: host.deps.actorKind,
			createdById: parsed.actorId,
		},
		async (content) => {
			if (operations) checkChangeOperations(content.files, operations);
			await host.deps.validateAppSource(
				content.files,
				content.manifest.config?.compatibilityDate,
			);
		},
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

export async function stagedAppDraft(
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
		throw new CallNotApplied("Publishing requires a workspace conversation");
	return host.deps.publishAppDraft(input);
}

export async function discardAppDraft(
	host: AppHost,
	input: DiscardAppDraft,
): Promise<{ discarded: true }> {
	if (!host.deps.discardAppDraft)
		throw new CallNotApplied(
			"Only a person's own message in a workspace chat can discard its draft; use Discard on the draft's card",
		);
	return host.deps.discardAppDraft(input);
}
