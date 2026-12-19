import type { SessionFacts } from "./learn-facts";

export interface WorkstreamPart {
	name: string;
	sessions: SessionFacts[];
	/** One line from the model: where this thread stands. */
	line: string;
}

export interface Workstream {
	key: string;
	order?: number;
	name: string;
	description: string;
	sessions: SessionFacts[];
	/** The finer threads merged into this workstream, heaviest first. */
	parts: WorkstreamPart[];
	from: string;
	to: string;
	/** Distinct days with a session. */
	days: number;
	/** Sessions that finished something or committed. */
	shipped: number;
	/** Days active and outcomes, not message volume. */
	weight: number;
	status: "active" | "paused" | "done";
	state: string;
	next: string;
	openLoops: string[];
	project?: { id: string; key: string; name: string };
	/** Board projects with any evidence, when none is clearly its own. */
	spread?: number;
	items: Array<{
		id: string;
		title: string;
		disposition: string;
		projectId: string | null;
	}>;
}

export interface WorkstreamIdentity {
	name: string;
	description: string;
	project?: string;
	repository?: string;
	items: string[];
	sessions: string[];
	order: number;
}
