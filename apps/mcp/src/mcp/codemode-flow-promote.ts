import { plainRefusal } from "./codemode-flow-errors";
import {
	type FlowContext,
	type FlowToolDefinitions,
} from "./codemode-flow-context";
import {
	PROMOTE_TOOL,
	SKILL_WORKFLOW_SURFACES,
} from "./codemode-flow-surfaces";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export function buildFlowPromoteTools(ctx: FlowContext): FlowToolDefinitions {
	const { call, resolveTediNamespace, assertAuthorized, namespaceGroups } = ctx;

	return {
		tools: {
			description:
				"List the exact env.MCP.tedi methods reachable by a flow on this gateway. Use this before writing capabilities.mcp.tedi; the broader Code Mode catalog may contain tools that the automation bridge does not project.",
			execute: async (rawInput: unknown) => {
				const input = asRecord(rawInput) ?? {};
				const tediNs = resolveTediNamespace(
					input,
					SKILL_WORKFLOW_SURFACES.run.tediTool,
				);
				const methods = Object.keys(
					namespaceGroups.get(tediNs)?.fns ?? {},
				).sort();
				return {
					tediSlug: tediNs,
					namespace: "tedi",
					methods,
					manifest: { mcp: { tedi: methods } },
				};
			},
		},
		promote: {
			description:
				"Ask organization owners to keep a flow draft as a skill. Needs at least 3 completed runs; a repeat call returns the same request.",
			execute: async (rawInput: unknown) => {
				const input = asRecord(rawInput) ?? {};
				const skillId =
					typeof input.skillId === "string" ? input.skillId.trim() : "";
				if (!skillId) throw new Error("flow.promote requires `skillId`");
				const tediNs = resolveTediNamespace(input, PROMOTE_TOOL);
				assertAuthorized(tediNs, PROMOTE_TOOL);
				try {
					return await call(tediNs, PROMOTE_TOOL, {
						skillId,
						...(typeof input.reason === "string" && input.reason.trim()
							? { reason: input.reason.trim().slice(0, 2000) }
							: {}),
					});
				} catch (error) {
					throw plainRefusal("flow.promote", error);
				}
			},
		},
		list: {
			description:
				"Recent flow-authored automation runs for the selected tedi. Persistent and scheduled skill runs are intentionally excluded.",
			execute: async (rawInput: unknown) => {
				const input = asRecord(rawInput) ?? {};
				const tediNs = resolveTediNamespace(
					input,
					SKILL_WORKFLOW_SURFACES.history.tediTool,
				);
				assertAuthorized(tediNs, SKILL_WORKFLOW_SURFACES.history.tediTool);
				const limit =
					typeof input.limit === "number" && input.limit > 0
						? Math.min(Math.floor(input.limit), 100)
						: 15;
				return call(tediNs, SKILL_WORKFLOW_SURFACES.history.tediTool, {
					limit,
					skillTag: "flow-ephemeral",
				});
			},
		},
	};
}
