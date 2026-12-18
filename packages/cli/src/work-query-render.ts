import type { WorkItemVerificationResultSchema } from "@tedix/api-contract/schemas/work-item-verification";
import type { WorkListReadinessCountsSchema } from "@tedix/api-contract/schemas/work-readiness";
import type { z } from "zod";
import { stripControlChars } from "./terminal";

type CapabilityBlockers = NonNullable<
	z.infer<typeof WorkListReadinessCountsSchema>["capabilityBlockers"]
>;

export function renderCapabilityBlockers(
	capabilityBlockers: CapabilityBlockers,
	truncated: boolean,
): void {
	console.log("Capabilities blocking coding Work");
	if (truncated)
		console.log("Partial results: first 500 accepted coding items.");
	if (!capabilityBlockers.length)
		console.log("No recorded capability blockers.");
	for (const group of capabilityBlockers) {
		console.log(
			`  ${stripControlChars(group.capability)} · ${group.count} ${group.count === 1 ? "item" : "items"} · oldest recorded wait since ${group.oldestWaitSince ?? "unknown"}`,
		);
		console.log(
			`    ${stripControlChars(group.grantPath)} Work: ${group.workItemId}`,
		);
	}
}

export function renderWorkVerification(
	report: z.infer<typeof WorkItemVerificationResultSchema>,
): void {
	const { delivery } = report;
	if (!delivery) {
		console.log(`No completed delivery found for ${report.workItemId}.`);
		return;
	}
	const verdict =
		delivery.checkVerdict === "cannot_judge"
			? "cannot judge"
			: (delivery.checkVerdict ?? "none recorded");
	console.log(
		`Work ${report.workItemId} completed ${stripControlChars(delivery.completedAt)}`,
	);
	console.log(
		`Verification: ${delivery.verificationMethod} · Check verdict: ${verdict}`,
	);
	console.log(
		`Later outcomes: reopened ${delivery.reopened ? "yes" : "no"} · fixes ${delivery.fixes} · incidents ${delivery.incidents} · Check observations ${delivery.observedChecks}`,
	);
	console.log(`Time waiting on people: ${delivery.personWaitSeconds}s`);
}
