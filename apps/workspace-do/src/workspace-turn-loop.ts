import type { Message } from "@earendil-works/pi-ai";
import {
	hydrateWorkspaceImages,
	type WorkspaceImageAttachment,
} from "./attachments";
import { usesWorkspacePiPilot, type WorkspaceEnv } from "./env";
import type { ModelPort } from "./model";
import type { SandboxRunResult, WorkspaceSandbox } from "./runtime";
import {
	type AddedMessage,
	runTurn,
	type TurnProgress,
	type TurnResult,
} from "./turn-loop";
import type { TurnPlan } from "./workspace-plan-types";
import { summarizeHistory } from "./turn-summary";

/** What the loop reports while it runs; the object turns it into wire events. */
export type LoopEvent = { type: string; data?: Record<string, unknown> };

/**
 * Each code run of a turn has its own id, carried by the stubs in its `env`.
 * The workspace accepts a call only from the run the turn is waiting for.
 */
export interface CodeRuns {
	/** Sandbox `env` for one run: one loopback stub per binding. */
	env(runId: string, operationId?: string): Record<string, unknown>;
	start(runId: string, supportsImages: boolean): void | Promise<void>;
	end(runId: string, operationId?: string): Promise<CodeRunEffects | undefined>;
	timeoutMs: number;
}

export interface CodeRunEffects {
	unknownCalls?: SandboxRunResult["unknownCalls"];
	files: string[];
	imageAttachments: WorkspaceImageAttachment[];
}

/** Everything a turn needs from the host, whichever object runs it. */
export interface ExecuteTurnHost {
	env: WorkspaceEnv;
	sandbox: WorkspaceSandbox;
	codeRuns: CodeRuns;
	emit: (event: LoopEvent) => void | Promise<void>;
	save: (progress: TurnProgress) => void | Promise<void>;
	takeAdded: () => AddedMessage[] | Promise<AddedMessage[]>;
	beforeModel?: (step: number) => void;
	resumeStep?: number;
	signal?: AbortSignal;
	model: ModelPort;
}

export async function runTurnCode(
	sandbox: WorkspaceSandbox,
	codeRuns: CodeRuns,
	supportsImages: boolean,
	code: string,
	operationId?: string,
) {
	const runId = crypto.randomUUID();
	await codeRuns.start(runId, supportsImages);
	// However the run ends, its id stops being accepted before the
	// model reads the result: code still executing after a timeout
	// cannot change anything behind the model's back.
	let result: SandboxRunResult | undefined;
	let effects: CodeRunEffects | undefined;
	try {
		result = await sandbox.run({
			code,
			env: codeRuns.env(runId, operationId),
			indexedCalls: operationId !== undefined,
			timeoutMs: codeRuns.timeoutMs,
		});
	} finally {
		effects = await codeRuns.end(runId, operationId);
	}
	if (effects?.files.length) result.logs.push(...effects.files);
	return {
		...result,
		unknownCalls: effects?.unknownCalls,
		imageAttachments: effects?.imageAttachments,
	};
}

export async function executeTurn(
	plan: TurnPlan,
	host: ExecuteTurnHost,
): Promise<TurnResult> {
	const indexedCalls = usesWorkspacePiPilot(host.env, plan.scope);
	const prepareMessages = (messages: Message[]) =>
		hydrateWorkspaceImages(
			messages,
			host.env.SKILL_ARTIFACTS,
			plan.scope,
			host.model.supportsImages === true,
		);
	return runTurn(
		{
			model: host.model,
			prepareMessages,
			runCode: (code, operationId) =>
				runTurnCode(
					host.sandbox,
					host.codeRuns,
					host.model.supportsImages === true,
					code,
					indexedCalls ? operationId : undefined,
				),
			emit: host.emit,
			save: host.save,
			beforeModel: host.beforeModel,
			takeAdded: host.takeAdded,
			signal: host.signal,
			summarize: (messages, priorSummary) =>
				summarizeHistory(host.model, messages, priorSummary, host.signal),
		},
		{
			turnId: plan.turnId,
			systemPrompt: plan.systemPrompt,
			priorSummary: plan.priorSummary,
			history: plan.history,
			userText: plan.userText,
			imageAttachments: plan.imageAttachments,
			resumeStep: host.resumeStep,
		},
	);
}
