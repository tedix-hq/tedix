import type { PlatformClient } from "./brain/platform-client";
import type { ChatTurnParams } from "./chat-turn-input";
import {
	assertEvaluationAuthority,
	assertEvaluationWorkflow,
} from "./evaluation-context";
import {
	recordEvaluationEvidence,
	recordEvaluationOutcome,
	type EvaluationDispatchEvidence,
	type EvaluationOutcome,
} from "./evaluation-evidence";

export type EvaluationRecordingHost = {
	env: Cloudflare.Env;
	state: { tediId: string; orgId: string; slug: string };
	storage: DurableObjectStorage;
	assertChatTurnActive(runId: string): Promise<void>;
	getPlatformClient(): Promise<PlatformClient | null>;
};

/** Binds a provider attempt's evaluation evidence to the admitted dispatch. */
export async function recordEvaluationContext(
	host: EvaluationRecordingHost,
	input: EvaluationDispatchEvidence,
): Promise<void> {
	await host.assertChatTurnActive(input.runId);
	const dispatch = await host.storage.get<{ params: ChatTurnParams }>(
		`runtime-admission-workflow:${input.runId}`,
	);
	const platform = await host.getPlatformClient();
	if (!platform) throw new Error("Evaluation evidence store is unavailable");
	if (!dispatch?.params.evaluation)
		throw new Error("Evaluation admission is missing");
	const instructionsObservation = await assertEvaluationWorkflow(
		host.env,
		host.state.orgId,
		host.state.tediId,
		dispatch.params.evaluation,
	);
	const attestation = await recordEvaluationEvidence(input, {
		tediId: host.state.tediId,
		slug: host.state.slug,
		admitted: dispatch?.params.evaluation,
		userText: dispatch?.params.userText,
		runtimeSource: host.env.GIT_SHA,
		instructionsObservation,
		platform,
	});
	await host.storage.put(
		`evaluation-context:${input.runId}:${input.providerAttempt.attemptId}`,
		{
			...attestation,
			conversationId: dispatch.params.conversationId,
		},
	);
	await assertEvaluationAuthority(
		host.env,
		host.state.orgId,
		host.state.tediId,
		dispatch.params.evaluation,
	);
}

export async function recordEvaluationModelReceipt(
	host: EvaluationRecordingHost,
	input: EvaluationOutcome,
): Promise<void> {
	const platform = await host.getPlatformClient();
	if (!platform) throw new Error("Evaluation receipt store is unavailable");
	await recordEvaluationOutcome(input, {
		storage: host.storage,
		platform,
		tediId: host.state.tediId,
	});
}
