import { QueryClient } from "@tanstack/react-query";
import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import { describe, expect, it } from "vite-plus/test";
import { buildActivityFeedTools } from "./activity-feed-webmcp-tools";
import { buildApiKeysWebMcpTools } from "./api-keys-webmcp-tools";
import { buildAppEditTools } from "./app-edit-webmcp-tools";
import { buildAttentionWebMcpTools } from "./attention-webmcp-tools";
import { buildCardReviewWebMcpTools } from "./card-review-webmcp-tools";
import { buildChatWebMcpTools } from "./chat-webmcp-tools";
import { buildConnectionsWebMcpTools } from "./connections-webmcp-tools";
import { buildDecisionDeckWebMcpTools } from "./decision-deck-webmcp-tools";
import { buildOutputsWebMcpTools } from "./outputs-webmcp-tools";
import { buildRunWebMcpTools } from "./run-webmcp-tools";
import { buildSkillsWebMcpTools } from "./skills-webmcp-tools";
import { buildWorkItemWebMcpTools } from "./work-item-webmcp-tools";
import { buildWorkWebMcpTools } from "./work-webmcp-tools";
import { buildWorkspaceWebMcpTools } from "./workspace-webmcp-tool-builders";

const unexpectedExecution = (): never => {
	throw new Error("Convention checks must not execute tools");
};
const queryClient = new QueryClient();
const groups: Record<string, WebMcpToolDef[]> = {
	"activity-feed": buildActivityFeedTools(unexpectedExecution),
	"api-keys": buildApiKeysWebMcpTools({
		context: unexpectedExecution,
		prepareCreate: unexpectedExecution,
		prepareAction: unexpectedExecution,
	}),
	"app-edit": buildAppEditTools(
		"example-workspace",
		"example-conversation",
		unexpectedExecution,
	),
	attention: buildAttentionWebMcpTools(unexpectedExecution),
	"card-review": buildCardReviewWebMcpTools(unexpectedExecution, ["mail"]),
	chat: buildChatWebMcpTools(unexpectedExecution),
	connections: buildConnectionsWebMcpTools({ scope: "organization" }),
	"decision-deck": buildDecisionDeckWebMcpTools(unexpectedExecution),
	outputs: buildOutputsWebMcpTools(),
	run: buildRunWebMcpTools("example-run"),
	skills: buildSkillsWebMcpTools(),
	"work-item": buildWorkItemWebMcpTools("example-work", { queryClient }),
	work: buildWorkWebMcpTools({ queryClient }),
	workspace: buildWorkspaceWebMcpTools("example-workspace", () => null),
};

function conventionFailures(tool: WebMcpToolDef, appId?: string): string[] {
	const failures: string[] = [];
	const appScoped = Boolean(appId && tool.name.startsWith(`${appId}_`));
	const scopedName =
		appScoped && appId ? tool.name.slice(appId.length + 1) : tool.name;
	if (
		!/^(?:read|react|list|get|create|comment|send|delegate|respond|run|explain|preview|check|prepare|update|revise|patch|set|propose)_[a-z0-9]+(?:_[a-z0-9]+)*$/.test(
			scopedName,
		) &&
		!(
			appScoped &&
			/^(?:next|do|snooze|skip|undo|filter|pending|decide)(?:_[a-z0-9]+)*$/.test(
				scopedName,
			)
		)
	)
		failures.push("name: expected verb-first snake_case");
	if (typeof tool.annotations.readOnlyHint !== "boolean")
		failures.push("annotations: missing explicit readOnlyHint");
	if (
		tool.annotations.readOnlyHint === true &&
		tool.annotations.untrustedContentHint !== true
	)
		failures.push(
			"annotations: authored read content missing untrustedContentHint",
		);
	const writes =
		/^(?:react|prepare|update|respond|send|delegate|revise|patch|set|run|comment|create|propose)_/.test(
			scopedName,
		) ||
		(appScoped &&
			/^(?:do|snooze|skip|undo|filter|decide)(?:_|$)/.test(scopedName));
	if (writes && tool.annotations.readOnlyHint === true)
		failures.push("annotations: write marked read-only");
	if (
		(writes || tool.annotations.readOnlyHint !== true) &&
		tool.annotations.consequentialHint !== true
	)
		failures.push("annotations: write missing consequentialHint");
	return failures;
}

describe("WebMCP tool conventions", () => {
	it("covers every component tool module", () => {
		expect(Object.keys(import.meta.glob("./*-webmcp-tools.ts")).sort()).toEqual(
			Object.keys(groups)
				.map((group) => `./${group}-webmcp-tools.ts`)
				.sort(),
		);
	});
	it("keeps names unique across scopes", () => {
		const names = Object.values(groups)
			.flat()
			.map((tool) => tool.name);
		expect(new Set(names).size).toBe(names.length);
	});
	it("reports all naming and safety annotation violations across scopes", () => {
		const failures: string[] = [];
		for (const [group, tools] of Object.entries({
			...groups,
			boundSkills: buildSkillsWebMcpTools(
				"00000000-0000-4000-8000-000000000001",
			),
			personalConnections: buildConnectionsWebMcpTools({ scope: "personal" }),
		})) {
			const appId = group === "card-review" ? "card_review" : undefined;
			for (const tool of tools)
				for (const failure of conventionFailures(tool, appId))
					failures.push(`${group} / ${tool.name} / ${failure}`);
		}
		expect(failures).toEqual([]);
	});
});
