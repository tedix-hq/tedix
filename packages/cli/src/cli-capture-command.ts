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
import { topLevelHelp } from "./command-help";
import type { TedixHomeClient } from "./home-client";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import { type CliOptions } from "./shared";

const MAX_CAPTURE_EVENT_PAGES = 50;

export async function runCaptureCommand(
	client: Pick<TedixHomeClient, "runCode">,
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
	const seenCursors = new Set<string>();
	let cursor: ReturnType<
		typeof ListAgentSessionEventsResultSchema.parse
	>["nextCursor"] = null;
	for (let pageIndex = 0; pageIndex < MAX_CAPTURE_EVENT_PAGES; pageIndex++) {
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
		cursor = page.nextCursor;
		if (!cursor) break;
		const key = JSON.stringify([cursor.sourceAt, cursor.id, cursor.snapshotId]);
		if (seenCursors.has(key))
			throw new Error(
				"Capture check stopped: the server returned a repeated cursor for stored events.",
			);
		seenCursors.add(key);
	}
	const pending = readPendingEvents(process.env, {
		workspace: workspaceName,
		// Direct profiles keep their queue under the profile name alone.
		...(options.organization && isMultiOrganizationMcpUrl(options.url)
			? { organization: options.organization }
			: {}),
	});
	console.log(
		renderCaptureCheck(
			{
				since: since.toISOString(),
				through: through.toISOString(),
				chats: reconcileCapture(local, stored, pending),
				...(cursor
					? {
							note: `Stored event results truncated after ${MAX_CAPTURE_EVENT_PAGES} pages; chat statuses may be incomplete.`,
						}
					: {}),
			},
			options.json,
		),
	);
}
