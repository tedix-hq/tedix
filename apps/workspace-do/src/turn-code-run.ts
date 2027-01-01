import type { WorkspaceImageAttachment } from "./attachments";
import { callFailureText, unknownActionResult } from "./call-failure";
import type {
	SandboxRunResult,
	ScriptReplay,
	WorkspaceSandbox,
} from "./runtime";

/** What a turn reports while it runs; the object turns it into wire events. */
export type LoopEvent = { type: string; data?: Record<string, unknown> };

/**
 * Each code run of a turn has its own id, carried by the stubs in its `env`.
 * The workspace accepts a call only from the run the turn is waiting for.
 */
interface CodeRuns {
	/** Sandbox `env` for one run: one loopback stub per binding. */
	env(runId: string, operationId: string): Record<string, unknown>;
	start(runId: string, supportsImages: boolean): void | Promise<void>;
	end(
		runId: string,
		operationId: string,
		paused: boolean,
	): Promise<CodeRunEffects | undefined>;
	timeoutMs: number;
}

export interface CodeRunEffects {
	unknownCalls?: SandboxRunResult["unknownCalls"];
	/** Approvals a paused script waits for. */
	waitsFor?: string[];
	/** Changes on the review card, spelled out for a small model only. */
	waitsOnCard?: string[];
	/** Decisions that its result may not show. */
	unread?: string[];
	/** Calls whose approval card is done, which their results do not show. */
	applied?: string[];
	files: string[];
	imageAttachments: WorkspaceImageAttachment[];
}

export async function runTurnCode(
	sandbox: WorkspaceSandbox,
	codeRuns: CodeRuns,
	{
		supportsImages,
		smallModel,
	}: { supportsImages: boolean; smallModel: boolean },
	code: string,
	operationId: string,
	replay: ScriptReplay,
) {
	const runId = crypto.randomUUID();
	await codeRuns.start(runId, supportsImages);
	// However the run ends, its id stops being accepted before the
	// model reads the result: code still executing after a timeout
	// cannot change anything behind the model's back.
	const started = Date.now();
	let result: SandboxRunResult = await sandbox
		.run({
			code,
			env: codeRuns.env(runId, operationId),
			timeoutMs: codeRuns.timeoutMs,
			replay,
		})
		.catch((error: unknown) => ({
			ok: false,
			logs: [],
			error: callFailureText(error),
			durationMs: Date.now() - started,
		}));
	let effects: CodeRunEffects | undefined;
	try {
		effects = await codeRuns.end(runId, operationId, result.paused === true);
	} catch (error) {
		// The script ran: its calls may have changed something.
		const reason = callFailureText(error);
		console.error("workspace_code_run_not_recorded", { error: reason });
		result = {
			...result,
			ok: false,
			paused: undefined,
			error: `The script ran, but the record of its calls could not be read. ${unknownActionResult} Reported error: ${reason}`,
		};
	}
	return {
		...result,
		unknownCalls: effects?.unknownCalls,
		waitsFor: effects?.waitsFor,
		files: [
			...((smallModel && effects?.waitsOnCard) || []),
			...(effects?.unread ?? []),
			...(effects?.applied ?? []),
			...(effects?.files ?? []),
		],
		imageAttachments: effects?.imageAttachments ?? [],
	};
}
