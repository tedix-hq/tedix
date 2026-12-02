import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@/components/kumo/link", () => ({
	Link: ({
		variant: _variant,
		...props
	}: React.ComponentProps<"a"> & { variant?: string }) => <a {...props} />,
}));

vi.mock("@/components/kumo/button", () => ({
	Button: ({
		size: _size,
		variant: _variant,
		...props
	}: React.ComponentProps<"button"> & { size?: string; variant?: string }) => (
		<button {...props} />
	),
}));

import { SettingsSectionNavigation } from "./settings-section-navigation";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
const items = [
	["Details", "settings-details"],
	["Access", "settings-access"],
] as const;

type ObserverRecord = {
	callback: IntersectionObserverCallback;
	options?: IntersectionObserverInit;
	observed: Element[];
};

function mockIntersectionObserver() {
	const records: ObserverRecord[] = [];
	const Original = globalThis.IntersectionObserver;

	class MockIntersectionObserver implements IntersectionObserver {
		readonly root: Element | Document | null;
		readonly rootMargin: string;
		readonly scrollMargin = "";
		readonly thresholds: ReadonlyArray<number> = [0];
		private readonly record: ObserverRecord;

		constructor(
			callback: IntersectionObserverCallback,
			options?: IntersectionObserverInit,
		) {
			this.root = options?.root ?? null;
			this.rootMargin = options?.rootMargin ?? "";
			this.record = { callback, options, observed: [] };
			records.push(this.record);
		}

		observe(target: Element) {
			this.record.observed.push(target);
		}

		unobserve() {}
		disconnect() {}
		takeRecords(): IntersectionObserverEntry[] {
			return [];
		}
	}

	globalThis.IntersectionObserver =
		MockIntersectionObserver as unknown as typeof IntersectionObserver;
	cleanups.push(() => {
		globalThis.IntersectionObserver = Original;
	});
	return records;
}

afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	window.history.replaceState(null, "", window.location.pathname);
});

function renderNavigation() {
	const page = document.createElement("div");
	page.dataset.slot = "page";
	document.body.appendChild(page);
	const root = createRoot(page);
	act(() => {
		root.render(
			<>
				<SettingsSectionNavigation
					ariaLabel="Test settings sections"
					items={items}
				/>
				<div id="settings-details" />
				<div id="settings-access" />
			</>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		page.remove();
	});
	return page;
}

describe("SettingsSectionNavigation", () => {
	it("renders phone links and Kumo TableOfContents items with one active section each", () => {
		mockIntersectionObserver();
		window.history.replaceState(null, "", "#settings-access");
		const page = renderNavigation();
		const navigation = page.querySelector("nav");
		const phoneLinks = Array.from(
			page.querySelectorAll<HTMLAnchorElement>("a[data-section-target]"),
		);
		const tocItems = Array.from(
			page.querySelectorAll<HTMLAnchorElement>(
				'[data-kumo-component="TableOfContents"][data-kumo-part="item"]',
			),
		);

		expect(navigation?.getAttribute("aria-label")).toBe(
			"Test settings sections",
		);
		expect(phoneLinks.map((link) => link.getAttribute("href"))).toEqual([
			"#settings-details",
			"#settings-access",
		]);
		expect(tocItems.map((link) => link.getAttribute("href"))).toEqual([
			"#settings-details",
			"#settings-access",
		]);
		expect(phoneLinks[0]?.hasAttribute("aria-current")).toBe(false);
		expect(phoneLinks[1]?.getAttribute("aria-current")).toBe("location");
		expect(tocItems[0]?.hasAttribute("aria-current")).toBe(false);
		expect(tocItems[1]?.getAttribute("aria-current")).toBe("true");
	});

	it("tracks hash changes via Kumo useTableOfContentsActiveId", () => {
		mockIntersectionObserver();
		const page = renderNavigation();
		const phoneLinks = Array.from(
			page.querySelectorAll<HTMLAnchorElement>("a[data-section-target]"),
		);
		const tocItems = Array.from(
			page.querySelectorAll<HTMLAnchorElement>(
				'[data-kumo-component="TableOfContents"][data-kumo-part="item"]',
			),
		);

		expect(phoneLinks[0]?.getAttribute("aria-current")).toBe("location");
		expect(tocItems[0]?.getAttribute("aria-current")).toBe("true");

		act(() => {
			window.history.replaceState(null, "", "#settings-access");
			window.dispatchEvent(new HashChangeEvent("hashchange"));
		});

		expect(phoneLinks[0]?.hasAttribute("aria-current")).toBe(false);
		expect(phoneLinks[1]?.getAttribute("aria-current")).toBe("location");
		expect(tocItems[0]?.hasAttribute("aria-current")).toBe(false);
		expect(tocItems[1]?.getAttribute("aria-current")).toBe("true");
	});

	it("observes sections against the nearest Page scroll root and updates active state", () => {
		const observers = mockIntersectionObserver();
		const page = renderNavigation();
		const accessSection = page.querySelector("#settings-access")!;
		const pageObserver = observers.find(
			(record) => record.options?.root === page,
		);
		expect(pageObserver).toBeDefined();
		expect(pageObserver?.options?.rootMargin).toBe("-40px 0px 0px 0px");

		act(() => {
			pageObserver!.callback(
				[
					{
						target: accessSection,
						isIntersecting: true,
					} as IntersectionObserverEntry,
				],
				{} as IntersectionObserver,
			);
		});

		const phoneLinks = Array.from(
			page.querySelectorAll<HTMLAnchorElement>("a[data-section-target]"),
		);
		const tocItems = Array.from(
			page.querySelectorAll<HTMLAnchorElement>(
				'[data-kumo-component="TableOfContents"][data-kumo-part="item"]',
			),
		);
		expect(phoneLinks[1]?.getAttribute("aria-current")).toBe("location");
		expect(tocItems[1]?.getAttribute("aria-current")).toBe("true");
	});

	it("pins the clicked section active from either rail", () => {
		mockIntersectionObserver();
		const page = renderNavigation();
		const phoneLinks = Array.from(
			page.querySelectorAll<HTMLAnchorElement>("a[data-section-target]"),
		);
		const tocItems = Array.from(
			page.querySelectorAll<HTMLAnchorElement>(
				'[data-kumo-component="TableOfContents"][data-kumo-part="item"]',
			),
		);

		act(() => {
			tocItems[1]!.click();
		});
		expect(phoneLinks[1]?.getAttribute("aria-current")).toBe("location");
		expect(tocItems[1]?.getAttribute("aria-current")).toBe("true");

		act(() => {
			phoneLinks[0]!.click();
		});
		expect(phoneLinks[0]?.getAttribute("aria-current")).toBe("location");
		expect(tocItems[0]?.getAttribute("aria-current")).toBe("true");
	});

	it("aligns the Page scroll root to the initial hash and keeps it aligned after delayed content mounts", async () => {
		mockIntersectionObserver();
		window.history.replaceState(null, "", "#settings-access");
		// Drain happy-dom's async hashchange timer from replaceState before mount.
		await (
			window as { happyDOM?: { waitUntilComplete(): Promise<void> } }
		).happyDOM?.waitUntilComplete();
		const page = document.createElement("div");
		page.dataset.slot = "page";
		document.body.appendChild(page);
		let sectionOffset = 420;
		page.getBoundingClientRect = () => new DOMRect(0, 100, 375, 560);
		const root = createRoot(page);
		act(() => {
			root.render(
				<>
					<SettingsSectionNavigation
						ariaLabel="Test settings sections"
						items={items}
					/>
					<div id="settings-details" />
					<div id="settings-access" style={{ scrollMarginTop: "96px" }} />
				</>,
			);
		});
		cleanups.push(() => {
			act(() => root.unmount());
			page.remove();
		});
		const access = page.querySelector<HTMLElement>("#settings-access")!;
		access.getBoundingClientRect = () =>
			new DOMRect(0, 100 + sectionOffset - page.scrollTop, 375, 200);

		act(() => {
			window.dispatchEvent(new HashChangeEvent("hashchange"));
		});
		expect(page.scrollTop).toBe(324);

		// Simulate a delayed lazy chunk expanding above the target.
		sectionOffset = 680;
		const details = page.querySelector<HTMLElement>("#settings-details")!;
		await act(async () => {
			details.appendChild(document.createElement("div"));
			await Promise.resolve();
		});
		expect(page.scrollTop).toBe(584);

		// User interaction cancels restoration so late DOM updates do not pull back.
		page.dispatchEvent(new Event("touchstart"));
		page.scrollTop = 0;
		act(() => {
			page.dispatchEvent(new Event("scroll"));
		});
		sectionOffset = 820;
		await act(async () => {
			details.appendChild(document.createElement("div"));
			await Promise.resolve();
		});
		expect(page.scrollTop).toBe(0);
		expect(
			page
				.querySelector('a[data-section-target="settings-details"]')
				?.getAttribute("aria-current"),
		).toBe("location");
	});
});
