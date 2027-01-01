import type {
	SheetPhotoLocator,
	SheetSourceLocator,
} from "@tedix/api-contract/schemas/os-sheet-source";
import {
	photoAreaFits,
	SHEET_SOURCE_MAX_LINE,
	SHEET_SOURCE_MAX_PAGE,
	workbookSourceRange,
} from "@tedix/api-contract/utils/sheet-source";
import { cellLabel } from "../lib/sheet-grid";
import type { MenusContext } from "./sheet-menu-context";
import type { createSheetMenuPopover, MenuItem } from "./sheet-menu-popover";

function inputLocator(
	kind: string,
	value: string,
): SheetSourceLocator | undefined {
	if (kind === "image") {
		if (!/^\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*\d+$/.test(value)) return;
		const [x, y, width, height] = value.split(",").map(Number);
		const locator = {
			kind,
			x: x!,
			y: y!,
			width: width!,
			height: height!,
		} as const;
		if (photoAreaFits(locator)) return locator;
		return;
	}
	if (kind === "pdf") {
		const page = Number(value);
		if (Number.isInteger(page) && page >= 1 && page <= SHEET_SOURCE_MAX_PAGE)
			return { kind, page };
		return;
	}
	if (kind === "workbook") {
		const separator = value.lastIndexOf("!");
		if (separator < 1 || separator > 31) return;
		const range = value
			.slice(separator + 1)
			.trim()
			.toUpperCase();
		if (workbookSourceRange(range))
			return { kind, sheet: value.slice(0, separator), range };
		return;
	}
	const lines = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(value);
	if (!lines) return;
	const firstLine = Number(lines[1]);
	const lastLine = Number(lines[2] ?? lines[1]);
	if (
		firstLine >= 1 &&
		firstLine <= lastLine &&
		lastLine <= SHEET_SOURCE_MAX_LINE
	)
		return { kind: "text", firstLine, lastLine };
}

function linkedPhotoArea(value: string | null): SheetPhotoLocator | undefined {
	if (!value || value.length > 512) return;
	try {
		const locator = JSON.parse(value) as SheetPhotoLocator | null;
		if (locator?.kind === "image" && photoAreaFits(locator)) return locator;
	} catch {
		// The editable file link may be incomplete while it is being typed.
	}
}

function outputIdFromFileLink(value: string) {
	const url = URL.parse(value, "https://os.invalid");
	if (!url || !["http:", "https:"].includes(url.protocol)) return;
	const id =
		/^\/outputs\/([^/]+)\/?$/.exec(url.pathname)?.[1] ??
		(/^\/workspace\/[^/]+\/?$/.test(url.pathname)
			? /^output:(.+)$/.exec(url.searchParams.get("workpiece") ?? "")?.[1]
			: undefined);
	if (
		id &&
		/^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(
			id,
		)
	)
		return id;
}

export function sheetSourceMenu(
	ctx: MenusContext,
	popover: ReturnType<typeof createSheetMenuPopover>["popover"],
): MenuItem[] {
	const { anchor, focus } = ctx.state.selection;
	const { row, column } = focus;
	const sheet = ctx.sheet();
	const cell = sheet.rows[row]?.[column];
	const source = cell?.source;
	const items: MenuItem[] = [];
	if (source)
		items.push({
			label: "Open source",
			action: "open-source",
			run: () =>
				void ctx.bridge
					.call("sheet.openSource", source)
					.catch(() => ctx.note("This source could not be opened.", true)),
		});
	if (
		!ctx.editable() ||
		ctx.state.tabBounds ||
		anchor.row !== row ||
		anchor.column !== column
	)
		return items;

	const setSource = (next?: typeof source) => {
		const target = ctx.sheet();
		const current = target.rows[row]?.[column];
		if (
			!current ||
			target.id !== sheet.id ||
			(next && typeof current.value !== "number")
		) {
			ctx.note("Select a numeric cell to attach a source.", true);
			return;
		}
		ctx.edit(() => {
			const updated = { ...current };
			if (next) updated.source = next;
			else delete updated.source;
			target.rows[row]![column] = updated;
		});
	};
	if (typeof cell?.value === "number")
		items.push({
			label: source ? "Edit source…" : "Attach source…",
			action: "attach-source",
			run: () =>
				popover(
					ctx.q("#more"),
					`Source for ${cellLabel(focus)}`,
					"dialog",
					(panel, close) => {
						panel.classList.add("cell-source-form");
						const form = document.createElement("form");
						form.innerHTML = `
					<label>File link<input name="file" required maxlength="2048" placeholder="Paste the copied version link"></label>
					<label>File version<input name="version" type="number" min="1" step="1" required></label>
					<label>Format<select name="kind"><option value="pdf">PDF</option><option value="workbook">Excel workbook</option><option value="text">Text</option><option value="image">Photo</option></select></label>
					<label><span></span><input name="location" required maxlength="80"></label>
					<p role="alert" hidden></p>
					<div><button type="button">Cancel</button><button type="submit" class="primary">Save source</button></div>`;
						const file = form.querySelector<HTMLInputElement>('[name="file"]')!,
							version =
								form.querySelector<HTMLInputElement>('[name="version"]')!,
							kind = form.querySelector<HTMLSelectElement>("select")!,
							location =
								form.querySelector<HTMLInputElement>('[name="location"]')!,
							error = form.querySelector("p")!;
						const locator = source?.locator;
						file.value = source ? `/outputs/${source.outputId}` : "";
						version.value = source ? String(source.revision) : "";
						const options = {
							pdf: ["PDF page", "2"],
							workbook: ["Sheet and cell or range", "Prices!B12:C12"],
							text: ["Text lines", "5-8"],
							image: [
								"Photo area (left, top, width, height in %)",
								"20, 30, 50, 25",
							],
						} as const;
						const updateLabel = () => {
							const [label, example] =
								options[kind.value as keyof typeof options];
							form.querySelector("label span")!.textContent = label;
							location.placeholder = example;
							location.inputMode = kind.value === "pdf" ? "numeric" : "text";
						};
						const showLocator = (locator?: SheetSourceLocator) => {
							kind.value = locator?.kind ?? "pdf";
							updateLabel();
							switch (locator?.kind) {
								case "pdf":
									location.value = String(locator.page);
									break;
								case "workbook":
									location.value = `${locator.sheet}!${locator.range}`;
									break;
								case "text":
									location.value = `${locator.firstLine}-${locator.lastLine}`;
									break;
								case "image":
									location.value = [
										locator.x,
										locator.y,
										locator.width,
										locator.height,
									].join(", ");
									break;
							}
						};
						showLocator(locator);
						file.addEventListener("input", () => {
							const url = URL.parse(file.value.trim(), "https://os.invalid");
							const pinned = Number(url?.searchParams.get("sourceVersion"));
							version.value =
								Number.isSafeInteger(pinned) && pinned > 0
									? String(pinned)
									: "";
							const photo = linkedPhotoArea(
								url?.searchParams.get("sourceLocation") ?? null,
							);
							if (version.value && photo) showLocator(photo);
							else location.value = "";
						});
						kind.onchange = () => {
							location.value = "";
							updateLabel();
						};
						const finish = () => {
							close();
							ctx.table.focus({ preventScroll: true });
						};
						form.querySelector("button")!.onclick = finish;
						form.onsubmit = (event) => {
							event.preventDefault();
							const outputId = outputIdFromFileLink(file.value.trim());
							const revision = Number(version.value);
							const locator = inputLocator(kind.value, location.value.trim());
							if (
								!outputId ||
								!Number.isSafeInteger(revision) ||
								revision < 1 ||
								!locator
							) {
								error.textContent = !outputId
									? "Paste a link to a file in Tedix."
									: !locator
										? `Enter a location such as ${location.placeholder}.`
										: "Enter a positive file version.";
								error.hidden = false;
								return;
							}
							setSource({ outputId, revision, locator });
							finish();
						};
						panel.append(form);
					},
					{ form: true },
				),
		});
	if (source)
		items.push({
			label: "Remove source",
			action: "remove-source",
			run: () => setSource(),
		});
	return items;
}
