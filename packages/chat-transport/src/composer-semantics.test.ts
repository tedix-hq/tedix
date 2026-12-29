import { expect, test, vi } from "vite-plus/test";
import {
	observeScrollResize,
	scrollToLatest,
	shouldFollowAfterScroll,
} from "./composer-semantics";

test("late card layout follows a pinned transcript and preserves a reader's upward scroll", () => {
	let resizeContent = () => {};
	const content = {} as Element;
	const viewport = {
		children: [content],
		scrollHeight: 1000,
		clientHeight: 400,
		top: 0,
		get scrollTop() {
			return this.top;
		},
		set scrollTop(top: number) {
			this.top = Math.min(top, this.scrollHeight - this.clientHeight);
		},
	};
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(private callback: () => void) {}
			observe(target: Element) {
				if (target === content) resizeContent = this.callback;
			}
			disconnect() {}
		},
	);
	vi.stubGlobal(
		"MutationObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	let following = true;
	const position = { current: 0 };
	const element = viewport as unknown as HTMLElement;
	const stop = observeScrollResize(element, () => following, position);
	try {
		scrollToLatest(element, position);
		viewport.scrollHeight = 1400;
		// A queued programmatic scroll arrives before the resize callback.
		following = shouldFollowAfterScroll(viewport, following, position.current);
		expect(following).toBe(true);
		resizeContent();
		expect(viewport.scrollTop).toBe(1000);

		viewport.scrollHeight = 1200;
		viewport.scrollTop = viewport.scrollTop;
		expect(shouldFollowAfterScroll(viewport, following, position.current)).toBe(
			true,
		);
		resizeContent();

		viewport.scrollTop = 650;
		following = shouldFollowAfterScroll(viewport, following, position.current);
		expect(following).toBe(false);
		viewport.scrollHeight = 1600;
		resizeContent();
		expect(viewport.scrollTop).toBe(650);
	} finally {
		stop();
		vi.unstubAllGlobals();
	}
});
