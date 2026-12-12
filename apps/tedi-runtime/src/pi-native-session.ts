import { withCoreStore } from "@tedix/db/core-store/scope";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { logTediRuntimeFailure } from "./runtime-failure-log";
import { readStoredRuntimeAdmission } from "./runtime-admission-do";
import { projectPiRecovery } from "./pi-recovery-diagnostic";
import { TediRuntimeRecoveryQuerySchema } from "@tedix/api-contract/schemas/tedi";
import {
	ROOT_CONVERSATION_ID,
	type Conversation,
	type ConversationWatch,
} from "@earendil-works/pi-durable";
import type { PiApplicationProjection } from "./pi-types";
import type { PiAgent } from "./pi-agent";

export const piNativeSession = {
	/** All new/recovered cognition remains owned by PiHarness's native task graph. */
	async nativePiSession<Env extends Cloudflare.Env, State>(
		agent: PiAgent<Env, State>,
	) {
		return withCoreStore(
			agent["env"],
			async () =>
				agent.piHarness.session(
					String(
						(await agent["ctx"].storage.get<number>(
							"pi-active-conversation-id:v1",
						)) ?? 1,
					),
				),
			(promise) => agent["ctx"].waitUntil(promise),
		);
	},

	/** Native inspection is read-only; waking this existing Agent still runs its normal lifecycle. */
	async inspectRecovery<Env extends Cloudflare.Env, State>(
		agent: PiAgent<Env, State>,
		sessionKey: string,
		operationId?: string,
	) {
		return withCoreStore(
			agent["env"],
			async () => {
				TediRuntimeRecoveryQuerySchema.parse({ sessionKey, operationId });
				if ((agent.state as { sessionKey?: unknown }).sessionKey !== sessionKey)
					throw new Error("pi_recovery_session_mismatch");
				let conversationId =
					(await agent["ctx"].storage.get<number>(
						"pi-active-conversation-id:v1",
					)) ?? 1;
				if (operationId !== undefined) {
					const owner = await agent["ctx"].storage.get<number>(
						`pi-operation-conversation:${operationId}`,
					);
					if (owner === undefined)
						throw new Error("pi_recovery_operation_unavailable");
					conversationId = owner;
				}
				const pi = await agent.piHarness.pi();
				if (
					!(await pi.conversation(
						conversationId as Parameters<typeof pi.conversation>[0],
						BACKGROUND,
					))
				)
					throw new Error("pi_recovery_conversation_unavailable");
				const operation =
					operationId === undefined
						? undefined
						: await (
								await agent.piHarness.storage()
							).submissionByRequest(
								conversationId as Parameters<typeof pi.conversation>[0],
								operationId,
								BACKGROUND,
							);
				if (
					operationId !== undefined &&
					(!operation ||
						operation.requestId !== operationId ||
						operation.conversationId !== conversationId)
				)
					throw new Error("pi_recovery_operation_mismatch");
				return projectPiRecovery({
					sessionKey,
					conversationId,
					inspection: await pi.inspect(BACKGROUND),
					operation,
				});
			},
			(promise) => agent["ctx"].waitUntil(promise),
		);
	},

	async nativeWatch<Env extends Cloudflare.Env, State>(
		agent: PiAgent<Env, State>,
	): Promise<ConversationWatch> {
		return withCoreStore(
			agent["env"],
			async () => (await agent.nativeConversation()).watch(BACKGROUND),
			(promise) => agent["ctx"].waitUntil(promise),
		);
	},

	async nativeConversation<Env extends Cloudflare.Env, State>(
		agent: PiAgent<Env, State>,
	): Promise<Conversation> {
		return withCoreStore(
			agent["env"],
			async () => {
				const id =
					(await agent["ctx"].storage.get<number>(
						"pi-active-conversation-id:v1",
					)) ?? ROOT_CONVERSATION_ID;
				if (id === ROOT_CONVERSATION_ID) await agent.piHarness.root();
				const pi = await agent.piHarness.pi();
				const conversation = await pi.conversation(
					id as Parameters<typeof pi.conversation>[0],
					BACKGROUND,
				);
				if (!conversation) throw new Error("Pi root conversation missing");
				return conversation;
			},
			(promise) => agent["ctx"].waitUntil(promise),
		);
	},

	/**
	 * Import old active-branch rows as passive entries, never as user submissions.
	 * Each old row has a stable request id. Pi dedup handles crash between import
	 * and marker. Original tables remain readable until retention is decided.
	 */
	async importLegacyHistory<Env extends Cloudflare.Env, State>(
		agent: PiAgent<Env, State>,
	): Promise<void> {
		return withCoreStore(
			agent["env"],
			async () => {
				if (
					readStoredRuntimeAdmission(
						agent["ctx"].storage,
						agent["ctx"].id.toString(),
					)
				) {
					await agent.refreshMessages();
					return;
				}
				return (agent["imported"] ??= agent["performLegacyImport"]().catch(
					(error) => {
						agent["imported"] = undefined;
						throw error;
					},
				));
			},
			(promise) => agent["ctx"].waitUntil(promise),
		);
	},

	async performLegacyImport<Env extends Cloudflare.Env, State>(
		agent: PiAgent<Env, State>,
	): Promise<void> {
		if (await agent["ctx"].storage.get<boolean>("pi:legacy-imported:v1")) {
			await agent.refreshMessages();
			return;
		}
		await agent["assertLegacySubmissionsSettled"]();
		const conversation = await agent.nativeConversation();
		if ((await conversation.context(BACKGROUND)).entries.length !== 0) {
			// Unmarked Pi data is only acceptable when it consists of this migration.
			// Mixing unrelated Pi data and legacy history could splice conversations.
			const entries = (await conversation.context(BACKGROUND)).entries;
			if (entries.some((entry) => entry.kind !== "tedix.legacy-message")) {
				throw new Error(
					"Unmarked Pi transcript contains non-migration entries",
				);
			}
		}
		for await (const message of agent["legacySessions"].session().history()) {
			// Legacy history is passive context. A row that cannot be projected
			// (empty, interrupted or unsupported) is skipped and counted, never
			// allowed to make the whole conversation unusable.
			let model: Awaited<ReturnType<PiApplicationProjection["legacy"]>>;
			try {
				model = await agent["appProjection"].legacy(message);
			} catch (error) {
				logTediRuntimeFailure("tedi.pi.legacy_message_skipped", error);
				continue;
			}
			if (!model?.length) continue;
			const admitted = await conversation.submit(
				{
					type: "write",
					requestId: `tedix:legacy:v1:${message.id}`,
					entry: {
						kind: "tedix.legacy-message",
						model,
						data: { originalId: message.id, originalRole: message.role },
					},
				},
				BACKGROUND,
			);
			const settled = await admitted.wait(BACKGROUND);
			if (settled.status !== "done")
				throw new Error(`Legacy import failed: ${message.id}`);
			if (settled.type !== "write")
				throw new Error("Passive legacy import returned cognitive input");
			await agent["ctx"].storage.put(`pi-ui-entry:${settled.entry}`, message);
			agent["uiDisplays"].set(settled.entry, message);
		}
		await agent["ctx"].storage.put("pi:legacy-imported:v1", true);
		await agent.refreshMessages();
	},

	async assertLegacySubmissionsSettled<Env extends Cloudflare.Env, State>(
		agent: PiAgent<Env, State>,
	): Promise<void> {
		const tables = [
			...agent["ctx"].storage.sql.exec<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cf_think_submissions'",
			),
		];
		if (tables.length !== 0) {
			const unsettled = [
				...agent["ctx"].storage.sql.exec<{ submission_id: string }>(
					"SELECT submission_id FROM cf_think_submissions WHERE status NOT IN ('completed','aborted','skipped','error') LIMIT 1",
				),
			];
			if (unsettled.length !== 0)
				throw new Error(
					"Pending Think submission prevents Pi transcript migration",
				);
		}
		if (await agent["ctx"].storage.get("facet-pending-submission")) {
			throw new Error(
				"Pending Think facet receipt requires reconciliation before Pi migration",
			);
		}
	},

	async forkForRegeneration<Env extends Cloudflare.Env, State>(
		agent: PiAgent<Env, State>,
		operationId: string,
	): Promise<void> {
		return withCoreStore(
			agent["env"],
			async () => {
				const pi = await agent.piHarness.pi();
				const sourceId = await agent["ctx"].storage.get<number>(
					`pi-operation-conversation:${operationId}`,
				);
				if (sourceId === undefined)
					throw new Error(
						"Regeneration original operation has no native conversation owner",
					);
				const source = await pi.conversation(
					sourceId as Parameters<typeof pi.conversation>[0],
					BACKGROUND,
				);
				if (!source)
					throw new Error("Regeneration original conversation missing");
				const original = await (
					await agent.piHarness.storage()
				).submissionByRequest(source.id, operationId, BACKGROUND);
				if (
					!original ||
					original.type !== "input" ||
					original.status !== "done"
				)
					throw new Error(
						"Regeneration requires an exact completed input submission",
					);
				const entries = await source.entries(
					{ maxEntryId: original.entry },
					2,
					undefined,
					BACKGROUND,
				);
				const previous = entries.items.find(
					(entry) => entry.id < original.entry,
				);
				const branch = previous
					? await source.fork(
							previous.id,
							{ ownership: { kind: "ownerless" } },
							BACKGROUND,
						)
					: await pi.createConversation(
							{ ownership: { kind: "ownerless" } },
							BACKGROUND,
						);
				await agent["ctx"].storage.put(
					"pi-active-conversation-id:v1",
					branch.id,
				);
				await agent.onPiMessagesCleared();
				await agent.refreshMessages();
			},
			(promise) => agent["ctx"].waitUntil(promise),
		);
	},
};
