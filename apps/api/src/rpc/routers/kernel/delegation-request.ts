import { verificationRequirementLines } from "./delegation-verification";

function stringField(
	record: Record<string, unknown> | null | undefined,
	key: string,
): string | null {
	const value = record?.[key];
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

// Keep approved execution guidance, but never let an old summary replace the
// original request. The caller must obtain that request from the Home event.
export function withOriginalDelegationRequest(
	workOrder: Record<string, unknown> | null,
	originalRequest: string,
): Record<string, unknown> {
	const stored = stringField(workOrder, "sourceContent");
	return {
		...workOrder,
		sourceContent: stored?.includes(originalRequest)
			? stored
			: stored
				? `${stored}\n\nOriginal request:\n${originalRequest}`
				: originalRequest,
	};
}

function stringListField(
	record: Record<string, unknown> | null | undefined,
	key: string,
): string[] {
	const value = record?.[key];
	if (!Array.isArray(value)) return [];
	return value.filter(
		(item): item is string =>
			typeof item === "string" && item.trim().length > 0,
	);
}

function recordField(
	record: Record<string, unknown> | null | undefined,
	key: string,
): Record<string, unknown> | null {
	const value = record?.[key];
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function renderDelegationWorkOrderMessage(input: {
	fallbackContent: string;
	fallbackWorkOrderId: string;
	label?: string;
	workOrder: Record<string, unknown> | null;
}): string {
	const workOrder = input.workOrder;
	const sourceContent =
		stringField(workOrder, "sourceContent") ?? input.fallbackContent.trim();
	const workOrderId = stringField(workOrder, "id") ?? input.fallbackWorkOrderId;
	const objective =
		stringField(workOrder, "objective") ??
		`Deliver on this request from the Home operator: "${sourceContent}"`;
	const outputContract =
		stringField(workOrder, "outputContract") ??
		"Return a concise result with the evidence (sources/tool outputs) that supports it.";
	const workItemId = stringField(workOrder, "workItemId");
	const targetTediId = stringField(workOrder, "targetTediId");
	const targetTediLabel = stringField(workOrder, "targetTediLabel");
	const toolGuidance = stringListField(workOrder, "toolGuidance");
	const boundaries = stringListField(workOrder, "boundaries");
	// Stored work orders may predate these optional fields.
	const traceExcerpts = stringListField(workOrder, "traceExcerpts");
	const projectValidation = workOrder?.projectValidation === true;
	const contract = recordField(workOrder, "contract");
	const successCriteria = stringListField(contract, "successCriteria");
	const budgetHint = stringField(contract, "budgetHint");
	const deadlineHint = stringField(contract, "deadlineHint");
	const failurePolicy = stringField(contract, "failurePolicy");
	const verifyCommand = stringField(workOrder, "verifyCommand");
	const outputSchema = recordField(workOrder, "outputSchema");
	const label = input.label ?? "DELEGATION";

	const lines: string[] = [
		`[HOME ${label} WORK ORDER ${workOrderId}]`,
		...(targetTediId
			? [
					`Assigned tedi: ${targetTediLabel ? `${targetTediLabel} (` : ""}${targetTediId}${targetTediLabel ? ")" : ""}. Use this exact tedi id for tedi-scoped reads; do not rediscover your own identity.`,
				]
			: []),
		`Objective: ${objective}`,
		`Output contract: ${outputContract}`,
		// Honesty clause: a delegated tedi must not claim a side effect that only
		// a discovery call preceded, or the kernel repeats the claim as fact.
		"Honesty contract: only claim an action was performed, created, or scheduled if a tool call in THIS turn actually did it — cite that call's result. Discovery/search does not count as doing. If something remains undone, say exactly what and why.",
		// Blocked contract: a structured first line lets Home re-route, retry or
		// ask the person for the missing piece instead of relaying a diagnostic.
		"Blocked contract: if you cannot proceed because something is not connected, not configured or not allowed, do not improvise around it. Reply with a first line `Blocked (<kind>): <what is missing, in plain words>` where <kind> is missing_repository, missing_access, missing_capability or transient, then one plain sentence on what you tried. Keep tool names, ids and paths out of that first line.",
	];
	// A partially-shaped contract still renders the fields it has.
	if (successCriteria.length > 0) {
		lines.push("Success criteria:");
		for (const item of successCriteria) lines.push(`- ${item}`);
	}
	if (budgetHint) lines.push(`Budget: ${budgetHint}`);
	if (deadlineHint) lines.push(`Deadline: ${deadlineHint}`);
	if (failurePolicy) lines.push(`Failure policy: ${failurePolicy}`);
	if (verifyCommand) lines.push(...verificationRequirementLines(verifyCommand));
	if (workItemId)
		lines.push(
			`Work Item: ${workItemId}`,
			"Home and the native runtime manage admission, heartbeat, settlement and completion of this linked Work Item. Execute under that admission; do not create, start or settle another Attempt for it.",
		);
	const capabilityPlan = recordField(workOrder, "capabilityPlan");
	if (capabilityPlan) {
		lines.push(
			`Required capabilities: ${stringListField(capabilityPlan, "requiredCapabilities").join(", ")}.`,
		);
		lines.push(
			`Granted tools (subject to executor policy): ${stringListField(capabilityPlan, "allowedToolIds").join(", ") || "none"}.`,
		);
		const missing = stringListField(capabilityPlan, "missingCapabilities");
		if (
			stringListField(capabilityPlan, "allowedToolIds").includes(
				"work.list_attempt_projection",
			)
		)
			lines.push(
				"Work history: start with list_attempt_projection filtered to the requested project and settled outcomes, using limit 5 and its cursor. Read individual Work items or evidence only for details. A clipped page is incomplete evidence; narrow or paginate it before drawing conclusions.",
			);
		if (missing.length)
			lines.push(
				`Capability gap: ${missing.join(", ")}; stop and return to Home for rerouting.`,
			);
	}
	if (toolGuidance.length > 0) {
		lines.push("Tool guidance:");
		for (const item of toolGuidance) lines.push(`- ${item}`);
	}
	if (boundaries.length > 0) {
		lines.push("Boundaries:");
		for (const item of boundaries) lines.push(`- ${item}`);
	}
	if (traceExcerpts.length > 0) {
		lines.push("Recent context:");
		for (const item of traceExcerpts) lines.push(`- ${item}`);
	}
	if (projectValidation) {
		lines.push(
			"Project validation contract:",
			"- Before changing code, confirm the workstation deps are ready: require bootstrap.depsReady:true. If false, follow bootstrap.nextAction using bootstrap.installProcessId, then poll readiness until depsReady:true before running tests.",
			"- Run focused validation from the repo root with the workspace-filter form: bun run --filter @tedix/<pkg> test:run -- <path> (vitest packages accept the `-- <path>` filter; a few packages run a fixed test list, so run that package's tests directly there). There is NO root test:run script; bare `bun run test:run` from the repo root will fail.",
			"- Only commit/push after that validation is green.",
		);
	}
	if (outputSchema) {
		lines.push(
			"Output contract (structured):",
			"In addition to your prose answer (not instead of it), include a fenced json code block in your final reply whose contents satisfy this exact JSON Schema:",
			"```json",
			JSON.stringify(outputSchema, null, 2),
			"```",
		);
	}
	lines.push(
		"Source request:",
		sourceContent,
		`[END HOME ${label} WORK ORDER]`,
		"",
		"Complete the task described in this work order now, then reply with the result that satisfies the output contract.",
	);
	return lines.join("\n");
}
