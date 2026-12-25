import { PersonalAgentContributionSchema } from "@tedix/api-contract/schemas/personal-agent-inbound";
import { ListWorkInteractionCliInboxResultSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { WORK_PROPOSAL_SCHEMA } from "@tedix/api-contract/schemas/work-proposals";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { laneRunnerAsker } from "@tedix/api-contract/utils/lane-runner-asker";
import { CAPTURE_HEALTH_SCHEMA } from "@tedix/db/queries/work-items/capture-health";
import type { listWorkInteractionInbox } from "@tedix/db/queries/work-items/interaction-inbox";
import { requestOutput, validInboxRow } from "./work-interactions-shared";

type RequestOutput = ReturnType<typeof requestOutput>;

/** 8-character Work Item short ids quoted in the lines a person reads. */
export function quotedShortIds(
	request: Pick<RequestOutput, "subject" | "metadata">,
): string[] {
	const metadata = request.metadata as Record<string, unknown>;
	const text = [request.subject, metadata.neededFromYou, metadata.reason]
		.filter((value): value is string => typeof value === "string")
		.join(" ");
	return [...text.matchAll(/\b[0-9a-f]{8}\b/gi)].map((match) =>
		match[0].toLowerCase(),
	);
}

const AGENT_HOSTS: Record<string, string> = {
	"claude-code": "Claude Code session",
	codex: "Codex session",
	cursor: "Cursor session",
	antigravity: "Antigravity session",
	opencode: "OpenCode session",
	devin: "Devin session",
	t3: "T3 session",
	cli: "Tedix CLI",
};

export function creatorHarness(
	request: RequestOutput,
	sessionHarnesses: ReadonlyMap<
		string,
		{ principalId: string; harness: string }
	>,
): string | null {
	if (request.creatorType === "tedi") return null;
	const metadata = request.metadata as Record<string, unknown>;
	const session =
		typeof metadata.agentSession === "string"
			? metadata.agentSession
			: request.creatorSessionId;
	const storedSession = sessionHarnesses.get(request.creatorSessionId ?? "");
	const verifiedHost =
		request.creatorType === "external_agent" &&
		storedSession?.principalId === request.creatorId
			? storedSession.harness
			: undefined;
	const host =
		verifiedHost ??
		(typeof metadata.host === "string"
			? metadata.host
			: session
				? typeof metadata.agentHarness === "string"
					? metadata.agentHarness
					: session.split(":")[0]
				: null);
	return host && !/^[0-9a-f-]{36}$/i.test(host) ? host : null;
}

/** Who asked, in plain words, for the person deciding what to do with it. */
export function askedBy(
	request: RequestOutput,
	callerId: string,
	tediNames: ReadonlyMap<string, string>,
	sessionHarnesses: ReadonlyMap<
		string,
		{ principalId: string; harness: string }
	>,
): string {
	const metadata = request.metadata as Record<string, unknown>;
	if (metadata.schema === WORK_PROPOSAL_SCHEMA)
		return metadata.source === "tedix learn" ? "Onboarding" : "Tedix";
	if (metadata.schema === CAPTURE_HEALTH_SCHEMA) return "Tedix";
	if (request.creatorType === "system") {
		const personal = PersonalAgentContributionSchema.safeParse(
			metadata.personalAgentContribution,
		);
		return personal.success
			? `${personal.data.sourceAgentName} · your personal agent`
			: "Tedix";
	}
	if (request.creatorType === "tedi")
		return tediNames.get(request.creatorId) ?? "A tedi";
	const runner = laneRunnerAsker(metadata);
	if (runner) return runner;
	const host = creatorHarness(request, sessionHarnesses);
	if (host && Object.hasOwn(AGENT_HOSTS, host)) return AGENT_HOSTS[host]!;
	if (host || request.creatorType === "external_agent")
		return "Your coding assistant";
	return request.creatorId === callerId ? "You" : "A teammate";
}

export function projectCliInboxRow(
	row: Awaited<ReturnType<typeof listWorkInteractionInbox>>["data"][number],
	lead: string | null,
) {
	const { metadata: _metadata, ...request } = requestOutput({
		...row.request,
		metadata: isRecord(row.request.metadata) ? row.request.metadata : {},
	});
	const projected = {
		request: {
			...request,
			prompt: request.prompt.slice(0, 800),
			promptComplete: request.prompt.length <= 800,
		},
		effectiveState: row.effectiveState,
		canRespond: row.effectiveState === "open",
		canCancel: false,
		...(lead &&
		row.request.targetType === "external_agent" &&
		row.request.targetId === lead
			? { routedToLead: true }
			: {}),
		workItem: row.workItem?.id ? row.workItem : null,
		responseCount: row.responseCount,
	};
	return validInboxRow(
		ListWorkInteractionCliInboxResultSchema.shape.data.element,
		projected,
		request.id,
	);
}
