import type { WorkspaceImageAttachment } from "./attachments";
import type { SandboxRunResult, WorkspaceSandbox } from "./runtime";

/** What a turn reports while it runs; the object turns it into wire events. */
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
