import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type AgentStepParser,
	COMMAND_LIMIT,
	errorMessageText,
	fileTargetPath,
	stepText,
} from "./lane-step-text";

export {
	antigravityStepParser,
	cursorStepParser,
	devinStepParser,
	tediStepParser,
} from "./lane-step-parsers-secondary";
export type { AgentStepParser, StepAdder } from "./lane-step-text";

export const codexStepParser: AgentStepParser = (event, steps, add) => {
	if (event.type === "error") add("error", stepText(event.message));
	if (event.type === "turn.failed" && isRecord(event.error))
		add("error", stepText(event.error.message));
	if (
		event.type === "turn/completed" &&
		isRecord(event.turn) &&
		isRecord(event.turn.error)
	)
		add("error", stepText(event.turn.error.message));
	const item =
		event.type === "item.completed" || event.type === "item/completed"
			? event.item
			: undefined;
	if (!isRecord(item)) return steps;
	if (item.type === "agent_message" || item.type === "agentMessage")
		add("message", stepText(item.text));
	if (item.type === "command_execution" || item.type === "commandExecution") {
		const command = stepText(item.command, COMMAND_LIMIT);
		const exitCode = item.exit_code ?? item.exitCode;
		if (command)
			add(
				"command",
				typeof exitCode === "number"
					? `${command} (exit ${exitCode})`
					: command,
			);
	}
	if (
		(item.type === "file_change" || item.type === "fileChange") &&
		Array.isArray(item.changes)
	)
		add(
			"file_change",
			stepText(
				item.changes
					.flatMap((change) =>
						isRecord(change) && typeof change.path === "string"
							? [change.path]
							: [],
					)
					.join(", "),
			),
		);
	if (
		(item.type === "mcp_tool_call" || item.type === "mcpToolCall") &&
		typeof item.server === "string" &&
		typeof item.tool === "string"
	)
		add("tool", stepText(`${item.server}.${item.tool}`));
	if (item.type === "error") add("error", stepText(item.message));
	return steps;
	return steps;
};

export const claudeCodeStepParser: AgentStepParser = (event, steps, add) => {
	if (
		event.type === "assistant" &&
		isRecord(event.message) &&
		Array.isArray(event.message.content)
	)
		for (const block of event.message.content) {
			if (!isRecord(block)) continue;
			if (block.type === "text") add("message", stepText(block.text));
			if (block.type === "tool_use" && typeof block.name === "string") {
				const command =
					block.name === "Bash" && isRecord(block.input)
						? stepText(block.input.command, COMMAND_LIMIT)
						: "";
				add("tool", stepText(command ? `Bash: ${command}` : block.name));
			}
		}
	if (event.type === "result" && event.is_error === true)
		add(
			"error",
			stepText(event.result, COMMAND_LIMIT) || "The agent ended with an error",
		);
	return steps;
	return steps;
};

export const opencodeStepParser: AgentStepParser = (event, steps, add) => {
	if (event.type === "error")
		add(
			"error",
			errorMessageText(event.error ?? event.message) ||
				"The agent ended with an error",
		);
	const part = isRecord(event.part) ? event.part : undefined;
	if (event.type === "text" && part) add("message", stepText(part.text));
	if (event.type === "tool_use" && part && typeof part.tool === "string") {
		const tool = part.tool;
		const state = isRecord(part.state) ? part.state : undefined;
		const input = isRecord(state?.input) ? state.input : undefined;
		if (tool === "bash" || tool === "shell") {
			const command = stepText(input?.command, COMMAND_LIMIT);
			const exitCode =
				isRecord(state?.metadata) && typeof state.metadata.exit === "number"
					? state.metadata.exit
					: typeof state?.exitCode === "number"
						? state.exitCode
						: undefined;
			if (command)
				add(
					"command",
					typeof exitCode === "number"
						? `${command} (exit ${exitCode})`
						: command,
				);
			else add("tool", stepText(tool));
		} else if (
			tool === "edit" ||
			tool === "write" ||
			tool === "apply_patch" ||
			tool === "patch"
		) {
			const path = fileTargetPath(input);
			add(path ? "file_change" : "tool", path || stepText(tool));
		} else {
			const path =
				tool === "read" || tool === "glob" || tool === "grep"
					? fileTargetPath(input)
					: "";
			add("tool", stepText(path ? `${tool}: ${path}` : tool));
		}
		if (state?.status === "error" && typeof state.error === "string")
			add("error", stepText(state.error, COMMAND_LIMIT));
	}
	return steps;
	return steps;
};
