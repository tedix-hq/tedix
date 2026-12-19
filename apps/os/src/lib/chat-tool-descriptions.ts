const ACTION_VERBS = new Set([
	"add",
	"archive",
	"cancel",
	"create",
	"delete",
	"move",
	"post",
	"publish",
	"remove",
	"rename",
	"send",
	"set",
	"update",
]);

function plainTitle(value: string, max = 80): string {
	const text = value.replace(/\s+/g, " ").trim();
	return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The tool's own name without its namespace: `os.create_os_output` → `create_os_output`. */
function bareToolName(toolName: string): string {
	return toolName.split(/\.|__/).at(-1) ?? toolName;
}

/**
 * The words of a tool name, without the `os` namespace token:
 * `os.create_os_output` → ["create", "output"].
 */
function toolWords(toolName: string): string[] {
	const words = bareToolName(toolName)
		.split(/[_\s-]+/)
		.filter(Boolean)
		.map((word) => word.toLowerCase());
	const meaningful = words.filter((word) => word !== "os");
	return meaningful.length ? meaningful : words;
}

/**
 * A tool call in plain words: `os.create_os_output` with
 * `{kind:"sheet", title:"Plan"}` → `Create sheet “Plan”`. A `kind` argument
 * replaces the generic noun; a `title` or `name` argument is quoted after it.
 */
export function describeToolCall(
	toolName: string,
	args?: Record<string, unknown> | null,
): string {
	const words = toolWords(toolName);
	const kind = typeof args?.kind === "string" ? plainTitle(args.kind, 40) : "";
	if (kind && words.length >= 2 && ACTION_VERBS.has(words[0]!)) {
		words.splice(1, words.length - 1, kind.toLowerCase());
	}
	const label = words.join(" ");
	const named = [args?.title, args?.name].find(
		(value): value is string =>
			typeof value === "string" && value.trim() !== "",
	);
	const sentence = `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
	return named ? `${sentence} “${plainTitle(named)}”` : sentence;
}

/**
 * The lead of a failure line: `os.create_os_output` → `Couldn't create the
 * output`. Verb-first tool names read as an action; anything else is named.
 */
export function describeToolFailure(
	toolName: string,
	args?: Record<string, unknown> | null,
): string {
	const description = describeToolCall(toolName, args);
	const words = toolWords(toolName);
	if (!ACTION_VERBS.has(words[0]!)) return `Couldn't run ${description}`;
	const [verb, ...rest] = description.split(" ");
	return rest.length
		? `Couldn't ${verb!.toLowerCase()} the ${rest.join(" ")}`
		: `Couldn't ${verb!.toLowerCase()}`;
}

type ToolRefusal = {
	/** Why the call was refused, in a sentence. */
	reason: string;
	/** What the person can do about it. */
	nextStep: string;
};

const TOOL_REFUSALS: ReadonlyArray<readonly [RegExp, ToolRefusal]> = [
	[
		/tool policy could not be verified|tenant_policy_unavailable/i,
		{
			reason:
				"Tedix could not check your organization's tool rules, so it did nothing.",
			nextStep: "Try again in a minute. If it keeps happening, tell an admin.",
		},
	],
	[
		/tool policy denies|tenant_policy_denied|dispatch denied by org policy/i,
		{
			reason: "Your organization's tool rules do not allow this action.",
			nextStep:
				"Ask an organization admin to change the rule, or ask for a different way to get this done.",
		},
	],
	[
		/dispatch denied by (session|tedi) policy|human-reserved/i,
		{
			reason:
				"This action is set aside for a person, so the agent cannot run it.",
			nextStep: "Do this step yourself, or approve it when asked.",
		},
	],
	[
		/insufficient_scope|scope_mapping_missing|missing (the )?(scope|permission)|permission denied|\bforbidden\b|not authorized|unauthorized/i,
		{
			reason: "The agent does not have permission to use this tool.",
			nextStep:
				"Ask an organization admin to grant access to this tool, then ask again.",
		},
	],
	[
		/approval (was )?(denied|declined|rejected)|was denied|not approved|approval expired|expired.*denied/i,
		{
			reason: "The approval for this action was declined or ran out.",
			nextStep:
				"Ask again if you still want it, and approve it when it shows up.",
		},
	],
	[
		/requires? approval|approval_required/i,
		{
			reason: "This action needs someone to approve it first.",
			nextStep: "Approve it when the request shows up, then ask again.",
		},
	],
];

/**
 * Turn a tool call's raw error into why it was refused and what to do next.
 * Returns null when the error is not a refusal, so ordinary failures keep the
 * generic "Didn't finish" wording.
 */
export function explainToolRefusal(
	error: string | null | undefined,
): ToolRefusal | null {
	if (!error) return null;
	for (const [pattern, refusal] of TOOL_REFUSALS) {
		if (pattern.test(error)) return refusal;
	}
	return null;
}
