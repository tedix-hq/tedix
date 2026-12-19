// json-render types emit as void, but its dispatcher returns a rejecting promise.
// Catch at the UI boundary after the action observer records failure.
export function emitWidgetEvent(emit: () => void): void {
	void Promise.resolve()
		.then(emit)
		.catch((error: unknown) => console.error("Widget action failed:", error));
}
