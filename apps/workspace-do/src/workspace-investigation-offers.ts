import {
	MACHINE_FILE_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "@tedix/api-contract/schemas/machine-constants";
import { parseMachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { MACHINE_REQUEST_BUSY } from "@tedix/api-contract/schemas/workspace-machine";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { TurnRequest, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import type { InvestigationBlock, MachineService } from "./machine";
import { machineRpc } from "./machine-rpc";
import type { WorkspaceStorage } from "./runtime";
import type { ClientFrame } from "./wire-client-frames";
import type { TurnPolicy } from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import { fileSearchEvidence } from "./workspace-command-summary";
import type { WorkspaceDoHost } from "./workspace-do-host";

const POLL_MS = 1_500;
const OFFER_PREFIX = "investigation-offer";

interface InvestigationOffer {
	turnId: string;
	actorId: string;
	tediId: string | null;
	machine: string;
	workspace?: string;
	reason: string;
	status: "open" | "selected" | "refused";
}

interface Host {
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	turn(turnId: string): TurnRow | undefined;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	hasConversation(scope: WorkspaceScope, conversationId: string): boolean;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	canInvestigate(
		scope: WorkspaceScope,
		conversationId: string,
		input: Pick<TurnRequest, "actorId" | "tediId">,
	): Promise<boolean>;
	turnPolicy(scope: WorkspaceScope, turnId: string): Promise<TurnPolicy>;
	machineService(): MachineService;
	sendTurn: WorkspaceDoHost["sendTurn"];
}

const offerKey = (conversationId: string, offerId: string) =>
	`${OFFER_PREFIX}:${conversationId}:${offerId}`;

/**
 * A blocked investigation's card, and the one read-only file search it may
 * offer. The offer is bound to the turn, person, tedi, machine and source it
 * was issued for; choosing it checks access again and starts one reply.
 */
export function createInvestigationOffers(host: Host) {
	async function blockInvestigation(
		scope: WorkspaceScope,
		turn: { turnId: string; conversationId: string },
		actor: { userId: string; tediId: string | null },
		block: InvestigationBlock,
		offerable: boolean,
	): Promise<{ offerId?: string }> {
		// One card per turn, also when the agent tries again.
		const blockKey = `investigation-block:${turn.turnId}`;
		const shown = host.store.get<{ offerId?: string }>(blockKey);
		if (shown) return shown;
		host.store.put(blockKey, {});
		const source = host.turn(turn.turnId);
		let offerId: string | undefined;
		if (
			block.readOnly &&
			offerable &&
			source?.actor_kind === "user" &&
			source.actor_id === actor.userId &&
			(await host.canInvestigate(scope, turn.conversationId, {
				actorId: actor.userId,
				tediId: actor.tediId ?? undefined,
			}))
		) {
			offerId = crypto.randomUUID();
			host.store.put(offerKey(turn.conversationId, offerId), {
				turnId: turn.turnId,
				actorId: actor.userId,
				tediId: actor.tediId,
				...block.readOnly,
				reason: block.reason,
				status: "open",
			} satisfies InvestigationOffer);
		}
		host.store.put(blockKey, offerId ? { offerId } : {});
		host.events.append(turn.conversationId, {
			type: "investigation.blocked",
			turnId: turn.turnId,
			reasonCode: block.code,
			reason: block.reason,
			...(offerId && block.readOnly
				? { offer: { offerId, ...block.readOnly } }
				: {}),
		});
		return offerId ? { offerId } : {};
	}

	/** Messages the person sent in this chat after the blocked request. */
	function laterMessages(source: TurnRow, conversationId: string) {
		const turns = host.store.exec<{ turn_id: string }>(
			"SELECT turn_id FROM turns WHERE conversation_id = ? AND actor_id = ? AND actor_kind = 'user' AND first_seq > ? ORDER BY first_seq LIMIT 10",
			conversationId,
			source.actor_id,
			source.first_seq ?? 0,
		);
		return turns.flatMap(({ turn_id }) => {
			const [started] = host.events.ofTurn(turn_id, "turn.started");
			return started?.type === "turn.started" &&
				!started.commandReport &&
				!started.runReport &&
				!started.fromAppId
				? [started.text]
				: [];
		});
	}

	async function selectInvestigationOffer(
		scope: WorkspaceScope,
		frame: Extract<ClientFrame, { type: "select_investigation_offer" }>,
		userId: string,
	) {
		const key = offerKey(frame.conversationId, frame.offerId);
		const offer = host.store.get<InvestigationOffer>(key);
		const source = offer && host.turn(offer.turnId);
		if (
			!offer ||
			!source ||
			offer.actorId !== userId ||
			source.actor_id !== userId ||
			source.conversation_id !== frame.conversationId
		)
			throw new Error("This search offer belongs to the person who asked");
		// A second click, or one replayed after a reconnect, starts nothing.
		if (offer.status !== "open") return;
		if (host.runningTurnIn(frame.conversationId))
			throw new Error(
				"Wait for the current reply to finish, then choose Search files read-only again.",
			);
		host.store.put(key, { ...offer, status: "selected" });
		const settle = (
			status: "started" | "refused",
			message?: string,
		): undefined => {
			if (status === "refused") host.store.put(key, { ...offer, status });
			host.events.append(frame.conversationId, {
				type: "investigation.offer_selected",
				turnId: offer.turnId,
				offerId: frame.offerId,
				status,
				...(message ? { message } : {}),
			});
		};
		const { machine, workspace } = offer;
		let allowed: boolean;
		try {
			const policy = await host.turnPolicy(scope, offer.turnId);
			const machines =
				policy.personSent &&
				!policy.shared &&
				policy.machineAccess &&
				policy.mode !== "ask_every_time" &&
				(await host.canInvestigate(scope, frame.conversationId, {
					actorId: userId,
					tediId: offer.tediId ?? undefined,
				}))
					? await machineRpc(
							{ api: host.machineService() },
							{
								...scope,
								userId,
								...(offer.tediId ? { tediId: offer.tediId } : {}),
							},
						).list()
					: [];
			allowed = machines.some(
				(candidate) =>
					candidate.machineName === machine &&
					candidate.machineTools.includes("find_files") &&
					candidate.machineTools.includes("read_file"),
			);
		} catch {
			// Nothing was decided: the same offer can be chosen again.
			host.store.put(key, offer);
			throw new Error(
				"Tedix couldn't check access just now. Try Search files read-only again in a moment.",
			);
		}
		if (!allowed)
			return settle(
				"refused",
				"Access changed, so the read-only file search can't run here now. Nothing ran.",
			);
		const [request] = host.events.ofTurn(offer.turnId, "turn.started");
		if (request?.type !== "turn.started")
			return settle(
				"refused",
				"The original request is no longer available. Nothing ran.",
			);
		const later = laterMessages(source, frame.conversationId);
		try {
			await host.sendTurn(
				scope,
				{
					turnId: `investigation-offer-reply:${frame.offerId}`,
					conversationId: frame.conversationId,
					actorId: userId,
					actorKind: "user",
					tediId: offer.tediId ?? undefined,
					modelId: request.requestedModelId,
					text: [
						`Original request: ${wrapUntrustedInput(request.text, "original_request")}`,
						...(later.length
							? [
									`Later messages from the person, which the answer must also cover:\n${later
										.map((text) => wrapUntrustedInput(text, "later_message"))
										.join("\n")}`,
								]
							: []),
						`The background command did not start: ${offer.reason} The person chose a read-only file search on ${machine} instead.`,
					].join("\n\n"),
					commandReport: true,
					readOnlyInvestigation: {
						machine,
						...(workspace ? { workspace } : {}),
					},
				},
				"Read-only file search",
			);
		} catch {
			return settle(
				"refused",
				"The read-only file search couldn't start. Nothing ran.",
			);
		}
		settle("started");
	}

	/** One find_files call on the offer's machine and source, read raw. */
	async function findInvestigationFiles(
		scope: WorkspaceScope,
		conversationId: string,
		input: TurnRequest,
		search: { pattern: string; pathPrefix?: string },
		signal: AbortSignal,
	): Promise<{ stop: string } | { paths: string[] }> {
		const { machine, workspace } = input.readOnlyInvestigation!;
		const checked = parseMachineToolInput("find_files", {
			...search,
			maxResults: 12,
			...(workspace ? { workspace } : {}),
		});
		if (!checked.ok)
			return { stop: "No valid file search could be chosen. No search ran." };
		if (!(await host.onlyOpenableBy(scope, input.actorId)))
			return {
				stop: "Reading this computer from this workspace now requires approval. No search ran.",
			};
		if (!host.hasConversation(scope, conversationId))
			return { stop: "The original conversation is no longer available." };
		const rpc = machineRpc(
			{ api: host.machineService(), privateRead: true },
			{
				...scope,
				userId: input.actorId,
				...(input.tediId ? { tediId: input.tediId } : {}),
			},
		);
		try {
			const queued = await rpc.queueCall(
				{ input: checked.input },
				machine,
				"find_files",
				false,
			);
			if (queued.status !== "queued")
				return {
					stop:
						queued.status === "refused"
							? `The file search was refused: ${queued.message}`
							: "The file search could not be queued.",
				};
			const deadline =
				Date.now() +
				MACHINE_TOOL_CALL_CLAIM_WINDOW_MS +
				MACHINE_FILE_ANSWER_WINDOW_MS;
			for (;;) {
				await new Promise((resolve) => setTimeout(resolve, POLL_MS));
				signal.throwIfAborted();
				const call = await rpc
					.readCall(queued.callId)
					.catch((error: unknown) => {
						if (
							error instanceof Error &&
							error.message === MACHINE_REQUEST_BUSY
						)
							return null;
						throw error;
					});
				if (call && call.status !== "pending" && call.status !== "claimed")
					return fileSearchEvidence(call);
				if (Date.now() >= deadline)
					return {
						stop: "The computer did not return the file search in time.",
					};
			}
		} catch {
			signal.throwIfAborted();
			return { stop: "The file search failed or was refused by the computer." };
		}
	}

	return {
		blockInvestigation,
		selectInvestigationOffer,
		findInvestigationFiles,
	};
}
