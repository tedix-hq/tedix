import { withCompletionEvidence } from "@tedix/api-contract/utils/completion-evidence";
import { unknownRecord } from "./facet-turn-context";
import type { RuntimeWorkstationHost } from "./runtime-workstation-host";
import {
	cancelWorkstationProcess,
	readWorkstationProcess,
	startWorkstationProcess,
	waitWorkstationProcess,
} from "./workstation-execution-tools";
import type {
	WorkstationProcessCancelInput,
	WorkstationProcessStartInput,
	WorkstationProcessStatusInput,
	WorkstationProcessWaitInput,
} from "./workstation-inputs";
import {
	compactPublicWorkstationJobReadReceipt,
	sanitizePublicWorkstationJobReceipt,
} from "./workstation-job-receipt";
import {
	resolveWorkstationTurnIdentity,
	withWorkstationTurnContext,
	workstationProcessConversationProvenance,
	type WorkstationTurnContext,
} from "./workstation-turn-context";

export const runtimeWorkstation = {
	async startWorkstationProcessTool(
		this: RuntimeWorkstationHost,
		input: WorkstationProcessStartInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) {
			return {
				ok: false,
				error: "Tedi identity is not resolved",
			};
		}
		const identity = resolveWorkstationTurnIdentity(
			await this.resolveWorkstationTurnBinding(turnContext),
			turnContext ?? undefined,
		);
		const request = withWorkstationTurnContext(input, identity);
		return startWorkstationProcess(
			this.env as unknown as {
				ENVIRONMENT?: string;
				TEDI_SERVICE?: Fetcher;
			},
			{ orgId, slug, tediId },
			request,
			{
				conversationProvenance: workstationProcessConversationProvenance(
					request,
					identity,
				),
			},
		);
	},
	async readWorkstationProcessTool(
		this: RuntimeWorkstationHost,
		input: WorkstationProcessStatusInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) {
			return {
				ok: false,
				error: "Tedi identity is not resolved",
			};
		}
		const binding = await this.resolveWorkstationTurnBinding(turnContext);
		const result = await readWorkstationProcess(
			this.env as unknown as {
				ENVIRONMENT?: string;
				TEDI_SERVICE?: Fetcher;
			},
			{ orgId, slug, tediId },
			withWorkstationTurnContext(input, binding),
		);
		return this.recordWorkstationProcessArtifactRows(
			input,
			result,
			binding,
			turnContext,
		);
	},
	async waitWorkstationJobTool(
		this: RuntimeWorkstationHost,
		input: Omit<WorkstationProcessWaitInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug)
			return { ok: false, error: "Tedi identity is not resolved" };
		return waitWorkstationProcess(
			this.env as unknown as { ENVIRONMENT?: string; TEDI_SERVICE?: Fetcher },
			{ orgId, slug, tediId },
			withWorkstationTurnContext(
				{ ...input, processId: input.jobId },
				await this.resolveWorkstationTurnBinding(turnContext),
			),
		);
	},
	async readWorkstationJobTool(
		this: RuntimeWorkstationHost,
		input: Omit<WorkstationProcessStatusInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		const result = await this.readWorkstationProcessTool(
			{ ...input, processId: input.jobId },
			turnContext,
		);
		const record = unknownRecord(result);
		const jobResult = compactPublicWorkstationJobReadReceipt(
			record ?? { result },
		);
		return withCompletionEvidence(
			"read_execution",
			{ ...jobResult, jobId: input.jobId },
			{ key: `read_execution:${input.jobId}` },
		);
	},
	async cancelWorkstationProcessTool(
		this: RuntimeWorkstationHost,
		input: WorkstationProcessCancelInput,
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		await this.ensureIdentity();
		const { tediId, orgId, slug } = this.state;
		if (!tediId || !slug) {
			return {
				ok: false,
				error: "Tedi identity is not resolved",
			};
		}
		const binding = await this.resolveWorkstationTurnBinding(turnContext);
		const result = await cancelWorkstationProcess(
			this.env as unknown as {
				ENVIRONMENT?: string;
				TEDI_SERVICE?: Fetcher;
			},
			{ orgId, slug, tediId },
			withWorkstationTurnContext(input, binding),
		);
		return this.recordWorkstationProcessArtifactRows(
			input,
			result,
			binding,
			turnContext,
		);
	},
	async cancelWorkstationJobTool(
		this: RuntimeWorkstationHost,
		input: Omit<WorkstationProcessCancelInput, "processId"> & { jobId: string },
		turnContext?: WorkstationTurnContext | null,
	): Promise<unknown> {
		const result = await this.cancelWorkstationProcessTool(
			{ ...input, processId: input.jobId },
			turnContext,
		);
		const record = unknownRecord(result);
		const jobResult =
			unknownRecord(
				sanitizePublicWorkstationJobReceipt(record ?? { result }),
			) ?? {};
		return withCompletionEvidence(
			"cancel_execution",
			{ ...jobResult, jobId: input.jobId },
			{ key: `cancel_execution:${input.jobId}` },
		);
	},
};
