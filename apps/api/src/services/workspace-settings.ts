import { call, ORPCError } from "@orpc/server";
import { canBeChatDefault } from "@tedix/api-contract/schemas/model-catalog-projection";
import { modelUnavailableReason } from "@tedix/api-contract/utils/model-guide";
import { withChatDefault } from "@tedix/api-contract/schemas/model-catalog-preferences";
import { getOrganizationChatModelPreferences } from "@tedix/db/queries/model-catalog";
import {
	type WorkspacePreferencesPatch,
	type WorkspaceSettingsAction,
	WorkspaceSettingsInputSchema,
	type WorkspaceSettingsRead,
	type WorkspaceSettingsResult,
	type WorkspaceSupportRequest,
} from "@tedix/api-contract/schemas/workspace-settings";
import {
	redactSupportReport,
	supportPayloadDigest,
} from "@tedix/api-contract/utils/support-report";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "../rpc/context";
import { requireOrgId } from "../rpc/org-scope";
import { supportConfig } from "./support";
import { workspaceSenderContext } from "./workspace-sender";

const refused = (message: string): WorkspaceSettingsResult => ({
	status: "refused",
	message,
});

class SettingsRefusal extends Error {}

type Context = BaseContext;

/** Another tab can save between the read and the write; the change is re-applied. */
const SAVE_ATTEMPTS = 3;

async function savedOverConflicts<T>(save: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt += 1) {
		try {
			return await save();
		} catch (error) {
			if (
				attempt === SAVE_ATTEMPTS ||
				!(error instanceof ORPCError) ||
				error.code !== "CONFLICT"
			)
				throw error;
		}
	}
}

async function usableModels(context: Context) {
	const { modelCatalogContractRouter } =
		await import("../rpc/routers/model-catalog");
	const { models } = await call(
		modelCatalogContractRouter.list,
		{ includeDenied: false },
		{ context },
	);
	return models
		.filter((model) => model.allowed && model.selectable)
		.map(({ ref, label, contextTokens, reasoning, imageInput }) => ({
			ref,
			label,
			contextTokens,
			reasoning,
			imageInput,
		}));
}

async function readProfile(context: Context) {
	const { userProfileContractRouter } =
		await import("../rpc/routers/user-profile");
	return call(userProfileContractRouter.getMine, {}, { context });
}

async function readPreferences(context: Context) {
	const { userSettingsContractRouter } =
		await import("../rpc/routers/user-settings");
	return call(userSettingsContractRouter.getPreferences, {}, { context });
}

/** The part of the saved preferences a chat may show or change. */
function shownPreferences(
	state: Pick<
		Awaited<ReturnType<typeof readPreferences>>,
		"preferences" | "updatedAt"
	>,
) {
	const { preferences: saved } = state;
	const { density, writingStyle, language, contextItems } =
		saved.decisionCards ?? {};
	return {
		theme: saved.theme,
		density: saved.density,
		locale: saved.locale,
		timezone: saved.timezone,
		accessibility: saved.accessibility,
		notifications: saved.notifications,
		conversationModelRef: saved.conversationModelRef,
		conversationReasoningEffort: saved.conversationReasoningEffort,
		conversationTediId: saved.conversationTediId ?? null,
		suggestNextMessage: saved.suggestNextMessage ?? true,
		favoriteModelRefs: saved.favoriteModelRefs ?? [],
		decisionCards: { density, writingStyle, language, contextItems },
		updatedAt: state.updatedAt,
	};
}

/** One list failing, such as for a missing permission, keeps the other. */
async function connectedAgents(context: Context) {
	const [{ poppyAgentContractRouter }, { personalAgentInboundContractRouter }] =
		await Promise.all([
			import("../rpc/routers/poppy-agent"),
			import("../rpc/routers/personal-agent-inbound"),
		]);
	const organizationId = requireOrgId(context);
	const [signedIn, enrolled] = await Promise.all([
		call(poppyAgentContractRouter.listConnected, undefined, { context }).then(
			({ items }) =>
				items
					.filter((agent) => agent.organizationId === organizationId)
					.map(({ clientName, domain, permissions, lastUsedAt }) => ({
						name: clientName,
						domain,
						permissions,
						lastUsedAt,
					})),
			refusalOf,
		),
		call(personalAgentInboundContractRouter.list, {}, { context }).then(
			(rows) =>
				rows.map(({ id, sourceAgentName, projectId, active, createdAt }) => ({
					id,
					name: sourceAgentName,
					projectId,
					active,
					createdAt,
				})),
			refusalOf,
		),
	]);
	return { signedIn, enrolled };
}

/** Errors a procedure throws instead of acting, in words for the person. */
const REFUSAL_CODES: ReadonlySet<string> = new Set([
	"BAD_REQUEST",
	"UNAUTHORIZED",
	"FORBIDDEN",
	"NOT_FOUND",
	"CONFLICT",
	"PRECONDITION_FAILED",
]);

function isRefusal(error: unknown): error is ORPCError<string, unknown> {
	return error instanceof ORPCError && REFUSAL_CODES.has(error.code);
}

function refusalOf(error: unknown): { refusal: string } {
	if (isRefusal(error)) return { refusal: error.message };
	throw error;
}

async function readRouting(
	context: Context,
	target: { workItemId?: string; projectId?: string },
) {
	const { routingModeRouter } = await import("../rpc/routers/routing-mode");
	const [state, resolved] = await Promise.all([
		call(routingModeRouter.get, {}, { context }),
		target.workItemId || target.projectId
			? call(routingModeRouter.resolve, target, { context })
			: undefined,
	]);
	return {
		organization: state.organization,
		canEdit: state.canEdit,
		pins: state.pins.map(({ scope, scopeId, label, mode, updatedAt }) => ({
			scope,
			scopeId,
			label,
			mode,
			updatedAt,
		})),
		...(resolved ? { resolved } : {}),
	};
}

/** What new chats start with, and the models an owner or admin can choose for it. */
async function newChatModel(context: Context) {
	const { modelCatalogContractRouter } =
		await import("../rpc/routers/model-catalog");
	const [preferences, { models, personChatModelRef }] = await Promise.all([
		getOrganizationChatModelPreferences(context.db, requireOrgId(context)),
		call(
			modelCatalogContractRouter.list,
			{ includeDenied: false },
			{ context },
		),
	]);
	return {
		preferences,
		modelRef: preferences?.defaultRef ?? null,
		available: models
			.filter(canBeChatDefault)
			.map(({ ref, label, payer }) => ({ ref, label, payer })),
		effectiveModelRef: personChatModelRef,
	};
}

/**
 * Every chat model this organization has, with whether people can pick it
 * for a new chat now. A model no provider of the organization serves is not
 * in its catalog and so not listed.
 */
async function chatModels(context: Context) {
	const { modelCatalogContractRouter } =
		await import("../rpc/routers/model-catalog");
	const [preferences, { models }] = await Promise.all([
		getOrganizationChatModelPreferences(context.db, requireOrgId(context)),
		call(modelCatalogContractRouter.list, { includeDenied: true }, { context }),
	]);
	return {
		preferences,
		models: models.map((model) => ({
			ref: model.ref,
			label: model.label,
			provider: model.provider,
			payer: model.payer,
			state: model.hiddenByOrganization
				? ("hidden" as const)
				: model.lifecycle !== "active"
					? ("retired" as const)
					: !model.selectable
						? ("hidden_by_provider" as const)
						: model.allowed
							? ("offered" as const)
							: ("unavailable" as const),
			...(model.allowed
				? {}
				: { reason: modelUnavailableReason(model) ?? undefined }),
		})),
	};
}

async function readSettings(
	context: Context,
	input: WorkspaceSettingsRead,
): Promise<unknown> {
	switch (input.view) {
		case "profile": {
			const { name, email, avatarUrl, updatedAt } = await readProfile(context);
			return { name, email, hasPicture: avatarUrl !== null, updatedAt };
		}
		case "preferences":
			return shownPreferences(await readPreferences(context));
		case "models":
			return usableModels(context);
		case "new_chat_model": {
			const { modelRef, available, effectiveModelRef } =
				await newChatModel(context);
			return { modelRef, available, effectiveModelRef };
		}
		case "chat_models": {
			const { preferences, models } = await chatModels(context);
			return { defaultRef: preferences?.defaultRef ?? null, models };
		}
		case "computers": {
			const { listDevicesProcedure } =
				await import("../rpc/routers/machines-devices");
			const { devices } = await call(listDevicesProcedure, undefined, {
				context,
			});
			return devices.map(({ name, linkedBy, linkedAt, lastSeenAt }) => ({
				name,
				linkedBy: linkedBy.name,
				linkedByYou: linkedBy.userId === context.userId,
				linkedAt,
				lastSeenAt,
			}));
		}
		case "computer_grants": {
			const { listGrantsProcedure } =
				await import("../rpc/routers/machines-grants");
			const { grants } = await call(
				listGrantsProcedure,
				{ machine: input.machine },
				{ context },
			);
			return grants.map(
				({ machine, tediId, rule, createdAt, expiresAt, active }) => ({
					machine,
					tediId,
					rule,
					createdAt,
					expiresAt,
					active,
				}),
			);
		}
		case "computer_calls": {
			const { machinesContractRouter } =
				await import("../rpc/routers/machines");
			const page = await call(
				machinesContractRouter.listToolCalls,
				{
					machine: input.machine,
					writesOnly: !input.includeReads,
					order: "newest",
					cursor: input.cursor,
					limit: 25,
				},
				{ context },
			);
			// Inputs hold commands and file text, so they stay on the page.
			return {
				from: page.from,
				until: page.until,
				calls: page.calls.map(
					({
						callId,
						machine,
						tool,
						status,
						requestedBy,
						createdAt,
						finishedAt,
					}) => ({
						callId,
						machine,
						tool,
						status,
						requestedBy,
						createdAt,
						finishedAt,
					}),
				),
				nextCursor: page.nextCursor,
			};
		}
		case "connected_agents":
			return connectedAgents(context);
		case "coding_agents": {
			const { externalAgentIdentityContractRouter } =
				await import("../rpc/routers/external-agent-identity");
			const rows = await call(
				externalAgentIdentityContractRouter.listPrincipals,
				{ organizationId: requireOrgId(context), limit: 100 },
				{ context },
			);
			return rows.map(
				({ id, displayName, platform, status, expiresAt, lastSeenAt }) => ({
					id,
					name: displayName,
					platform,
					status,
					expiresAt,
					lastSeenAt,
				}),
			);
		}
		case "routing":
			return readRouting(context, input);
		case "routing_history": {
			const { routingModeRouter } = await import("../rpc/routers/routing-mode");
			const page = await call(
				routingModeRouter.history,
				{ workItemId: input.workItemId, cursor: input.cursor, limit: 20 },
				{ context },
			);
			return {
				picks: page.data.map(
					({
						at,
						workItemId,
						workTitle,
						mode,
						modeSource,
						status,
						executor,
						model,
						reason,
						repeatCount,
					}) => ({
						at,
						workItemId,
						workTitle,
						mode,
						modeSource,
						status,
						executor,
						model,
						reason,
						repeatCount,
					}),
				),
				nextCursor: page.nextCursor,
			};
		}
		case "routing_profile": {
			const { routingModeRouter } = await import("../rpc/routers/routing-mode");
			return call(routingModeRouter.getProfile, input.target, { context });
		}
		case "agent_versions": {
			const { listHarnessVersionsProcedure } =
				await import("../rpc/routers/harness-versions");
			const { versions } = await call(
				listHarnessVersionsProcedure,
				{ tediId: input.tediId, limit: 20 },
				{ context },
			);
			return versions.map(
				({
					id,
					version,
					runtimeKind,
					promotionStatus,
					parentVersionId,
					reason,
					createdAt,
				}) => ({
					id,
					version,
					runtimeKind,
					promotionStatus,
					parentVersionId,
					reason,
					createdAt,
				}),
			);
		}
		case "compare_agent_versions": {
			const [
				{ compareHarnessVersionsProcedure },
				{ getEvalSummaryForVersionProcedure },
			] = await Promise.all([
				import("../rpc/routers/harness-versions"),
				import("../rpc/routers/harness-eval-procedures"),
			]);
			const [compared, tests] = await Promise.all([
				call(
					compareHarnessVersionsProcedure,
					{
						tediId: input.tediId,
						candidateHarnessVersionId: input.candidate,
						baseHarnessVersionId: input.base,
					},
					{ context },
				),
				call(
					getEvalSummaryForVersionProcedure,
					{ tediId: input.tediId, harnessVersionId: input.candidate },
					{ context },
				),
			]);
			return {
				base: compared.base?.id ?? null,
				candidate: compared.candidate.id,
				promotionStatus: compared.candidate.promotionStatus,
				changes: compared.componentDiffs.map(({ component, status }) => ({
					component,
					status,
				})),
				tests,
			};
		}
		case "support_requests": {
			const { supportContractRouter } = await import("../rpc/routers/support");
			const { items } = await call(
				supportContractRouter.mine,
				{ limit: 25 },
				{ context },
			);
			return items.map(supportStatus);
		}
	}
}

function supportStatus(receipt: {
	title: string;
	language: WorkspaceSupportRequest["language"];
	ticketId: string;
	version: number;
	status: string;
	waitingOn: string;
	statusUrl: string;
	recordedAt: string;
	nextUpdateDue: string;
	publicUpdates: readonly {
		body: string;
		nextStep: string;
		createdAt: string;
	}[];
}) {
	return {
		title: receipt.title,
		language: receipt.language,
		ticketId: receipt.ticketId,
		version: receipt.version,
		status: receipt.status,
		waitingOn: receipt.waitingOn,
		url: receipt.statusUrl,
		recordedAt: receipt.recordedAt,
		nextUpdateDue: receipt.nextUpdateDue,
		updates: receipt.publicUpdates
			.slice(-5)
			.map(({ body, nextStep, createdAt }) => ({ body, nextStep, createdAt })),
	};
}

async function updateProfile(context: Context, name: string) {
	const { userProfileContractRouter } =
		await import("../rpc/routers/user-profile");
	return savedOverConflicts(async () => {
		const { revision } = await readProfile(context);
		const saved = await call(
			userProfileContractRouter.updateMine,
			{ name, expectedRevision: revision },
			{ context },
		);
		return { name: saved.name, updatedAt: saved.updatedAt };
	});
}

async function updatePreferences(
	context: Context,
	patch: WorkspacePreferencesPatch,
) {
	const { accessibility, notifications, decisionCards, ...rest } = patch;
	const refs = [
		...(rest.conversationModelRef ? [rest.conversationModelRef] : []),
		...(rest.favoriteModelRefs ?? []),
	];
	if (refs.length) {
		const usable = new Set((await usableModels(context)).map(({ ref }) => ref));
		const unknown = refs.filter((ref) => !usable.has(ref));
		if (unknown.length)
			throw new SettingsRefusal(
				`This organization does not offer ${unknown.join(", ")}. Choose a ref from the models view. Nothing was changed.`,
			);
	}
	if (
		rest.conversationTediId &&
		(
			await getTediByIdForOrganization(
				context.db,
				rest.conversationTediId,
				requireOrgId(context),
			)
		)?.status !== "active"
	)
		throw new SettingsRefusal(
			"No active tedi with that ID in this organization. Nothing was changed.",
		);
	const { userSettingsContractRouter } =
		await import("../rpc/routers/user-settings");
	return savedOverConflicts(async () => {
		const { preferences, revision } = await readPreferences(context);
		// The approval defaults are left out: without a scope the API keeps them.
		const { autonomy: _kept, ...saved } = preferences;
		return shownPreferences(
			await call(
				userSettingsContractRouter.updatePreferences,
				{
					expectedRevision: revision,
					preferences: {
						...saved,
						...rest,
						accessibility: { ...saved.accessibility, ...accessibility },
						notifications: { ...saved.notifications, ...notifications },
						...(decisionCards
							? { decisionCards: { ...saved.decisionCards, ...decisionCards } }
							: {}),
					},
				},
				{ context },
			),
		);
	});
}

async function requestSupport(
	context: Context,
	input: WorkspaceSupportRequest,
	approvalId: string,
) {
	// Without Support on this installation nothing is sent, so say so plainly.
	await supportConfig(context).catch((error: unknown) => {
		throw error instanceof ORPCError
			? new SettingsRefusal(error.message)
			: error;
	});
	const { ticketId, expectedVersion, retest, ...text } = input;
	const report = redactSupportReport({
		...text,
		origin: "agent",
		diagnosticRefs: [],
	});
	const { supportContractRouter } = await import("../rpc/routers/support");
	return supportStatus(
		await call(
			supportContractRouter.file,
			{
				// One approved card files once, also when the call is repeated.
				idempotencyKey: `workspace-approval:${approvalId}`,
				report,
				consent: {
					reference: `Workspace approval ${approvalId}`,
					payloadDigest: await supportPayloadDigest(report),
					approved: true,
				},
				ticketId,
				expectedVersion,
				retest,
			},
			{ context },
		),
	);
}

async function applySettings(
	context: Context,
	action: WorkspaceSettingsAction,
	approvalId: string | undefined,
): Promise<unknown> {
	const approved = () => {
		if (!approvalId)
			throw new SettingsRefusal(
				"The person approves this on its own card first. Nothing was changed.",
			);
		return approvalId;
	};
	switch (action.operation) {
		case "read":
			return readSettings(context, action.input);
		case "updateProfile":
			return updateProfile(context, action.input.name);
		case "updatePreferences":
			return updatePreferences(context, action.input);
		case "manageRule": {
			const workspaceRuleApprovalId = approved();
			// These cards show the whole rule text, so an owner's or admin's yes is
			// also their approval of it. A retire or restore card names only an id.
			const signed = { context: { ...context, workspaceRuleApprovalId } };
			const { rulesContractRouter: rules } =
				await import("../rpc/routers/rules");
			switch (action.input.action) {
				case "create": {
					const { action: _, ...input } = action.input;
					return call(rules.create, input, signed);
				}
				case "update": {
					const { action: _, ...input } = action.input;
					return call(rules.update, input, signed);
				}
				case "retire":
				case "restore": {
					const { action: method, ...input } = action.input;
					return call(rules[method], input, { context });
				}
			}
		}
		case "setRoutingMode": {
			approved();
			const { routingModeRouter } = await import("../rpc/routers/routing-mode");
			await call(routingModeRouter.set, action.input, { context });
			return readRouting(context, {});
		}
		case "setNewChatModel": {
			approved();
			const { modelRef } = action.input;
			const { preferences, available } = await newChatModel(context);
			const chosen = available.find(({ ref }) => ref === modelRef);
			if (modelRef && !chosen)
				throw new SettingsRefusal(
					"New chats cannot start with that model. Read new_chat_model for the available ones. Nothing was changed.",
				);
			const { updateOrganizationContract } =
				await import("../rpc/routers/organization-update");
			await call(
				updateOrganizationContract,
				{
					organizationId: requireOrgId(context),
					metadata: {
						chatModels: withChatDefault(preferences, chosen ?? null),
					},
				},
				{ context },
			);
			return { modelRef };
		}
		case "setChatModels": {
			approved();
			const { show = [], hide = [] } = action.input;
			const { preferences, models } = await chatModels(context);
			const known = new Map(models.map((model) => [model.ref, model]));
			const unknown = [...show, ...hide].filter((ref) => !known.has(ref));
			if (unknown.length)
				throw new SettingsRefusal(
					`This organization has no model ${unknown.join(", ")}. Read chat_models for the ones it has. Nothing was changed.`,
				);
			const fixed = show.filter((ref) => {
				const state = known.get(ref)?.state;
				return state === "retired" || state === "hidden_by_provider";
			});
			if (fixed.length)
				throw new SettingsRefusal(
					`${fixed.join(", ")} cannot be shown from here: a retired model is no longer offered by Tedix, and a model hidden on its provider is shown again in Settings > Providers. Nothing was changed.`,
				);
			if (preferences?.defaultRef && hide.includes(preferences.defaultRef))
				throw new SettingsRefusal(
					"New chats start with that model, so it cannot be hidden. Change what new chats start with first. Nothing was changed.",
				);
			const hidden = new Set(preferences?.hiddenRefs ?? []);
			for (const ref of hide) hidden.add(ref);
			for (const ref of show) hidden.delete(ref);
			if (
				!models.some(
					({ ref, state }) =>
						state !== "retired" &&
						state !== "hidden_by_provider" &&
						!hidden.has(ref),
				)
			)
				throw new SettingsRefusal(
					"That would leave no model to chat with. Nothing was changed.",
				);
			const { updateOrganizationContract } =
				await import("../rpc/routers/organization-update");
			await call(
				updateOrganizationContract,
				{
					organizationId: requireOrgId(context),
					metadata: {
						chatModels: {
							...(preferences ?? { order: [] }),
							hiddenRefs: [...hidden],
						},
					},
				},
				{ context },
			);
			return { shown: show, hidden: hide };
		}
		case "setRoutingProfile": {
			approved();
			const { routingModeRouter } = await import("../rpc/routers/routing-mode");
			return call(routingModeRouter.setProfile, action.input, { context });
		}
		case "promoteAgentVersion": {
			approved();
			const { promoteHarnessVersionProcedure } =
				await import("../rpc/routers/harness-versions");
			const { decision } = await call(
				promoteHarnessVersionProcedure,
				{ harnessVersionId: action.input.versionId },
				{ context },
			);
			if (!decision) throw new SettingsRefusal("No such agent version.");
			return decision;
		}
		case "requestSupport":
			return requestSupport(context, action.input, approved());
	}
}

/**
 * The settings a person asks the agent to read or change in their own private
 * chat. Called only by the dedicated WorkerEntrypoint: the store says who sent
 * the turn and that nobody else can open the workspace. Membership is read
 * live here, and each procedure then checks that person's access itself.
 */
export async function workspaceSettings(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceSettingsResult> {
	const parsed = WorkspaceSettingsInputSchema.safeParse(input);
	if (!parsed.success) return refused("The settings request is invalid.");
	const { action, approvalId, ...request } = parsed.data;
	const sender = await workspaceSenderContext(
		env,
		request,
		"workspace-settings",
	).catch((error: unknown) => {
		console.warn({
			component: "workspace_settings",
			exception: safeExceptionTopology(error),
		});
		return null;
	});
	const userId = sender?.member.userId;
	if (
		!sender ||
		!userId ||
		sender.workspace.visibility !== "private" ||
		sender.workspace.ownerUserId !== request.userId
	)
		return refused(
			"Settings need an active member of the organization in their own private workspace. Nothing was read or changed.",
		);
	try {
		return {
			status: "ok",
			value: await applySettings(
				{ ...sender.context, userId },
				action,
				approvalId,
			),
		};
	} catch (error) {
		if (error instanceof SettingsRefusal) return refused(error.message);
		// Any other failure of a write leaves its outcome open: not a refusal.
		if (isRefusal(error)) return refused(error.message);
		throw error;
	}
}
