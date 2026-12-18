import { isEphemeralSessionKey } from "@tedix/api-contract/utils/runtime-identity";
import {
	DOCS_TOOL_SCOPES,
	type DocsToolName,
} from "@tedix/api-contract/contracts/docs-tool-scopes";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readToolConfigExtension } from "./tool-config-extensions";

export function namespaceAggregateTediTaskLinkage(
	data: unknown,
	config: ToolConfig,
): unknown {
	const aggregateTediId = readToolConfigExtension(config, "_aggregateTediId");
	if (
		typeof aggregateTediId !== "string" ||
		!aggregateTediId ||
		!isRecord(data)
	) {
		return data;
	}

	if (
		typeof data.session_key === "string" &&
		isEphemeralSessionKey(data.session_key)
	)
		return data;
	const task = data.task;
	if (
		isRecord(task) &&
		typeof task.id === "string" &&
		!task.id.startsWith("tedi:")
	) {
		return {
			...data,
			task: { ...task, id: `tedi:${aggregateTediId}:${task.id}` },
		};
	}
	if (
		!task &&
		data.pending === true &&
		typeof data.run_id === "string" &&
		data.run_id
	) {
		return {
			...data,
			task: {
				id: `tedi:${aggregateTediId}:${data.run_id}`,
				pollWith: "tasks/get",
			},
		};
	}
	return data;
}

export function delegatedDocsScope(toolName: string): string | undefined {
	if (!Object.hasOwn(DOCS_TOOL_SCOPES, toolName)) return undefined;
	return DOCS_TOOL_SCOPES[toolName as DocsToolName];
}
