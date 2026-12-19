import type { HomeRunSummary } from "./home-payload";
import type { InFlightEntry } from "./inflight";

/** Per-run state held by the panel (summary + child-tree info). */
export interface RunState {
	entry: InFlightEntry;
	/** Partial summary from poll; only fields present in run-set shape. */
	summary?: Partial<HomeRunSummary>;
	childTotal?: number;
	childDone?: number;
	childFailed?: number;
	children?: ChildPanelRow[];
	/** Recent event-tail rows; dynamic only and never committed to scrollback. */
	activities?: string[];
	/**
	 * Answer-so-far tail from the additive `message.delta` channel. Dynamic only:
	 * the canonical `message.completed` answer is what the transcript commits, so
	 * this is cleared the moment the run settles.
	 */
	answerStream?: string;
	/** Usage tokens (input+output) when available. */
	tokens?: number;
}

export type ActivityDisplayMode = "compact" | "full" | "errors";

export interface ChildPanelRow {
	id: string;
	label: string;
	status: string;
	objective?: string;
}
