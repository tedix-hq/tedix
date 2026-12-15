import { withCoreStore } from "@tedix/db/core-store/scope";
import { BACKGROUND_CONTEXT as BACKGROUND } from "@earendil-works/chord/context";
import { projectPiRecovery } from "./pi-recovery-diagnostic";
import { TediRuntimeRecoveryQuerySchema } from "@tedix/api-contract/schemas/tedi-runtime-diagnostics";
import {
	ROOT_CONVERSATION_ID,
	type Conversation,
	type ConversationWatch,
} from "@earendil-works/pi-durable";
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
