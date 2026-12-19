import { MACHINE_TOOL_INPUT_SCHEMAS } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { MachineNameSchema } from "@tedix/api-contract/schemas/machines";
import type { WorkspaceCommandRule } from "@tedix/api-contract/schemas/workspace-machine";
import {
	COMMAND_READ_RESOURCE,
	MACHINE_WRITE_RESOURCE,
} from "./approval-modes";
import type { WorkspaceStorage } from "./runtime";

type CommandScope = Omit<WorkspaceCommandRule, "id">;

export function commandRuleScope(
	resource: string,
	operation: string,
	args: unknown[],
): CommandScope | null {
	if (
		(resource !== MACHINE_WRITE_RESOURCE &&
			resource !== COMMAND_READ_RESOURCE) ||
		operation !== "call"
	)
		return null;
	const call = args[0] as {
		tool?: unknown;
		machine?: unknown;
		input?: unknown;
	} | null;
	if (call?.tool !== "run_command") return null;
	const machine = MachineNameSchema.safeParse(call.machine);
	const input = MACHINE_TOOL_INPUT_SCHEMAS.run_command.safeParse(call.input);
	if (!machine.success || !input.success) return null;
	return { machine: machine.data.toLowerCase(), input: input.data };
}

export class CommandRules {
	constructor(private readonly storage: WorkspaceStorage) {}

	has(userId: string, scope: CommandScope): boolean {
		return (
			this.storage.exec(
				"SELECT 1 FROM command_rules WHERE user_id = ? AND command_scope = ?",
				userId,
				JSON.stringify(scope),
			).length > 0
		);
	}

	save(userId: string, id: string, scope: CommandScope): void {
		this.storage.run(
			"INSERT INTO command_rules (id, user_id, command_scope) VALUES (?, ?, ?) ON CONFLICT (user_id, command_scope) DO NOTHING",
			id,
			userId,
			JSON.stringify(scope),
		);
	}

	remove(userId: string, id: string): void {
		this.storage.run(
			"DELETE FROM command_rules WHERE user_id = ? AND id = ?",
			userId,
			id,
		);
	}

	list(userId: string): WorkspaceCommandRule[] {
		return this.storage
			.exec<{ id: string; command_scope: string }>(
				"SELECT id, command_scope FROM command_rules WHERE user_id = ? ORDER BY rowid DESC",
				userId,
			)
			.map(({ id, command_scope }) => ({
				id,
				...(JSON.parse(command_scope) as CommandScope),
			}));
	}
}
