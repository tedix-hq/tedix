import {
	DotsThree,
	MagnifyingGlass,
	ShareNetwork,
} from "@phosphor-icons/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "./dropdown-menu";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./select";
import { Toolbar } from "./toolbar";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];

function render(node: React.ReactNode) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(node);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

async function keyDown(target: HTMLElement, key: string) {
	await act(async () => {
		target.dispatchEvent(
			new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
		);
		await Promise.resolve();
	});
}

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

describe("Kumo Toolbar adapter", () => {
	it("applies consistent sm sizing and roving-tabindex navigation across buttons and menu triggers", async () => {
		const onShare = vi.fn();
		const container = render(
			<Toolbar aria-label="Workspace controls" size="sm">
				<Toolbar.Button>Update available</Toolbar.Button>
				<Toolbar.Button
					aria-label="Share"
					icon={<ShareNetwork size={16} />}
					onClick={onShare}
					title="Share workspace"
				/>
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Toolbar.Button
								aria-label="Workspace actions"
								icon={<DotsThree size={16} weight="bold" />}
							/>
						}
					/>
					<DropdownMenuContent>
						<DropdownMenuItem>Edit workspace</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</Toolbar>,
		);

		const toolbar = container.querySelector('[role="toolbar"]');
		expect(toolbar?.getAttribute("data-kumo-component")).toBe("Toolbar");

		const buttons = Array.from(
			container.querySelectorAll<HTMLButtonElement>("button"),
		);
		expect(buttons).toHaveLength(3);
		const updateButton = buttons[0];
		const shareButton = buttons[1];
		const menuButton = buttons[2];
		if (!updateButton || !shareButton || !menuButton) {
			throw new Error("expected 3 toolbar buttons");
		}

		expect(updateButton.className).toContain("!h-8");
		expect(shareButton.className).toContain("!size-8");
		expect(menuButton.className).toContain("!size-8");
		expect(shareButton.className).toContain("max-sm:min-h-11");
		expect(shareButton.getAttribute("title")).toBeNull();

		// Roving tabindex: one active stop at a time, ArrowRight/ArrowLeft move focus.
		expect(updateButton.tabIndex).toBe(0);
		expect(shareButton.tabIndex).toBe(-1);
		expect(menuButton.tabIndex).toBe(-1);

		await act(async () => {
			updateButton.focus();
			await Promise.resolve();
		});
		await keyDown(updateButton, "ArrowRight");
		expect(document.activeElement).toBe(shareButton);
		expect(shareButton.tabIndex).toBe(0);
		expect(updateButton.tabIndex).toBe(-1);

		await keyDown(shareButton, "ArrowRight");
		expect(document.activeElement).toBe(menuButton);
		expect(menuButton.tabIndex).toBe(0);

		await keyDown(menuButton, "ArrowLeft");
		expect(document.activeElement).toBe(shareButton);
	});

	it("supports Toolbar.InputGroup with Addon and Input for filter toolbars", async () => {
		const container = render(
			<Toolbar aria-label="Filter items" size="sm">
				<Toolbar.InputGroup aria-label="Search items">
					<Toolbar.InputGroup.Addon>
						<MagnifyingGlass size={14} />
					</Toolbar.InputGroup.Addon>
					<Toolbar.InputGroup.Input placeholder="Search..." />
				</Toolbar.InputGroup>
				<Toolbar.Button>Filters</Toolbar.Button>
			</Toolbar>,
		);

		const input = container.querySelector<HTMLInputElement>("input");
		const button = container.querySelector<HTMLButtonElement>("button");
		if (!input || !button) {
			throw new Error("expected toolbar input and button");
		}
		expect(button.className).toContain("!h-8");

		await act(async () => {
			input.focus();
			await Promise.resolve();
		});
		await keyDown(input, "ArrowRight");
		expect(document.activeElement).toBe(button);
	});

	it("supports roving tabindex across Toolbar.InputGroup and SelectTrigger variant='toolbar'", async () => {
		const container = render(
			<Toolbar aria-label="Filter projects" size="sm">
				<Toolbar.InputGroup aria-label="Search projects">
					<Toolbar.InputGroup.Addon>
						<MagnifyingGlass size={14} />
					</Toolbar.InputGroup.Addon>
					<Toolbar.InputGroup.Input
						type="search"
						aria-label="Search projects"
						placeholder="Search projects"
					/>
				</Toolbar.InputGroup>
				<Select value="all">
					<SelectTrigger variant="toolbar" aria-label="Section">
						<SelectValue>All sections</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="all">All sections</SelectItem>
						<SelectItem value="active">Active</SelectItem>
					</SelectContent>
				</Select>
			</Toolbar>,
		);

		const input = container.querySelector<HTMLInputElement>(
			'input[type="search"]',
		);
		const selectTrigger = container.querySelector<HTMLButtonElement>(
			'[role="combobox"][aria-label="Section"]',
		);
		if (!input || !selectTrigger) {
			throw new Error("expected toolbar search input and select trigger");
		}
		expect(selectTrigger.className).toContain("!h-8");

		await act(async () => {
			input.focus();
			await Promise.resolve();
		});
		await keyDown(input, "ArrowRight");
		expect(document.activeElement).toBe(selectTrigger);

		await keyDown(selectTrigger, "ArrowLeft");
		expect(document.activeElement).toBe(input);
	});
});
