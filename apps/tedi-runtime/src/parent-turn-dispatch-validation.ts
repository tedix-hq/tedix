import { WorkflowDispatchError } from "./durable-messages-send";

type DispatchInput = { params: object; id: string };

const DISPATCH_FIELD = /^[A-Za-z][A-Za-z0-9]{0,47}$/;

/** Top-level journal field names that differ; values are never reported. */
function changedDispatchFields(
	prior: DispatchInput,
	next: DispatchInput,
): string[] {
	const before = (prior.params ?? {}) as Record<string, unknown>;
	const after = next.params as Record<string, unknown>;
	const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
	const changed = keys.filter(
		(field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
	);
	if (prior.id !== next.id) changed.push("id");
	// Key order alone can change the serialized journal.
	if (!changed.length && JSON.stringify(before) !== JSON.stringify(after))
		changed.push("fieldOrder");
	return changed
		.map((field) => (DISPATCH_FIELD.test(field) ? field : "unnamed"))
		.slice(0, 12);
}

export function assertOriginalDispatch(
	prior: DispatchInput,
	next: DispatchInput,
): void {
	const changedFields = changedDispatchFields(prior, next);
	if (changedFields.length)
		throw new WorkflowDispatchError(
			"Original admitted workflow dispatch changed",
			"original_dispatch_changed",
			{ changedFields },
		);
}
