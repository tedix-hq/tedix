/**
 * Local fixture run logs and the external agent principal shared by the Work handlers.
 */

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { fid, ORG_ID, RpcError, T1, T5 } from "./core";
import { WORK_ATTEMPTS, workItemId } from "./work";

/**
 * Run logs for the task page: Work Item 1 has a run in progress with one
 * follow-up still waiting, Work Item 4 has a finished run. Times ride on the
 * dev server's clock so "started 4m ago" stays true however long it runs.
 */
export const LOCAL_RUN_USER = "local-user";
export const FINISHED_RUN_ATTEMPT_ID = fid("47", 9);
type LocalRunMessage = {
	id: string;
	attemptId: string;
	kind: "follow_up" | "stop";
	body: string;
	senderType: "user";
	senderId: string;
	interrupt: boolean;
	createdAt: string;
	deliveredAt: string | null;
	appliedAt: string | null;
};
export const localRunMessages: LocalRunMessage[] = [];
export const minutesAgo = (minutes: number) => Date.now() - minutes * 60_000;
export const localRunSteps = (workItem: string) => {
	const step = (
		seq: number,
		minutes: number,
		kind:
			| "started"
			| "message"
			| "command"
			| "tool"
			| "file_change"
			| "error"
			| "finished",
		text: string,
	) => ({ seq, at: Math.trunc(minutesAgo(minutes)), kind, text });
	// The sample agent asks back when the newest follow-up mentions a
	// question, so the answer controls can be tried: send "Ask me a question".
	// The answer is the next follow-up, and the question leaves the log.
	const newest = localRunMessages
		.filter((message) => message.kind === "follow_up")
		.at(-1);
	const asked =
		newest && /\bquestion\b/i.test(newest.body)
			? [
					{
						seq: 8,
						at: Date.parse(newest.createdAt) + 1,
						kind: "question" as const,
						text: "Should the last page be empty or left out when the rows divide evenly?",
						choices: ["Leave it out", "Keep it empty"],
					},
				]
			: [];
	if (workItem === workItemId(1))
		return [
			step(0, 4, "started", "The agent started working on this task."),
			step(
				1,
				3.8,
				"message",
				"I will read the cohort query first, then add paging and a test.",
			),
			step(2, 3.5, "command", 'rg -n "cohort" packages/reports/src (exit 0)'),
			step(3, 3, "tool", "reports.read_query"),
			step(4, 2.2, "file_change", "packages/reports/src/churn-cohort.ts"),
			step(5, 1.5, "command", "bun test churn-cohort (exit 1)"),
			step(6, 1.4, "error", "One test failed: the last page came back empty."),
			step(7, 0.5, "message", "The page size was off by one. Fixing it now."),
			...asked,
		];
	if (workItem === workItemId(4))
		return [
			step(0, 20, "started", "The agent started working on this task."),
			step(1, 19, "tool", "sheets.read_range"),
			step(2, 16, "message", "Week 32 revenue is in. Writing the summary."),
			step(3, 13, "file_change", "summaries/week-32.md"),
			step(4, 12, "finished", "Succeeded"),
		];
	return [];
};
export const localRunAttempts = (workItem: string) => [
	...WORK_ATTEMPTS.filter((attempt) => attempt.workItemId === workItem).map(
		(attempt) => ({
			...attempt,
			startedAt: new Date(minutesAgo(4)).toISOString(),
			heartbeatAt: new Date(minutesAgo(0.2)).toISOString(),
		}),
	),
	...(workItem === workItemId(4)
		? [
				{
					...WORK_ATTEMPTS[0]!,
					id: FINISHED_RUN_ATTEMPT_ID,
					workItemId: workItem,
					runtimeState: "finished" as const,
					outcome: "succeeded" as const,
					startedAt: new Date(minutesAgo(20)).toISOString(),
					heartbeatAt: new Date(minutesAgo(12)).toISOString(),
					finishedAt: new Date(minutesAgo(12)).toISOString(),
					summary: "Published the week-32 revenue summary.",
				},
			]
		: []),
];
export const localLiveRun = (workItem: string) => {
	const attempt = localRunAttempts(workItem)[0];
	const stopped = localRunMessages.some(
		(message) => message.attemptId === attempt?.id && message.kind === "stop",
	);
	return attempt && attempt.outcome === null && !stopped ? attempt : undefined;
};
/** `senderId` is the signed-in person of the sample data in use. */
export const sendLocalRunMessage = (
	workItem: string,
	kind: "follow_up" | "stop",
	body: string,
	senderId: string,
	interrupt = false,
) => {
	const attempt = localLiveRun(workItem);
	if (!attempt) throw new RpcError("CONFLICT", "No run is in progress");
	const message: LocalRunMessage = {
		id: crypto.randomUUID(),
		attemptId: attempt.id,
		kind,
		body,
		senderType: "user",
		senderId,
		interrupt,
		createdAt: new Date().toISOString(),
		deliveredAt: null,
		appliedAt: null,
	};
	localRunMessages.push(message);
	const { attemptId: _attemptId, ...stored } = message;
	return stored;
};

export const localExternalAgentPrincipal = {
	id: fid("ea", 1),
	organizationId: ORG_ID,
	key: "sample-fixture-agent",
	displayName: "Sample fixture agent",
	status: "active",
	credentialBindingType: "api_key",
	credentialBindingId: "sample-fixture-binding",
	createdByType: "user",
	createdById: "sample-operator",
	metadata: {} as Record<string, JsonValue>,
	createdAt: T1,
	updatedAt: T5,
	platform: null,
	representedUserId: null,
	allowedScopes: null,
	expiresAt: null,
	lastSeenAt: T5,
};
