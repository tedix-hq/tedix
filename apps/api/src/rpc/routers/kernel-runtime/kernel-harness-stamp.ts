import type { BaseContext } from "../../orpc";
import type { HarnessSubjectVersion } from "@tedix/api-contract/schemas/harness-version";
import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { updateKernelRuntimeEventMetadata } from "@tedix/db/queries/kernel-runtime-events/writes";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import type { KernelTurnWorkResult } from "../kernel/turn-work";
import { errorMessage } from "../kernel/runtime-shared";
import { ensureActiveKernelHarnessVersion } from "../../../services/harness-persistence";
import { toJsonRecord } from "@tedix/db/utils/json";

export function routerVersionFromKernelRunMetadata(
	metadata: Record<string, unknown> | null,
): string | null {
	const topLevel = metadata?.routerVersion;
	if (typeof topLevel === "string" && topLevel) return topLevel;
	const route = asRecord(metadata?.kernelRoute);
	const nested = route?.routerVersion;
	return typeof nested === "string" && nested ? nested : null;
}

export function stampKernelHarnessMetadata(
	metadata: Record<string, unknown> | null,
	version: HarnessSubjectVersion,
): Record<string, unknown> {
	const bodyExecutionResult = asRecord(metadata?.bodyExecutionResult);
	const structuredResult = asRecord(bodyExecutionResult?.structuredResult);
	const harnessStamp = {
		harnessVersionId: version.id,
		harnessSubjectKind: version.subjectKind,
		harnessSubjectId: version.subjectId,
	};
	return {
		...metadata,
		...harnessStamp,
		...(bodyExecutionResult
			? {
					bodyExecutionResult: {
						...bodyExecutionResult,
						harnessVersionId: version.id,
						...(structuredResult
							? {
									structuredResult: {
										...structuredResult,
										harnessSubjectKind: version.subjectKind,
										harnessSubjectId: version.subjectId,
									},
								}
							: {}),
					},
				}
			: {}),
	};
}

export async function ensureKernelHarnessStampOnResult(
	context: BaseContext,
	result: KernelTurnWorkResult,
): Promise<KernelTurnWorkResult> {
	const resultMetadata = asRecord(result.run.metadata);
	if (typeof resultMetadata?.harnessVersionId === "string") return result;
	const routerVersion = routerVersionFromKernelRunMetadata(resultMetadata);
	if (!routerVersion) return result;
	try {
		const { version } = await ensureActiveKernelHarnessVersion(context.db, {
			orgId: result.run.organizationId,
			components: {
				attention_router: routerVersion,
			},
			reason: "kernel router version observed",
			metadata: {
				routerVersion,
				surface: "home.kernel",
				stampedFrom: "kernelRuntime.enqueueMessage",
			},
			createdAt: result.run.createdAt,
		});
		const currentRun = await getKernelRuntimeRun(context.db, {
			id: result.run.id,
			organizationId: result.run.organizationId,
		});
		const currentRunMetadata = asRecord(currentRun?.metadata);
		const stampedRunMetadata = stampKernelHarnessMetadata(
			currentRunMetadata
				? {
						...currentRunMetadata,
						...resultMetadata,
					}
				: resultMetadata,
			version,
		);
		await updateKernelRuntimeRunForOrg(context.db, {
			id: result.run.id,
			organizationId: result.run.organizationId,
			patch: {
				metadata: toJsonRecord(stampedRunMetadata),
			},
		});
		const events = await listKernelRuntimeEvents(context.db, {
			organizationId: result.run.organizationId,
			runId: result.run.id,
			kinds: ["message.completed", "run.completed", "approval.requested"],
		});
		for (const event of events) {
			await updateKernelRuntimeEventMetadata(
				context.db,
				{ organizationId: result.run.organizationId },
				event.id,
				{
					...asRecord(event.runtimeMetadata),
					harnessVersionId: version.id,
					harnessSubjectKind: version.subjectKind,
					harnessSubjectId: version.subjectId,
				},
			);
		}
		const runRuntime = result.run.runtime ?? {
			backend: KERNEL_RUNTIME_BACKEND,
			externalId: result.run.id,
		};
		const assistantRuntime = result.assistantMessage?.runtime ?? {
			backend: KERNEL_RUNTIME_BACKEND,
			externalId: result.run.id,
		};
		const stampedRuntimeMetadata = {
			...asRecord(runRuntime.metadata),
			harnessVersionId: version.id,
			harnessSubjectKind: version.subjectKind,
			harnessSubjectId: version.subjectId,
		};
		const assistantRuntimeMetadata = {
			...asRecord(assistantRuntime.metadata),
			harnessVersionId: version.id,
			harnessSubjectKind: version.subjectKind,
			harnessSubjectId: version.subjectId,
		};
		return {
			...result,
			run: {
				...result.run,
				metadata: stampedRunMetadata,
				runtime: {
					...runRuntime,
					metadata: stampedRuntimeMetadata,
				},
			},
			assistantMessage: result.assistantMessage
				? {
						...result.assistantMessage,
						runtime: {
							...assistantRuntime,
							metadata: assistantRuntimeMetadata,
						},
					}
				: result.assistantMessage,
		};
	} catch (error) {
		console.warn(
			"[kernelRuntime] kernel harness version reconciliation failed",
			errorMessage(error),
		);
		return result;
	}
}
