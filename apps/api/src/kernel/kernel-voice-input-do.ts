/** STT-only browser dictation for the Tedix OS composer. */
import type { RecordVoiceProviderUsageInput } from "@tedix/api-contract/schemas/billing-provider-costs";
import { WORKERS_AI_STREAMING_STT_MODEL } from "@tedix/voice/provider-models";
import {
	createInstrumentedVoiceTranscriber,
	filterVoiceUtterance,
	installVoiceWireGuard,
	SingleSpeakerGate,
} from "@tedix/voice/runtime";
import { Agent, type Connection, type ConnectionContext } from "agents";
import {
	type Transcriber,
	WorkersAIFluxSTT,
	withVoiceInput,
} from "agents/voice";
import { dictationNames } from "./dictation-names";
import { logKernelVoiceFailure } from "./kernel-voice-log";
import {
	type AiRunner,
	createVoiceGatewayAi,
	withoutRefusedKeyterms,
} from "./voice-gateway-ai";
import { watchVoiceMembership } from "./voice-membership";

interface DictationContext {
	organizationId: string;
	callId: string;
	connectedAt: number;
	providerStartedAt?: number;
	gatewayLogId?: string | null;
	usageRecorded?: boolean;
	/** Tedis, workspaces, projects and apps the speaker may name. */
	names: string[];
}

const VoiceInputBase = withVoiceInput(Agent<Cloudflare.Env>);

export class KernelVoiceInputDO extends VoiceInputBase {
	static options = { hibernate: false, sendIdentityOnConnect: false };

	#activeContext: DictationContext | null = null;
	#contexts = new Map<string, DictationContext>();
	#membershipWatches = new Map<string, () => void>();
	#speakerGate = new SingleSpeakerGate();

	#speechAi = withoutRefusedKeyterms(
		createVoiceGatewayAi({
			beforeRun: async (organizationId) => {
				const [
					{ coreQueryDb, withCoreStore },
					{ requireUnrestrictedModelEgress },
				] = await Promise.all([
					import("@tedix/db/core-store/scope"),
					import("../services/unrouted-model-egress"),
				]);
				await withCoreStore(this.env, () =>
					requireUnrestrictedModelEgress(
						coreQueryDb(this.env),
						organizationId,
						"Live voice",
					),
				);
			},
			ai: () => this.#rawAi(),
			gatewayId: () =>
				(this.env as { AI_GATEWAY_LLM_ID?: string }).AI_GATEWAY_LLM_ID,
			channel: "voice-stt",
			attribution: () => {
				const context = this.#activeContext;
				return context
					? {
							organizationId: context.organizationId,
							sessionId: context.callId,
						}
					: null;
			},
			afterRun: ({ gatewayLogId }) => {
				if (this.#activeContext)
					this.#activeContext.gatewayLogId = gatewayLogId;
			},
		}),
	);

	constructor(...args: ConstructorParameters<typeof VoiceInputBase>) {
		super(...args);
		installVoiceWireGuard(this, {
			log: (event, fields) => this.#log(event, fields),
		});
	}

	override createTranscriber(connection: Connection): Transcriber | null {
		return createInstrumentedVoiceTranscriber({
			base: new WorkersAIFluxSTT(this.#speechAi, {
				eotTimeoutMs: 3000,
				keyterms: this.#contexts.get(connection.id)?.names,
			}),
			fields: () => ({
				conn: connection.id,
				orgId: this.#contexts.get(connection.id)?.organizationId,
			}),
			log: (event, fields) => this.#log(event, fields),
		});
	}

	override async onConnect(
		connection: Connection,
		context: ConnectionContext,
	): Promise<void> {
		const organizationId =
			context.request.headers.get("X-Kernel-Organization-Id") ?? "";
		const userId =
			context.request.headers.get("X-Kernel-Descope-User-Id") ?? "";
		const [stop, names] = await Promise.all([
			watchVoiceMembership(connection, context.request, this.env),
			organizationId && userId
				? dictationNames(this.env, { organizationId, userId })
				: [],
		]);
		if (!stop) return;
		this.#membershipWatches.set(connection.id, stop);
		try {
			(connection as { binaryType?: string }).binaryType = "arraybuffer";
		} catch {
			// Blob normalization in installVoiceWireGuard remains the fallback.
		}
		this.#contexts.set(connection.id, {
			organizationId,
			callId: `kernel-dictation-${this.name}-${connection.id}-${Date.now()}`,
			connectedAt: Date.now(),
			names,
		});
		await super.onConnect(connection, context);
	}

	override beforeCallStart(connection: Connection): boolean {
		const context = this.#contexts.get(connection.id);
		if (!context?.organizationId) return false;
		const claimed = this.#speakerGate.tryClaim(connection, {
			fields: () => ({ conn: connection.id, orgId: context.organizationId }),
			log: (event, fields) => this.#log(event, fields),
		});
		if (claimed) this.#activeContext = context;
		return claimed;
	}

	override afterTranscribe(
		transcript: string,
		connection: Connection,
	): string | null {
		return filterVoiceUtterance(transcript, {
			fields: () => ({
				conn: connection.id,
				orgId: this.#contexts.get(connection.id)?.organizationId,
			}),
			log: (event, fields) => this.#log(event, fields),
		});
	}

	override onCallStart(connection: Connection): void {
		const context = this.#contexts.get(connection.id);
		if (context) context.providerStartedAt = Date.now();
	}

	override async onCallEnd(connection: Connection): Promise<void> {
		this.#speakerGate.release(connection);
		const context = this.#contexts.get(connection.id);
		if (this.#activeContext === context) this.#activeContext = null;
		if (context) await this.#recordUsage(context, Date.now());
		this.#contexts.delete(connection.id);
	}

	override onClose(connection: Connection, ...rest: unknown[]): void {
		this.#membershipWatches.get(connection.id)?.();
		this.#membershipWatches.delete(connection.id);
		const context = this.#contexts.get(connection.id);
		this.#speakerGate.release(connection);
		if (this.#activeContext === context) this.#activeContext = null;
		if (context) this.ctx.waitUntil(this.#recordUsage(context, Date.now()));
		this.#contexts.delete(connection.id);
		(super.onClose as ((...args: unknown[]) => unknown) | undefined)?.(
			connection,
			...rest,
		);
	}

	#rawAi(): AiRunner {
		const ai = (this.env as { AI?: AiRunner }).AI;
		if (!ai) throw new Error("[KernelVoiceInputDO] AI binding unavailable");
		return ai;
	}

	async #recordUsage(
		context: DictationContext,
		endedAt: number,
	): Promise<void> {
		if (
			!context.providerStartedAt ||
			context.usageRecorded ||
			!context.organizationId
		)
			return;
		context.usageRecorded = true;
		const input: RecordVoiceProviderUsageInput = {
			organizationId: context.organizationId,
			providerUsageId: `workers-ai:voice-stt:${context.callId}`,
			gatewayLogId: context.gatewayLogId,
			provider: "workers-ai",
			model: WORKERS_AI_STREAMING_STT_MODEL,
			usageKind: "voice_stt",
			unit: "seconds",
			quantity: Math.max(
				1,
				Math.ceil((endedAt - context.providerStartedAt) / 1000),
			),
			occurredAt: new Date(endedAt).toISOString(),
			metadata: { callId: context.callId, channel: "voice-input" },
		};
		try {
			const [{ coreDb, withCoreStore }, { recordVoiceProviderUsage }] =
				await Promise.all([
					import("@tedix/db/core-store/scope"),
					import("../lib/voice-provider-usage"),
				]);
			await withCoreStore(this.env, () =>
				recordVoiceProviderUsage(coreDb(this.env), input),
			);
		} catch (error) {
			logKernelVoiceFailure("voice.input_usage_write_failed", error);
		}
	}

	#log(event: string, fields?: Record<string, unknown>): void {
		console.log(
			`[KernelVoiceInputDO] ${event}`,
			fields ? JSON.stringify(fields) : "",
		);
	}
}
