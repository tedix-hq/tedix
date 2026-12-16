import {
	boundedEventText,
	EVENT_INPUT_CHARS,
	type SqlEventLedger,
} from "./event-ledger";
import { callFailureText } from "./call-failure";
import { stepFailure } from "./turn-failure";

/**
 * Waits for a file a person's computer returns for a turn. The step is shown
 * as a read until the file comes back or the turn stops.
 */
export function createFollowFile(
	events: SqlEventLedger,
	running: Map<string, AbortController>,
) {
	return async function followFile(
		turnId: string,
		conversationId: string,
		machine: string,
		read: (active: () => boolean) => Promise<string>,
	): Promise<string> {
		const stepId = crypto.randomUUID();
		const startedAt = Date.now();

		events.append(conversationId, {
			type: "step.started",
			turnId,
			stepId,
			tool: "machine.read",
			kind: "read",
			label: `Waiting for ${machine} to return the file. Check the computer for a folder access request.`,
		});
		try {
			const result = await read(
				() => running.get(turnId)?.signal.aborted === false,
			);
			events.append(conversationId, {
				type: "step.finished",
				turnId,
				stepId,
				status: "ok",
				durationMs: Date.now() - startedAt,
				result: boundedEventText(result, EVENT_INPUT_CHARS),
			});
			return result;
		} catch (error) {
			const message = callFailureText(error);
			events.append(conversationId, {
				type: "step.finished",
				turnId,
				stepId,
				status: "error",
				durationMs: Date.now() - startedAt,
				...stepFailure(message),
			});
			return message;
		}
	};
}
