import {
	BROWSER_SESSION_KEEP_ALIVE_MAX_MS,
	BROWSER_SESSION_KEEP_ALIVE_MIN_MS,
	BrowserHostnamePatternSchema,
} from "@tedix/api-contract/schemas/tedi-browser-policy";
import {
	ToolPolicySchema,
	type ToolPolicy,
} from "@tedix/api-contract/schemas/tedi-config";
import * as z from "zod";

export const SHELL_MODES = [
	"always-allow",
	"approve-first-then-allow",
	"always-approve",
] as const;
export const TWO_WAY_MODES = ["always-allow", "always-approve"] as const;

function listItems(text: string): string[] {
	return text
		.split(/[\n,]/)
		.map((item) => item.trim())
		.filter(Boolean);
}

function listText(items: readonly string[] | undefined): string {
	return (items ?? []).join("\n");
}

/** A one-per-line list whose every entry must pass `item`. */
function listField(item: z.ZodType<unknown>) {
	return z.string().superRefine((text, context) => {
		const items = listItems(text);
		if (items.length > 100) {
			context.addIssue({
				code: "custom",
				message: "Enter at most 100 entries.",
			});
			return;
		}
		for (const entry of items) {
			const parsed = item.safeParse(entry);
			if (!parsed.success) {
				context.addIssue({
					code: "custom",
					message: `“${entry}”: ${parsed.error.issues[0]?.message ?? "not allowed"}`,
				});
				return;
			}
		}
	});
}

const nameEntry = z.string().max(100, "Use 100 characters or fewer.");
const endpointEntry = z
	.string()
	.regex(
		/^[A-Za-z][A-Za-z0-9/]*$/,
		"Start with a letter; use only letters, digits and /.",
	);
const limitMode = z.enum(["any", "listed"]);

export const toolPolicyFormSchema = z.object({
	bash: z.enum(SHELL_MODES),
	browser: z.enum(TWO_WAY_MODES),
	github: z.enum(TWO_WAY_MODES),
	deploy: z.enum(TWO_WAY_MODES),
	webSearch: z.enum(["inherit", "off"]),
	runtimeToolsMode: limitMode,
	runtimeTools: listField(nameEntry),
	mcpScopesMode: limitMode,
	mcpScopes: listField(nameEntry),
	mcpEndpointsMode: limitMode,
	mcpEndpoints: listField(endpointEntry),
	allowedHostnames: listField(BrowserHostnamePatternSchema),
	deniedHostnames: listField(BrowserHostnamePatternSchema),
	browserSessionMode: z.enum(["dynamic", "persistent"]),
	browserSessionName: z
		.string()
		.trim()
		.regex(
			/^[a-z0-9][a-z0-9-]{0,47}$/,
			"Use up to 48 lowercase letters, digits and hyphens, starting with a letter or digit.",
		),
	browserSessionKeepAliveSeconds: z.string().refine(
		(value) => {
			const ms = Number(value) * 1000;
			return (
				value.trim() !== "" &&
				Number.isFinite(ms) &&
				ms >= BROWSER_SESSION_KEEP_ALIVE_MIN_MS &&
				ms <= BROWSER_SESSION_KEEP_ALIVE_MAX_MS
			);
		},
		`Enter ${BROWSER_SESSION_KEEP_ALIVE_MIN_MS / 1000}–${BROWSER_SESSION_KEEP_ALIVE_MAX_MS / 1000} seconds.`,
	),
});
export type ToolPolicyFormValues = z.input<typeof toolPolicyFormSchema>;

/** Form values for a stored tool policy; schema defaults fill unset modes. */
export function toolPolicyFormValues(
	stored: ToolPolicy | null | undefined,
): ToolPolicyFormValues {
	const parsed = ToolPolicySchema.safeParse(stored ?? {});
	const policy = parsed.success ? parsed.data : ToolPolicySchema.parse({});
	const session = policy.browserSession;
	return {
		bash: policy.bash,
		browser: policy.browser,
		github: policy.github,
		deploy: policy.deploy,
		webSearch: policy.webSearch ?? "inherit",
		runtimeToolsMode: policy.runtimeTools ? "listed" : "any",
		runtimeTools: listText(policy.runtimeTools),
		mcpScopesMode: policy.mcpScopes ? "listed" : "any",
		mcpScopes: listText(policy.mcpScopes),
		mcpEndpointsMode: policy.mcpEndpoints ? "listed" : "any",
		mcpEndpoints: listText(policy.mcpEndpoints),
		allowedHostnames: listText(policy.browserEgress?.allowedHostnames),
		deniedHostnames: listText(policy.browserEgress?.deniedHostnames),
		browserSessionMode: session?.mode ?? "dynamic",
		browserSessionName:
			session?.mode === "persistent" ? session.name : "default",
		browserSessionKeepAliveSeconds: String(
			(session?.mode === "persistent"
				? session.keepAliveMs
				: BROWSER_SESSION_KEEP_ALIVE_MAX_MS) / 1000,
		),
	};
}

/**
 * The tool policy to save. Settings the form leaves untouched keep their
 * stored shape, so an unchanged browser egress block compares equal on the
 * server and needs no egress permission.
 */
export function toolPolicyFromForm(
	values: ToolPolicyFormValues,
	stored: ToolPolicy | null | undefined,
): ToolPolicy {
	const base = stored ?? ({} as Partial<ToolPolicy>);
	const initial = toolPolicyFormValues(stored);
	const next: Record<string, unknown> = {
		...base,
		bash: values.bash,
		browser: values.browser,
		github: values.github,
		deploy: values.deploy,
	};
	const limit = (
		key: "runtimeTools" | "mcpScopes" | "mcpEndpoints",
		mode: string,
		text: string,
	) => {
		if (mode === "listed") next[key] = listItems(text);
		else delete next[key];
	};
	limit("runtimeTools", values.runtimeToolsMode, values.runtimeTools);
	limit("mcpScopes", values.mcpScopesMode, values.mcpScopes);
	limit("mcpEndpoints", values.mcpEndpointsMode, values.mcpEndpoints);

	if (values.webSearch === "off") next.webSearch = "off";
	else if (base.webSearch !== "inherit") delete next.webSearch;

	const egressChanged =
		values.allowedHostnames.trim() !== initial.allowedHostnames ||
		values.deniedHostnames.trim() !== initial.deniedHostnames;
	if (egressChanged) {
		const presets = base.browserEgress?.presets;
		next.browserEgress = {
			allowedHostnames: listItems(values.allowedHostnames),
			deniedHostnames: listItems(values.deniedHostnames),
			...(presets ? { presets } : {}),
		};
	}

	if (values.browserSessionMode === "persistent") {
		next.browserSession = {
			mode: "persistent",
			name: values.browserSessionName.trim(),
			keepAliveMs: Math.round(
				Number(values.browserSessionKeepAliveSeconds) * 1000,
			),
		};
	} else if (base.browserSession) {
		next.browserSession = { mode: "dynamic" };
	}
	return ToolPolicySchema.parse(next);
}

function toolPolicyIssues(error: z.ZodError): string {
	return error.issues
		.map((issue) =>
			issue.path.length
				? `${issue.path.join(".")}: ${issue.message}`
				: issue.message,
		)
		.join("; ");
}

export const toolPolicyJsonSchema = z.object({
	json: z.string().transform((text, context): ToolPolicy => {
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			context.addIssue({
				code: "custom",
				message:
					"This is not valid JSON. Check for a missing comma, quote or bracket.",
			});
			return z.NEVER;
		}
		const parsed = ToolPolicySchema.safeParse(value);
		if (!parsed.success) {
			context.addIssue({
				code: "custom",
				message: `These tool rules cannot be saved: ${toolPolicyIssues(parsed.error)}`,
			});
			return z.NEVER;
		}
		return parsed.data;
	}),
});
