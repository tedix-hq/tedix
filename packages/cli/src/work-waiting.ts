import { isRecord } from "@tedix/api-contract/utils/is-record";

const STATE_LABELS: Record<string, string> = {
	not_accepted: "acceptance",
	purpose_blocked: "purpose",
	approval_blocked: "approval",
	resource_blocked: "resource",
	task_contract_blocked: "task contract",
	evaluation_required: "decision",
	already_running: "running Attempt",
	terminal: "finished",
};

/**
 * What a not-ready Work Item waits for, in a few words taken from its list
 * readiness: a capability, a person's answer, a start date, a Check, a
 * failure limit, a run limit or a dependency id. Null when it is ready or has no readiness.
 */
export function waitingFor(readiness: unknown): string | null {
	if (!isRecord(readiness) || readiness.ready !== false) return null;
	if (readiness.waitingFor === "person") return "person's answer";
	if (readiness.waitingFor === "agent") return "agent's answer";
	const state = typeof readiness.state === "string" ? readiness.state : "";
	const reason = typeof readiness.reason === "string" ? readiness.reason : "";
	const match = (pattern: RegExp) => pattern.exec(reason)?.[1];
	switch (state) {
		case "dependencies_blocked": {
			const id = match(/Blocked by (\S+)/);
			return id ? `dependency ${id}` : "dependency";
		}
		case "capability_blocked": {
			const capability = match(/Missing capability (.+)$/);
			return capability ? `capability ${capability}` : "capability";
		}
		case "approval_blocked": {
			const authority = match(/Missing approval (.+)$/);
			return authority ? `approval ${authority}` : "approval";
		}
		case "landed_verifying":
			return checkLabel(reason);
		case "not_before": {
			const date =
				match(/start date, (\S+?)\.(?:\s|$)/) ??
				match(/^Waiting until (\S+?)\.(?:\s|$)/);
			if (date) return `start date ${date}`;
			const capability = match(/Waiting for an executor with (\S+)/);
			return capability ? `capability ${capability}` : "deferred";
		}
		case "budget_blocked":
			return /^Shared run limit/.test(reason) ? "run limit" : "budget";
		case "evaluation_required":
			if (
				readiness.waitingFor === undefined &&
				/Waiting on a person's answer/.test(reason)
			)
				return "person's answer";
			if (/failure limit|retry limit/.test(reason)) return "failure limit";
			if (/^Handed in\./.test(reason))
				return / for approval by /.test(reason)
					? "approval"
					: checkLabel(reason);
			return STATE_LABELS[state] ?? "decision";
		default:
			return STATE_LABELS[state] ?? (state || "other").replaceAll("_", " ");
	}
}

function checkLabel(reason: string): string {
	const id = /Check ([0-9a-f-]{36})/.exec(reason)?.[1];
	return id ? `check ${id}` : "check";
}
