export type SkillAnatomyStepKind =
	| "action"
	| "sleep"
	| "sleep_until"
	| "wait"
	| "operation"
	| "instruction";

export type SkillAnatomyStep = {
	/** Stable within one derivation; used as a React key. */
	id: string;
	/**
	 * What the row is called: the literal name, a `…`-pattern when the code
	 * spells part of the name, or a plain description of what the step does
	 * when the code leaves the whole name to run time.
	 */
	label: string;
	/**
	 * The code that computes the name, when the label is a description instead
	 * of a name. Technical detail only — never shown as the step's name.
	 */
	nameExpression: string | null;
	/** The statically-known step name, or null when the name is computed at run time. */
	name: string | null;
	kind: SkillAnatomyStepKind;
	sourcePath: string;
	/** 1-based line inside sourcePath. */
	line: number;
	/** Name is computed when the run executes. */
	dynamicName: boolean;
	/** Declared inside a loop; may run once per iteration. */
	repeated: boolean;
	/** Declared inside a branch; runs only when that branch is taken. */
	conditional: boolean;
	/** Runs alongside sibling steps inside Promise.all / race / allSettled / any. */
	parallel: boolean;
	/** A rollback handler is registered for this step. */
	hasRollback: boolean;
	/** Declared timeout literal, e.g. "15 seconds". */
	timeout: string | null;
	/** Declared retry limit, e.g. 3. */
	retryLimit: number | null;
	/** waitForEvent's declared event type. */
	eventType: string | null;
	/** sleep's declared duration literal, e.g. "10 seconds". */
	sleepDuration: string | null;
	/** Output marked sensitive in the step config. */
	sensitiveOutput: boolean;
	/** env.MCP calls inside the step body, "namespace.method". */
	toolCalls: string[];
	/** env.REASON / model judgment inside the step body. */
	usesModel: boolean;
	/** A fetch() inside the step body. */
	usesNetwork: boolean;
	/** For instruction steps: the declared instruction text. */
	detail: string | null;
};
