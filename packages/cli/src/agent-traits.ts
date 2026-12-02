/**
 * What the runner needs to know about an agent that is not a session
 * capability (see AgentCapabilities in ./agent-adapter). This file is the one
 * place outside an adapter allowed to name agents; `bun run lint:agent-names`
 * rejects agent-name comparisons anywhere else. Callers read a trait, never the
 * executor name. An unknown executor gets the conservative defaults.
 */

export interface AgentTraits {
	/** Model provider recorded in telemetry when the route names none. */
	provider?: string;
	/** Clean stop for the local command; omit when none is confirmed. */
	interruptSignal?: NodeJS.Signals;
	/** Where per-run execution flags go in the command line. */
	flagInsertIndex?: number;
	/** A follow-up can be sent to the running agent. */
	followUps: boolean;
	/** Final answer is the bare JSON of --output-schema, in a result file. */
	schemaResult: boolean;
	/** Reads its own Work context; the runner passes no source checkout. */
	ownsWorkspace: boolean;
}

const DEFAULTS: AgentTraits = {
	followUps: true,
	schemaResult: false,
	ownsWorkspace: false,
};

const TRAITS: Record<string, Partial<AgentTraits>> = {
	codex: {
		provider: "openai",
		interruptSignal: "SIGINT",
		flagInsertIndex: 2,
		schemaResult: true,
	},
	"claude-code": {
		provider: "anthropic",
		interruptSignal: "SIGINT",
		flagInsertIndex: 1,
	},
	devin: { provider: "devin", followUps: false, ownsWorkspace: true },
	antigravity: { provider: "google" },
	cursor: { provider: "cursor" },
	tedi: { provider: "tedix", ownsWorkspace: true },
};

export function agentTraits(executor: string): AgentTraits {
	return { ...DEFAULTS, ...TRAITS[executor] };
}
