import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";

export type JsonValidator = (input: unknown) => {
	valid: boolean;
	data?: unknown;
	errorMessage?: string;
};

export const jsonSchemaValidator = new CfWorkerJsonSchemaValidator({
	draft: "2020-12",
	shortcircuit: false,
});
export const compiledValidatorCache = new WeakMap<object, JsonValidator>();

const MISMATCH_KEYWORDS: Array<[RegExp, string]> = [
	[/^Instance type /, "type"],
	[/^Instance does not have required property /, "required"],
	[/^Instance does not match any of /, "enum"],
	[/^Instance does not match any subschemas/, "anyOf"],
	[/^Instance does not match exactly one subschema/, "oneOf"],
	[/^Instance does not match every subschema/, "allOf"],
	[/^Instance does not match "(then|else)" schema/, "if"],
	[/^Instance matched "not" schema/, "not"],
	[/^Instance does not match /, "const"],
	[/^Instance does not have at least \d+ properties/, "minProperties"],
	[/but does not match dependant schema/, "dependentSchemas"],
	[/^Instance has "/, "dependentRequired"],
	[/does not match additional properties schema/, "additionalProperties"],
	[/does not match unevaluated properties schema/, "unevaluatedProperties"],
	[/^Property name /, "propertyNames"],
	[/^Property .* matches pattern /, "patternProperties"],
	[/^Property /, "properties"],
	[/^Array has too many items/, "maxItems"],
	[/^Array has too few items/, "minItems"],
	[/^Items did not match unevaluated items schema/, "unevaluatedItems"],
	[/^Items did not match additional items schema/, "additionalItems"],
	[/^Items did not match schema/, "items"],
	[/^Array .*contain/, "contains"],
	[/^Duplicate items/, "uniqueItems"],
	[/ is less than /, "minimum"],
	[/ is greater than /, "maximum"],
	[/ is not a multiple of /, "multipleOf"],
	[/^String is too short/, "minLength"],
	[/^String is too long/, "maxLength"],
	[/^String does not match pattern/, "pattern"],
	[/^String does not match format/, "format"],
	[/^A subschema had errors/, "$ref"],
	[/^False boolean schema/, "false"],
];

/**
 * The validator lists a failure parent-first ("#: Property "items" does not
 * match schema; #/items/0: ...; #/items/0/count: Instance type ..."). Follow
 * the first chain to its deepest entry, then keep only its pointer and
 * keyword: messages can quote instance values.
 */
export function firstSchemaFailure(errorMessage: string | undefined): {
	path: string;
	keyword: string;
} {
	const entries = (errorMessage ?? "")
		.split(/; (?=#)/)
		.map((entry) => {
			const at = entry.indexOf(": ");
			return at < 0
				? { path: entry, message: "" }
				: { path: entry.slice(0, at), message: entry.slice(at + 2) };
		})
		.filter((entry) => entry.path.startsWith("#"));
	let failure = entries[0];
	let parent: typeof failure;
	for (const entry of entries.slice(1)) {
		if (!failure || !entry.path.startsWith(failure.path)) break;
		parent = failure;
		failure = entry;
	}
	if (!failure) return { path: "#", keyword: "unknown" };
	const keywordOf = (message: string) =>
		MISMATCH_KEYWORDS.find(([pattern]) => pattern.test(message))?.[1] ??
		"unknown";
	const keyword = keywordOf(failure.message);
	// `additionalProperties: false` fails as a `false` schema on the extra
	// field; its parent names the keyword that rejected it.
	return {
		path: failure.path,
		keyword:
			keyword === "false" && parent ? keywordOf(parent.message) : keyword,
	};
}
