import type { WorkflowStep } from "cloudflare:workers";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

export async function lessonDistillationInstanceId(
	parentInstanceId: string,
): Promise<string> {
	const childId = `${parentInstanceId}-lessons`;
	if (childId.length <= 100) return childId;

	// Compaction reflections can use all 100 characters. Hash the whole
	// parent ID so the child stays distinct from the parent and sibling runs.
	return `lessons-from-reflection-${await sha256Hex(parentInstanceId)}`;
}

/** Give the distillation model calls a fresh invocation budget. */
export function dispatchLessonDistillation(
	step: WorkflowStep,
	workflow: CloudflareEnv["MEMORY_REFLECTION_WORKFLOW"],
	organizationId: string,
	parentInstanceId: string,
) {
	return step.do(
		"dispatch-lesson-distillation",
		{ retries: { limit: 1, delay: "5 seconds" }, timeout: "30 seconds" },
		async () => {
			try {
				await workflow.create({
					id: await lessonDistillationInstanceId(parentInstanceId),
					params: { organizationId, scope: "lessons" as const },
				});
				return true;
			} catch (e) {
				console.error("[LearningFeed] lesson distillation dispatch failed", {
					exception: safeExceptionTopology(e),
				});
				return false;
			}
		},
	);
}
