import { appendFileSync, existsSync, realpathSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { devinToolPermissions } from "../devin-config";
import { devinSecretPaths } from "../devin-lane-security";
import { isObject } from "./hook-json";

function canonical(path: string): string {
	try {
		if (existsSync(path)) return realpathSync(path);
	} catch {
		// A denied or unresolvable path cannot be canonicalized; keep its
		// literal form so deny rules still match it exactly.
		return path;
	}
	const parent = dirname(path);
	if (parent === path) return path;
	return resolve(canonical(parent), relative(parent, path));
}

/** Deterministic tool fence; the mandatory OS sandbox also covers indirect runtime reads. */
export function devinPermissionBlock(
	raw: string,
	root: string,
): string | undefined {
	let event: unknown;
	try {
		event = JSON.parse(raw);
	} catch {
		return "Malformed Devin tool event";
	}
	if (!isObject(event) || !isObject(event.tool_input))
		return "Malformed Devin tool event";
	const input = event.tool_input;
	const permissions = devinToolPermissions(root, {
		id: process.env.TEDIX_AGENT_SESSION?.replace(/^devin:/, "") ?? "",
		principalKey: process.env.TEDIX_EXTERNAL_AGENT,
	});
	const base = canonical(root);
	const protectedPaths = permissions.deny
		.filter(
			(rule) =>
				rule.startsWith("Read(") ||
				(event.tool_name !== "read" && rule.startsWith("Write(")),
		)
		.map((rule) => {
			const pattern = rule
				.slice(rule.indexOf("(") + 1, -1)
				.replace(/^~\//, homedir() + "/");
			return pattern.startsWith("**/") ? pattern : canonical(pattern);
		});
	const protectedPath = (path: string) => {
		const target = canonical(
			resolve(base, path.replace(/^~\//, homedir() + "/")),
		);
		return protectedPaths.some((pattern) =>
			new Bun.Glob(pattern).match(target),
		);
	};
	if (["read", "write", "edit"].includes(event.tool_name)) {
		const path = input.path ?? input.file_path;
		if (typeof path !== "string")
			return "File tool did not expose its target path";
		if (protectedPath(path))
			return "Lane configuration and secrets are protected";
		const target = canonical(
			resolve(base, path.replace(/^~\//, homedir() + "/")),
		);
		if (
			event.tool_name !== "read" &&
			target !== base &&
			!target.startsWith(base + sep)
		)
			return "Writes must stay inside the lane worktree";
	}
	if (event.tool_name === "exec") {
		// Editors and Git configuration in env can execute scripts outside command text.
		if (
			input.env !== undefined &&
			(!isObject(input.env) || Object.keys(input.env).length > 0)
		)
			return "Exec environment overrides are outside the lane exec scope";
		if (typeof input.command !== "string")
			return "Exec tool did not expose its command";
		const command = input.command.trim();
		if (
			command.startsWith("git ") &&
			typeof input.workdir === "string" &&
			canonical(resolve(base, input.workdir)) !== base
		)
			return "Git commands must run inside the lane worktree";
		// Do not let Smart mode expand the explicit prefix scope via shell syntax.
		if (/[;&|<>`$\n\r]/.test(command))
			return "Compound or expanded shell commands are outside the lane exec scope";
		const words = command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
		if (words.some((word) => protectedPath(word.replace(/^['"]|['"]$/g, ""))))
			return "Lane configuration and secrets are protected";
		if (
			devinSecretPaths().some((path) =>
				command.includes(path.replace(/\/\*\*$/, "")),
			) ||
			/(?:^|[\s/.'"])\.(?:ssh|config|aws|azure|kube|gnupg|devin|claude)(?:[/'"]|$)|\.env(?:[.\s'"/]|$)|\.dev\.vars/.test(
				command,
			)
		)
			return "Lane configuration and secrets are protected";
		if (
			/\bgit\b[^\n;&|]*\bpush\b[^\n;&|]*(?:--force(?:-with-lease)?\b|(?:^|\s)-[a-z]*f\b)|\btedix\b[^\n;&|]*\blogin\b|\bwrangler\b[^\n;&|]*\bdeploy\b/.test(
				input.command,
			)
		)
			return "Force pushes, Tedix login and Wrangler deploy are forbidden in lanes";
		const matches = (rule: string) => {
			if (!rule.startsWith("Exec(")) return false;
			const prefix = rule.slice(5, -1);
			return command === prefix || command.startsWith(prefix + " ");
		};
		if (permissions.deny.some(matches) || !permissions.allow.some(matches))
			return "Command is outside the lane exec scope";
	}
	return undefined;
}

/**
 * Append one masked tool-use event for a Devin lane run. Only the tool name
 * and command or target path are kept — never file contents or tool output.
 * Never throws so permission enforcement is unaffected.
 */
export function recordDevinLaneStep(
	raw: string,
	blocked: string | undefined,
	logPath: string | undefined,
): void {
	if (!logPath) return;
	try {
		const event = JSON.parse(raw);
		if (!isObject(event) || typeof event.tool_name !== "string") return;
		const input = isObject(event.tool_input) ? event.tool_input : undefined;
		const toolInput: Record<string, string> = {};
		if (typeof input?.command === "string")
			toolInput.command = input.command.slice(0, 600);
		if (typeof input?.path === "string")
			toolInput.path = input.path.slice(0, 500);
		if (typeof input?.file_path === "string")
			toolInput.file_path = input.file_path.slice(0, 500);
		const record = {
			type: "tool_use",
			tool_name: event.tool_name,
			...(Object.keys(toolInput).length ? { tool_input: toolInput } : {}),
			...(blocked ? { blocked } : {}),
		};
		appendFileSync(logPath, JSON.stringify(record) + "\n", { mode: 0o600 });
	} catch {
		/* Step logging never affects Devin permission checks. */
	}
}
