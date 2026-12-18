import type { BaseContext } from "../../rpc/orpc";
import { googleCalendarAdapter } from "./google-calendar";
import { mcpEventsAdapter } from "./mcp-events-webhook";
import { microsoftCalendarAdapter } from "./microsoft-calendar";
import { githubWebhookAdapter } from "./signed-webhook";
import type { ProviderAdapter, Subscription } from "./types";

export function adapterFor(
	context: BaseContext,
	row: Subscription,
): ProviderAdapter {
	if (row.adapter === "mcp_events") return mcpEventsAdapter(context, row);
	if (row.adapter === "github_webhook") return githubWebhookAdapter();
	return row.adapter === "google_calendar"
		? googleCalendarAdapter()
		: microsoftCalendarAdapter();
}
