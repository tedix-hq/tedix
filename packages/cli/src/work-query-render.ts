import type { WorkItemVerificationResultSchema } from "@tedix/api-contract/schemas/work-item-verification";
import {
	WorkItemReadinessSchema,
	type WorkListReadinessCountsSchema,
} from "@tedix/api-contract/schemas/work-readiness";
import { WorkWaitResultSchema } from "@tedix/api-contract/schemas/work-wait";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { z } from "zod";
import { stripControlChars } from "./terminal";
import type { WorkContext } from "./work";
import { truncate } from "./work-format";
import { quoteArgument } from "./work-ledger-queries";

function workCommand(ctx: WorkContext, command: string): string {
	const profile = ctx.workspace
		? ` --workspace ${quoteArgument(ctx.workspace)}`
		: "";
	const organization = ctx.organizationSelector
		? ` --organization ${quoteArgument(ctx.organizationSelector)}`
		: "";
	return `tedix${profile}${organization} work ${command}`;
}

function singleLine(text: string): string {
	return stripControlChars(text).replace(/\s+/g, " ").trim();
}

const readinessNextStep = {
	landed_verifying:
		"Open the verification Check and have its assigned reviewer finish it.",
	not_accepted: "Ask the Work owner to accept the item.",
	purpose_blocked:
		"Ask the Work owner to confirm the purpose and authorize the task.",
	dependencies_blocked: "Resolve the blocking Work before starting this item.",
	capability_blocked:
		"Ask the owner to make the required capability available.",
	approval_blocked: "Ask the designated approver to review the request.",
	budget_blocked:
		"Ask the budget owner to review the limit or available credits.",
	resource_blocked: "Wait for the required resources to become available.",
	task_contract_blocked: "Ask the Work owner to update the task requirements.",
	evaluation_required:
		"Resolve the wait or check named above, then check readiness again.",
	already_running: "Wait for the active run to finish.",
	not_before: "Check readiness again once the wait shown above clears.",
	terminal: "Read the Work item for its final status.",
} satisfies Record<
	z.infer<typeof WorkItemReadinessSchema>["reasons"][number]["code"],
	string
>;

export function renderWorkReadiness(
	ctx: WorkContext,
	id: string,
	value: unknown,
): void {
	const readiness = WorkItemReadinessSchema.parse(value);
	if (readiness.ready) {
		console.log(`Ready. Next: ${workCommand(ctx, `start ${id}`)}`);
		return;
	}
	console.log("Not ready to start.");
	for (const { code, detail } of readiness.reasons) {
		console.log(`- ${singleLine(detail)}`);
		let step = readinessNextStep[code];
		if (code === "budget_blocked" && readiness.runLimit)
			step = "Ask the Work owner to grant another run.";
		if (code === "evaluation_required" && readiness.attemptLimitReached)
			step = "Review the failed runs with the Work owner.";
		console.log(`  Next: ${step}`);
	}
	const verb = readiness.state === "already_running" ? "attempts" : "show";
	console.log(`Details: ${workCommand(ctx, `${verb} ${id}`)}`);
}

export function renderWorkGet(ctx: WorkContext, value: unknown): void {
	const item = isRecord(value) && (value.workItem ?? value.workCase);
	if (
		!isRecord(item) ||
		typeof item.id !== "string" ||
		typeof item.title !== "string" ||
		typeof item.version !== "number"
	)
		throw new Error("The server did not return a readable Work record.");
	const state = item.disposition ?? item.stage;
	const status = typeof state === "string" ? ` (${singleLine(state)})` : "";
	console.log(
		`${truncate(singleLine(item.title), 120)}${status}, version ${item.version}.`,
	);
	const verb = isRecord(value) && value.workCase ? "epic-get" : "show";
	console.log(`Next: ${workCommand(ctx, `${verb} ${quoteArgument(item.id)}`)}`);
}

export function renderWorkWait(
	ctx: WorkContext,
	input: Record<string, unknown>,
	value: unknown,
): void {
	const { reason, cursor, changes } = WorkWaitResultSchema.parse(value);
	if (reason === "timeout") console.log("No changes yet.");
	else {
		const labels = changes.map(({ kind, type }) => {
			const label = singleLine(
				type.replace(/^work\./, "").replace(/[._]/g, " "),
			);
			if (kind === "response") return `Response received (${label})`;
			if (kind === "message") return `New run message (${label})`;
			return label.charAt(0).toUpperCase() + label.slice(1);
		});
		console.log(`Work changed: ${[...new Set(labels)].join(", ")}.`);
	}
	const id = "workItemId" in cursor ? ` ${cursor.workItemId}` : "";
	const nextInput = {
		interactionId: input.interactionId,
		timeoutMs: input.timeoutMs === 0 ? undefined : input.timeoutMs,
		cursor,
	};
	console.log(
		`Next: ${workCommand(ctx, `wait${id} --input ${quoteArgument(JSON.stringify(nextInput))}`)}`,
	);
}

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
