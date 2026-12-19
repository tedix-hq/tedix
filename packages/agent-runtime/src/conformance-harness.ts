import type { AgentAlarm, AgentJurisdiction, AgentRuntime } from "./index";

/**
 * How the suite reaches one implementation. The runtime lives inside the
 * agent object, so every step runs there; the harness also opens a client
 * WebSocket and fires the host alarm from outside, as a real client and the
 * real host would.
 */
export interface AgentRuntimeConformanceHarness {
	readonly jurisdiction: AgentJurisdiction;
	/** Runs `fn` inside the agent object named `objectId`. */
	withRuntime<T>(
		objectId: string,
		fn: (runtime: AgentRuntime) => Promise<T>,
	): Promise<T>;
	/** A client WebSocket on the object's events route, not yet accepted. */
	connect(objectId: string, after?: number): Promise<WebSocket>;
	/** Runs the host alarm if one is armed. */
	fireAlarm(objectId: string): Promise<void>;
	/** The alarms the object's handler has received, oldest first. */
	firedAlarms(objectId: string): Promise<AgentAlarm[]>;
	/**
	 * The name of a registered binding whose stub has `add(a, b)` returning
	 * `a + b`, so the suite can prove a binding call crosses the sandbox.
	 */
	readonly adderBinding: string;
}
