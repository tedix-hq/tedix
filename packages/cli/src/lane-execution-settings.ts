import {
	executionSettings,
	type LaneExecutionSettings,
} from "@tedix/api-contract/schemas/runner-policy";

export function executionFlags(
	executor: string,
	settings: LaneExecutionSettings = {},
) {
	const resolved = executionSettings(executor, settings);
	if (executor === "codex")
		return [
			"-c",
			`model_reasoning_effort=${JSON.stringify(resolved.effort)}`,
			"-c",
			`sandbox_mode=${JSON.stringify(resolved.permission!.sandbox)}`,
			"-c",
			`approval_policy=${JSON.stringify(resolved.permission!.approval)}`,
		];
	if (executor === "claude-code")
		return [
			"--effort",
			resolved.effort!,
			"--permission-mode",
			resolved.permission!.mode!,
		];
	if (executor === "devin")
		return ["--permission-mode", resolved.permission!.mode!];
	if (executor === "antigravity")
		return [
			"--effort",
			resolved.effort!,
			...(resolved.permission!.mode === "bypassPermissions"
				? ["--dangerously-skip-permissions"]
				: ["--mode", resolved.permission!.mode!]),
		];
	if (executor === "cursor")
		return resolved.permission!.mode === "force" ? ["--force"] : [];
	if (executor === "opencode")
		return resolved.permission!.mode === "auto" ? ["--auto"] : [];
	return [];
}

/** Adapter sessions keep flat JSON settings; lanes keep the nested policy shape. */
export function agentExecutionSettings(
	settings: Record<string, string | boolean>,
): LaneExecutionSettings {
	const text = (key: string) =>
		typeof settings[key] === "string" ? (settings[key] as string) : undefined;
	const permission = {
		...(text("sandbox") && { sandbox: text("sandbox") }),
		...(text("approval") && { approval: text("approval") }),
		...(text("mode") && { mode: text("mode") }),
	};
	return {
		...(text("effort") && { effort: text("effort") }),
		...(Object.keys(permission).length && { permission }),
	} as LaneExecutionSettings;
}
