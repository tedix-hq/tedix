import {
	discoverLocalChats,
	readPendingEvents,
	reconcileCapture,
	renderCaptureCheck,
} from "./capture-check";
import { ListAgentSessionEventsResultSchema } from "@tedix/api-contract/schemas/agent-session-requests";
import {
	codeOutputValue,
	innerFailureMessage,
	resolveCodeResult,
} from "./code-result";
import { topLevelHelp } from "./command-registry";
import type { TedixHomeClient } from "./home-client";
import { type CliOptions } from "./shared";

export async function runCaptureCommand(
	client: TedixHomeClient,
	options: CliOptions,
	workspaceName: string,
) {
	const [verb, rawDays, ...extra] = options.positionals ?? [];
	if (verb !== "check" || extra.length)
		throw new Error(topLevelHelp("capture"));
	const days = rawDays === undefined ? 7 : Number(rawDays);
	if (!Number.isInteger(days) || days < 1 || days > 31)
		throw new Error("Capture check days must be an integer from 1 to 31.");
	const limit = options.limit ?? 10;
	if (!Number.isInteger(limit) || limit < 1 || limit > 100)
		throw new Error("Capture check --limit must be an integer from 1 to 100.");
	const through = new Date();
	const since = new Date(through.getTime() - days * 86_400_000);
	const local = discoverLocalChats(process.env, since, limit);
	const stored = [];
	let cursor: unknown;
	do {
		const input = {
			since: since.toISOString(),
			until: through.toISOString(),
			limit: 100,
			...(cursor ? { cursor } : {}),
		};
		const normalized = await resolveCodeResult(
			(pageSource) => client.runCode(pageSource),
			await client.runCode(
				`async () => await work.list_agent_session_events(${JSON.stringify(input)})`,
			),
		);
		if (normalized.failures)
			throw new Error(innerFailureMessage(normalized.failures));
		const page = ListAgentSessionEventsResultSchema.parse(
			codeOutputValue(normalized, false),
		);
		stored.push(...page.data);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	const pending = readPendingEvents(process.env, {
		workspace: workspaceName,
		...(options.organization ? { organization: options.organization } : {}),
	});
	console.log(
		renderCaptureCheck(
			{
				since: since.toISOString(),
				through: through.toISOString(),
				chats: reconcileCapture(local, stored, pending),
			},
			options.json,
		),
	);
}
