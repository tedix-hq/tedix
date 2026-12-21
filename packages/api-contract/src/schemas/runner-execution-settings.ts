import * as z from "zod";

export const effortSchema = z.enum([
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"model-default",
]);
const boundarySchema = z.enum(["inspection", "development", "review"]);
export const permissionSchema = z.strictObject({
	boundary: boundarySchema.optional(),
	sandbox: z
		.enum(["read-only", "workspace-write", "danger-full-access"])
		.optional(),
	approval: z
		.enum(["untrusted", "on-failure", "on-request", "never"])
		.optional(),
	mode: z.string().min(1).optional(),
});
export interface LaneExecutionSettings {
	effort?: z.infer<typeof effortSchema>;
	permission?: z.infer<typeof permissionSchema>;
}

/** Keep the boundary in the settings passed to the adapter and on resume. */
export function executionSettings(
	executor: string,
	settings: LaneExecutionSettings = {},
): LaneExecutionSettings & {
	effectivePermission?: NonNullable<LaneExecutionSettings["permission"]>;
	permissionLimits?: string;
} {
	const permission = settings.permission ?? {};
	const boundary = permission.boundary;
	if (boundary === undefined)
		return nativeExecutionSettings(executor, settings);
	boundarySchema.parse(boundary);
	if (permission.sandbox || permission.approval || permission.mode)
		throw new Error(
			`${executor}: use a boundary or native permissions, not both`,
		);

	const development = boundary === "development";
	let native: LaneExecutionSettings["permission"];
	let permissionLimits: string;
	switch (executor) {
		case "codex":
			native = {
				sandbox: development ? "workspace-write" : "read-only",
				approval: "never",
			};
			permissionLimits = development
				? "Local shell, writes in the checkout, network and external tools disabled, no approval prompts"
				: "Read-only local shell, network and external tools disabled, no approval prompts";
			break;
		case "claude-code":
			native = { mode: development ? "acceptEdits" : "dontAsk" };
			permissionLimits = development
				? "File reads and edits in the checkout, shell and network tools disabled, no approval prompts"
				: "File reads and search in the checkout, shell and network tools disabled, no approval prompts";
			break;
		case "opencode":
			throw new Error(
				`opencode: cannot enforce the ${boundary} boundary with the ACP adapter; rejecting prompts leaves preapproved tools available`,
			);
		default:
			throw new Error(
				`${executor}: cannot enforce the ${boundary} boundary without a supported native adapter`,
			);
	}
	const resolved = nativeExecutionSettings(executor, {
		effort: settings.effort,
		permission: native,
	});
	return {
		effort: resolved.effort,
		permission: { boundary },
		effectivePermission: native,
		permissionLimits,
	};
}

function nativeExecutionSettings(
	executor: string,
	settings: LaneExecutionSettings = {},
): LaneExecutionSettings {
	const effort =
		settings.effort ??
		(executor === "devin" || executor === "cursor"
			? "model-default"
			: "medium");
	const permission = settings.permission ?? {};
	const invalid = (message: string): never => {
		throw new Error(`${executor}: ${message}`);
	};
	if (executor === "codex") {
		if (["max", "model-default"].includes(effort) || permission.mode)
			invalid(
				"unsupported effort or permission mode; use sandbox and approval",
			);
		return {
			effort,
			permission: {
				sandbox: permission.sandbox ?? "workspace-write",
				approval: permission.approval ?? "never",
			},
		};
	}
	if (permission.sandbox || permission.approval)
		invalid("sandbox and approval fields are only supported by Codex");
	if (executor === "claude-code") {
		if (!["low", "medium", "high", "xhigh", "max"].includes(effort))
			invalid("unsupported effort");
		const mode = permission.mode ?? "auto";
		if (
			![
				"default",
				"acceptEdits",
				"plan",
				"auto",
				"dontAsk",
				"bypassPermissions",
			].includes(mode)
		)
			invalid("unsupported permission mode");
		return { effort, permission: { mode } };
	}
	if (executor === "opencode") {
		const mode = permission.mode ?? "auto";
		if (!["auto", "reject"].includes(mode))
			invalid("permission mode must be auto or reject");
		if (effort === "model-default")
			invalid("choose an explicit model variant as effort");
		return { effort, permission: { mode } };
	}
	if (executor === "antigravity") {
		if (!["low", "medium", "high", "xhigh", "max"].includes(effort))
			invalid("unsupported effort");
		const mode = permission.mode ?? "accept-edits";
		if (!["accept-edits", "auto", "plan", "bypassPermissions"].includes(mode))
			invalid("unsupported permission mode");
		return { effort, permission: { mode } };
	}
	if (executor === "cursor") {
		// Cursor agent has no documented effort flag; the model decides.
		if (effort !== "model-default")
			invalid("Cursor has no supported effort launch flag; use model-default");
		// Headless turns cannot answer approval prompts: default to --force.
		const mode = permission.mode ?? "force";
		if (!["force", "default"].includes(mode))
			invalid("permission mode must be force or default");
		return { effort, permission: { mode } };
	}
	if (executor === "devin") {
		// Devin exposes thinking levels interactively, but no documented launch override.
		if (effort !== "model-default")
			invalid("Devin has no supported effort launch flag; use model-default");
		const mode = permission.mode ?? "normal";
		if (
			!["normal", "accept-edits", "smart", "dangerous", "autonomous"].includes(
				mode,
			)
		)
			invalid("unsupported permission mode");
		return { effort, permission: { mode } };
	}
	if (settings.effort || settings.permission)
		invalid("execution settings are not supported");
	return {};
}

export function parseT3Model(value: string | undefined) {
	const separator = value?.indexOf("/") ?? -1;
	const provider = value?.slice(0, separator);
	const model = value?.slice(separator + 1);
	if (
		separator <= 0 ||
		!provider ||
		!/^[\w.-]{1,80}$/.test(provider) ||
		!model ||
		/\s/.test(model)
	)
		throw new Error('T3 routes need model "provider-instance/model"');
	return { provider, model };
}
