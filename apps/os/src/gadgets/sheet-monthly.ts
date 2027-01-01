import type {
	MonthlyFiles,
	MonthlyPreview,
	MonthlyRequest,
	MonthlySave,
} from "../lib/app-runtime-monthly-sheets";
import { monthlySheetMonths as monthNames } from "../lib/monthly-sheet-months";
import type { MenusContext } from "./sheet-menu-context";

export const SHEET_MONTHLY_CSS = `
.sheet-monthly{width:min(580px,calc(100% - 24px));max-height:calc(100% - 24px);padding:16px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--fg);overflow-wrap:anywhere}
.sheet-monthly::backdrop{background:rgb(0 0 0 / .3)}
.sheet-monthly h2,.sheet-monthly p{margin:0 0 8px}
.sheet-monthly h2{font-size:16px}
.sheet-monthly fieldset{display:grid;gap:8px;min-width:0;margin:0;padding:0;border:0}
.sheet-monthly label.field{display:grid;gap:4px;min-width:0}
.sheet-monthly .monthly-files{max-height:180px;overflow:auto;border:1px solid var(--line);border-radius:6px}
.sheet-monthly .monthly-file{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:8px;padding:4px 8px}
.sheet-monthly .monthly-file+.monthly-file{border-top:1px solid var(--line)}
.sheet-monthly label:has(input[type=checkbox]){display:flex;align-items:center;gap:6px;min-height:36px}
.sheet-monthly select,.sheet-monthly button,.sheet-monthly input:not([type=checkbox]){min-height:36px;max-width:100%;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg)}
.sheet-monthly footer{position:sticky;bottom:-16px;background:var(--surface);display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;padding:8px 0 12px}
.sheet-monthly button{cursor:pointer}
.sheet-monthly button[data-primary]:not(:disabled){background:var(--primary);color:var(--on-primary)}
.sheet-monthly button:disabled{opacity:.55}
.sheet-monthly [role=alert]{color:var(--danger)}
.sheet-monthly ul{margin:0 0 8px;padding-inline-start:20px}
.sheet-monthly li{padding:4px 0}
.sheet-year-copy details{padding:6px 0}
.sheet-year-copy details label{margin:6px 0}
.sheet-year-copy summary{cursor:pointer;padding:6px 0}
.sheet-year-copy h3{margin:8px 0 0}
@media(pointer:coarse){.sheet-monthly select,.sheet-monthly button,.sheet-monthly label:has(input[type=checkbox]){min-height:44px}}
`;

function monthFromTitle(title: string): string {
	const iso = /\b\d{4}[-_. ](0[1-9]|1[0-2])\b/.exec(title);
	if (iso) return String(Number(iso[1]));
	const words: string[] = title.toLowerCase().match(/[a-z]+/g) ?? [];
	const index = monthNames.findIndex((name) => {
		const lower = name.toLowerCase();
		return words.includes(lower) || words.includes(lower.slice(0, 3));
	});
	return index < 0 ? "" : String(index + 1);
}

export function openMonthlySheets(ctx: MenusContext) {
	const dialog = document.createElement("dialog");
	dialog.className = "sheet-monthly";
	dialog.setAttribute("aria-labelledby", "monthly-title");
	dialog.innerHTML = `
		<h2 id="monthly-title">Gather monthly sheets</h2>
		<p data-intro>Choose Sheet files in this workspace. Tedix reads saved values from the active tab in each file.</p>
		<form>
			<fieldset disabled>
				<div class="monthly-files" role="group" aria-label="Monthly files"></div>
				<label class="field">Common range<input name="range" placeholder="A1:D2" maxlength="40" required></label>
				<label><input name="headers" type="checkbox" checked>First row of the range contains column headers</label>
				<label class="field">Save to<select name="destination"><option value="">A new Sheet</option></select></label>
				<label class="field"><span>New Sheet name</span><input name="title" value="Annual table" maxlength="120" required></label>
			</fieldset>
			<p role="alert" hidden></p>
			<section role="status" aria-live="polite"><p>Loading Sheets…</p></section>
			<footer>
				<button type="button" data-cancel>Cancel</button>
				<button type="button" data-back hidden>Edit selection</button>
				<button type="submit" data-primary disabled>Preview rows</button>
				<button type="button" data-save data-primary disabled hidden>Save annual table</button>
				<button type="button" data-open data-primary hidden>Open Sheet</button>
			</footer>
		</form>`;
	const form = dialog.querySelector("form")!;
	const intro = dialog.querySelector<HTMLElement>("[data-intro]")!;
	const fields = dialog.querySelector("fieldset")!;
	const picker = dialog.querySelector<HTMLElement>(".monthly-files")!;
	const status = dialog.querySelector<HTMLElement>("[role=status]")!;
	const alert = dialog.querySelector<HTMLElement>("[role=alert]")!;
	const field = <T extends HTMLInputElement | HTMLSelectElement>(
		name: string,
	) => form.elements.namedItem(name) as T;
	const title = field<HTMLInputElement>("title");
	const dest = field<HTMLSelectElement>("destination");
	const previewButton =
		form.querySelector<HTMLButtonElement>('[type="submit"]')!;
	const back = form.querySelector<HTMLButtonElement>("[data-back]")!;
	const saveButton = form.querySelector<HTMLButtonElement>("[data-save]")!;
	const openButton = form.querySelector<HTMLButtonElement>("[data-open]")!;
	const cancel = form.querySelector<HTMLButtonElement>("[data-cancel]")!;
	const choices: Array<{
		id: string;
		check: HTMLInputElement;
		month: HTMLSelectElement;
	}> = [];
	let latest:
		| { request: MonthlyRequest; result: MonthlyPreview; saveId: string }
		| undefined;

	const notice = (message: string) => {
		alert.textContent = message;
		alert.hidden = !message;
	};
	const paragraph = (message: string) => {
		const p = document.createElement("p");
		p.textContent = message;
		status.append(p);
	};
	const fail = (error: unknown, fallback: string) => {
		const details = error instanceof Error ? error.message : "";
		notice(details && !/^[a-z_]+$/.test(details) ? details : fallback);
	};
	const updateForm = () => {
		const selected = choices.filter(({ check }) => check.checked);
		const ids = new Set(selected.map(({ id }) => id));
		for (const option of dest.options) option.disabled = ids.has(option.value);
		if (ids.has(dest.value)) dest.value = "";
		title.labels![0]!.querySelector("span")!.textContent = dest.value
			? "New tab name"
			: "New Sheet name";
		previewButton.disabled = selected.length < 2;
		saveButton.disabled = saveButton.hidden = true;
		saveButton.textContent = "Save annual table";
		status.replaceChildren();
		notice("");
		latest = undefined;
	};
	const setBusy = (busy: boolean) => {
		fields.disabled =
			previewButton.disabled =
			back.disabled =
			cancel.disabled =
				busy;
		saveButton.disabled = busy || !latest?.result.canSave;
	};
	form.oninput = updateForm;
	back.onclick = () => {
		intro.hidden = fields.hidden = previewButton.hidden = false;
		back.hidden = true;
		updateForm();
		previewButton.focus();
	};
	cancel.onclick = () => dialog.close();
	dialog.oncancel = (event) => {
		if (cancel.disabled) event.preventDefault();
	};
	dialog.onclose = () => {
		dialog.remove();
		ctx.q("#more").focus({ preventScroll: true });
	};

	form.onsubmit = async (event) => {
		event.preventDefault();
		const sources = choices
			.filter(({ check }) => check.checked)
			.map(({ id, month }) => ({
				id,
				month: Number(month.value),
			}));
		if (!title.value.trim()) {
			notice("Enter a name for the annual table.");
			return;
		}
		if (
			sources.length < 2 ||
			sources.length > 24 ||
			sources.some(({ month }) => !month)
		) {
			notice("Choose 2–24 files and assign a month to each one.");
			return;
		}
		const request = {
			sources,
			range: field<HTMLInputElement>("range").value,
			hasHeaders: field<HTMLInputElement>("headers").checked,
			destination: dest.value || null,
			title: title.value.trim(),
		};
		latest = undefined;
		notice("");
		setBusy(true);
		status.replaceChildren();
		paragraph("Checking the selected ranges…");
		try {
			const result = await ctx.bridge.call<MonthlyPreview>(
				"sheet.monthly.preview",
				request,
			);
			latest = { request, result, saveId: crypto.randomUUID() };
			status.replaceChildren();
			paragraph(
				`${result.count} data rows across ${result.files.length} files.`,
			);
			paragraph(
				result.missing.length
					? `Missing months: ${result.missing.map((month) => monthNames[month - 1]).join(", ")}.`
					: "All 12 months are present.",
			);
			if (result.columns.length)
				paragraph(`Columns: Month, ${result.columns.join(", ")}.`);
			const list = document.createElement("ul");
			for (const file of result.files) {
				const item = document.createElement("li");
				item.textContent = [
					monthNames[file.month - 1],
					file.title,
					file.tab,
					`${file.count} ${file.count === 1 ? "row" : "rows"}`,
					...file.problems,
				]
					.filter(Boolean)
					.join(" · ");
				list.append(item);
			}
			status.append(list);
			saveButton.textContent = result.missing.length
				? "Save available months"
				: "Save annual table";
			intro.hidden = fields.hidden = previewButton.hidden = true;
			back.hidden = saveButton.hidden = false;
			dialog.scrollTop = 0;
		} catch (error) {
			status.replaceChildren();
			fail(error, "The ranges could not be checked. Try previewing again.");
		} finally {
			setBusy(false);
			if (latest) back.focus({ preventScroll: true });
		}
	};

	saveButton.onclick = async () => {
		if (!latest?.result.canSave) return;
		const { request, result, saveId } = latest;
		notice("");
		setBusy(true);
		try {
			const saved = await ctx.bridge.call<MonthlySave>("sheet.monthly.save", {
				request,
				saveId,
				revisions: result.revisions,
			});
			status.replaceChildren();
			paragraph(`Saved ${result.count} data rows in “${saved.tab}”.`);
			back.hidden = saveButton.hidden = true;
			openButton.hidden = false;
			cancel.textContent = "Done";
			openButton.onclick = () =>
				void ctx.bridge
					.call("app.openLink", { url: saved.url })
					.catch(() => notice("Open the saved Sheet from workspace files."));
			openButton.focus();
			cancel.disabled = false;
			latest = undefined;
		} catch (error) {
			fail(error, "Could not save the table. Try again.");
			setBusy(false);
		}
	};
	ctx.root.append(dialog);
	dialog.showModal();
	void ctx.bridge.call<MonthlyFiles>("sheet.monthly.list").then(
		(files) => {
			if (!dialog.open) return;
			for (const { id, title } of files) {
				const row = document.createElement("div");
				row.className = "monthly-file";
				const label = document.createElement("label");
				const check = document.createElement("input");
				check.type = "checkbox";
				label.append(check, document.createTextNode(title));
				const month = document.createElement("select");
				month.setAttribute("aria-label", `Month for ${title}`);
				month.append(new Option("Assign month", ""));
				monthNames.forEach((name, index) =>
					month.append(new Option(name, String(index + 1))),
				);
				month.value = monthFromTitle(title);
				month.hidden = true;
				check.onchange = () => {
					month.hidden = !check.checked;
				};
				row.append(label, month);
				picker.append(row);
				choices.push({ id, check, month });
				dest.append(new Option(title, id));
			}
			status.replaceChildren();
			if (files.length < 2)
				paragraph("This workspace needs at least two Sheet files.");
			fields.disabled = files.length < 2;
		},
		() => {
			status.replaceChildren();
			notice(
				"Could not load the workspace’s Sheets. Close this dialog and try again.",
			);
		},
	);
}
