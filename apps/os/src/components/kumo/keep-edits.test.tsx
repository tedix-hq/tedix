import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { EditsContext, useKeepEdits, useRememberFields } from "./keep-edits";

it("keeps typed text when a swipe or a press beside it would close the form", async () => {
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const onOpenChange = vi.fn();
	let change!: ReturnType<typeof useKeepEdits>["onOpenChange"];
	function Fields() {
		return (
			<div onFocusCapture={useRememberFields()}>
				<textarea defaultValue="Saved" />
				<input type="search" />
			</div>
		);
	}
	function Form() {
		const keep = useKeepEdits(onOpenChange);
		change = keep.onOpenChange;
		return (
			<EditsContext value={keep.edits}>
				<Fields />
			</EditsContext>
		);
	}
	await act(async () => root.render(<Form />));
	const close = (reason: string) => {
		onOpenChange.mockClear();
		const cancel = vi.fn();
		change(false, { reason, cancel });
		return { closed: onOpenChange.mock.calls.length > 0, cancel };
	};
	const search = container.querySelector("input")!;
	const text = container.querySelector("textarea")!;
	act(() => search.focus());
	search.value = "find";
	act(() => text.focus());
	expect(close("swipe").closed).toBe(true);
	act(() => search.focus());
	act(() => text.focus());
	text.value = "Changed";
	const swipe = close("swipe");
	expect(swipe.closed).toBe(false);
	expect(swipe.cancel).toHaveBeenCalledOnce();
	expect(close("outside-press").closed).toBe(false);
	expect(close("close-press").closed).toBe(true);
	await act(async () => root.unmount());
	container.remove();
});
