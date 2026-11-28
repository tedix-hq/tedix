import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
	Table,
	TableBody,
	TableCaption,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "./table";

describe("Kumo Table adapter", () => {
	it("labels the scroll region, defaults to the compact header, and forwards the row variant", () => {
		const html = renderToStaticMarkup(
			<Table scrollLabel="Workers">
				<TableCaption>Current workers</TableCaption>
				<TableHeader>
					<TableRow>
						<TableHead scope="col">Worker</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					<TableRow variant="selected">
						<TableCell>Researcher</TableCell>
					</TableRow>
				</TableBody>
			</Table>,
		);

		expect(html).toContain('aria-label="Workers"');
		expect(html).toContain('role="region"');
		expect(html).toContain('tabindex="0"');
		expect(html).not.toContain("scrollbar-gutter");
		expect(html).toContain('data-compact=""');
		expect(html).toContain('scope="col"');
		expect(html).toContain("Current workers");
		expect(html).toContain("bg-kumo-tint");
		expect(html).toContain("[--kumo-table-row-bg:var(--color-kumo-tint)]");
		expect(html).toContain("even:[--kumo-table-row-bg:var(--color-kumo-base)]");
		expect(html).toContain("Researcher");

		expect(
			renderToStaticMarkup(
				<Table>
					<TableHeader variant="default">
						<TableRow>
							<TableHead scope="col">Worker</TableHead>
						</TableRow>
					</TableHeader>
				</Table>,
			),
		).not.toContain('data-compact=""');
	});

	it("scrolls focused cells cleanly into view when a table overflows horizontally", async () => {
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host);
		await act(async () =>
			root.render(
				<Table scrollLabel="All work">
					<TableHeader>
						<TableRow>
							<TableHead scope="col" sticky="left">
								Title
							</TableHead>
							<TableHead scope="col">Project</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						<TableRow>
							<TableCell sticky="left">
								<a href="/work/items/1">Item 1</a>
							</TableCell>
							<TableCell>
								<a href="/work/projects/1">Project 1</a>
							</TableCell>
						</TableRow>
					</TableBody>
				</Table>,
			),
		);

		const container = host.querySelector<HTMLDivElement>(
			'[data-slot="table-container"]',
		)!;
		const projectLink = host.querySelector<HTMLAnchorElement>(
			'a[href="/work/projects/1"]',
		)!;

		Object.defineProperty(container, "clientWidth", { value: 720 });
		Object.defineProperty(container, "scrollWidth", { value: 960 });
		container.scrollLeft = 0;
		container.getBoundingClientRect = () => new DOMRect(0, 0, 720, 200);
		projectLink.getBoundingClientRect = () => new DOMRect(690, 40, 70, 20);

		await act(async () => {
			projectLink.focus();
		});

		expect(container.scrollLeft).toBe(48);

		await act(async () => root.unmount());
		host.remove();
	});
});
