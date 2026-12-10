import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	COMMAND_LIMIT,
	errorMessageText,
	fileTargetPath,
	type LaneStep,
	stepText,
} from "./lane-step-text";

/**
 * Per-agent readers of one native event. Each is reached through the agent's
 * `stepParser` trait; lane-steps.ts never names an agent.
 */
export type StepAdder = (kind: LaneStep["kind"], text: string) => void;
export type AgentStepParser = (
	event: Record<string, unknown>,
	steps: LaneStep[],
	add: StepAdder,
) => LaneStep[];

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

export const devinStepParser: AgentStepParser = (event, steps, add) => {
	const addDevinTool = (
		toolName: string,
		input: Record<string, unknown> | undefined,
	) => {
		if (toolName === "exec") {
			const command = stepText(input?.command, COMMAND_LIMIT);
			add(command ? "command" : "tool", command || "exec");
		} else if (toolName === "write" || toolName === "edit") {
			const path = fileTargetPath(input);
			add(path ? "file_change" : "tool", path || toolName);
		} else if (toolName === "read") {
			const path = fileTargetPath(input);
			add("tool", stepText(path ? `read: ${path}` : "read"));
		} else {
			add("tool", stepText(toolName));
		}
	};
	if (event.type === "tool_use" && typeof event.tool_name === "string") {
		addDevinTool(
			event.tool_name,
			isRecord(event.tool_input) ? event.tool_input : undefined,
		);
		if (typeof event.blocked === "string" && event.blocked.trim())
			add(
				"error",
				stepText(`Blocked ${event.tool_name}: ${event.blocked}`, COMMAND_LIMIT),
			);
		return steps;
	}
	if (event.type === "message" || event.type === "assistant_message") {
		add("message", stepText(event.text));
		return steps;
	}
	if (event.type === "error") {
		add("error", errorMessageText(event.error ?? event.message));
		return steps;
	}
	if (event.source === "agent") {
		if (typeof event.message === "string")
			add("message", stepText(event.message));
		if (Array.isArray(event.tool_calls)) {
			for (const call of event.tool_calls) {
				if (!isRecord(call) || typeof call.function_name !== "string") continue;
				addDevinTool(
					call.function_name,
					isRecord(call.arguments) ? call.arguments : undefined,
				);
			}
		}
	}
	return steps;
	return steps;
};

export const tediStepParser: AgentStepParser = (event, steps, add) => {
	if (event.type === "tool.started" && typeof event.name === "string") {
		const name = event.name;
		const command = stepText(event.command, COMMAND_LIMIT);
		const path = stepText(event.path);
		if (
			(name === "exec" ||
				name === "machine_exec" ||
				name === "shell" ||
				name === "bash") &&
			command
		)
			add("command", command);
		else if (
			(name === "write_file" ||
				name === "edit_file" ||
				name === "write" ||
				name === "edit" ||
				name === "machine_write_file" ||
				name === "machine_edit_file") &&
			path
		)
			add("file_change", path);
		else add("tool", stepText(path ? `${name}: ${path}` : name));
		return steps;
	}
	if (
		event.type === "workstation.exec.completed" ||
		event.type === "workstation.exec.failed"
	) {
		const command = stepText(event.command, COMMAND_LIMIT);
		if (command)
			add(
				"command",
				typeof event.exitCode === "number"
					? `${command} (exit ${event.exitCode})`
					: command,
			);
		if (event.type === "workstation.exec.failed") {
			const err = errorMessageText(event.error);
			if (err) add("error", err);
		}
		return steps;
	}
	if (event.type === "tool.failed") {
		const name =
			typeof event.name === "string" && event.name.trim()
				? `${event.name.trim()}: `
				: "";
		const err = errorMessageText(event.error ?? event.message) || "Tool failed";
		add("error", stepText(`${name}${err}`, COMMAND_LIMIT));
		return steps;
	}
	if (event.type === "message.completed" || event.type === "message") {
		add("message", stepText(event.text));
		return steps;
	}
	if (event.type === "run.failed" || event.type === "error") {
		add(
			"error",
			errorMessageText(event.error ?? event.message) ||
				"The agent ended with an error",
		);
		return steps;
	}
	return steps;
};

export const antigravityStepParser: AgentStepParser = (event, steps, add) => {
	if (event.event === "step" && isRecord(event.step)) {
		const body = event.step;
		if (body.step_type === "tool") {
			const info = isRecord(body.tool_info) ? body.tool_info : undefined;
			const toolName =
				typeof body.tool_name === "string"
					? body.tool_name
					: typeof info?.name === "string"
						? info.name
						: "";
			if (
				toolName === "run_command" ||
				toolName === "bash" ||
				toolName === "exec"
			) {
				const command = stepText(
					info?.command ?? info?.CommandLine,
					COMMAND_LIMIT,
				);
				add(command ? "command" : "tool", command || toolName);
			} else if (
				toolName === "write_file" ||
				toolName === "edit_file" ||
				toolName === "write" ||
				toolName === "edit"
			) {
				const path = fileTargetPath(info) || stepText(info?.Path);
				add(path ? "file_change" : "tool", path || toolName);
			} else if (toolName) {
				const path =
					toolName === "read_file" || toolName === "read"
						? fileTargetPath(info) || stepText(info?.Path)
						: "";
				add("tool", stepText(path ? `${toolName}: ${path}` : toolName));
			}
		}
		return steps;
	}
	if (event.event === "result" && isRecord(event.result)) {
		const body = event.result;
		if (body.status && body.status !== "SUCCESS") {
			add(
				"error",
				stepText(body.error, COMMAND_LIMIT) || "The agent ended with an error",
			);
		} else if (typeof body.response === "string") {
			add("message", stepText(body.response));
		}
		return steps;
	}
	return steps;
	return steps;
};

export const cursorStepParser: AgentStepParser = (event, steps, add) => {
	const addCursorTool = (
		toolName: string,
		input: Record<string, unknown> | undefined,
	) => {
		if (
			toolName === "bash" ||
			toolName === "shell" ||
			toolName === "run_terminal_cmd" ||
			toolName === "exec"
		) {
			const command = stepText(input?.command, COMMAND_LIMIT);
			add(command ? "command" : "tool", command || toolName);
		} else if (
			toolName === "edit" ||
			toolName === "write" ||
			toolName === "edit_file" ||
			toolName === "write_file"
		) {
			const path = fileTargetPath(input);
			add(path ? "file_change" : "tool", path || toolName);
		} else {
			const path =
				toolName === "read" || toolName === "read_file"
					? fileTargetPath(input)
					: "";
			add("tool", stepText(path ? `${toolName}: ${path}` : toolName));
		}
	};
	if (event.type === "assistant" || event.type === "message") {
		if (isRecord(event.message) && Array.isArray(event.message.content)) {
			for (const block of event.message.content) {
				if (!isRecord(block)) continue;
				if (block.type === "text") add("message", stepText(block.text));
				if (block.type === "tool_use" && typeof block.name === "string")
					addCursorTool(
						block.name,
						isRecord(block.input) ? block.input : undefined,
					);
			}
		} else if (typeof event.text === "string") {
			add("message", stepText(event.text));
		}
		return steps;
	}
	if (event.type === "tool_call" || event.type === "tool_use") {
		const part = isRecord(event.part) ? event.part : undefined;
		const tool =
			typeof event.name === "string"
				? event.name
				: typeof event.tool === "string"
					? event.tool
					: typeof event.tool_name === "string"
						? event.tool_name
						: typeof part?.tool === "string"
							? part.tool
							: "";
		const input = isRecord(event.input)
			? event.input
			: isRecord(event.arguments)
				? event.arguments
				: undefined;
		if (tool) addCursorTool(tool, input);
		return steps;
	}
	if (
		event.type === "error" ||
		(event.type === "result" && event.is_error === true)
	) {
		add(
			"error",
			errorMessageText(event.error ?? event.result ?? event.message) ||
				"The agent ended with an error",
		);
	}
	return steps;
	return steps;
};
