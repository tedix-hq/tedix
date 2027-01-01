import type {
	SheetYearCopyPlan,
	SheetYearCopyPreview,
} from "@tedix/api-contract/schemas/os-sheet-year-copy";
import type { MenusContext } from "./sheet-menu-context";

const reviewHeadings = {
	filter: "Saved filters",
	link: "External links",
	reference: "References to check",
	date: "Date exceptions",
} as const;

export function openSheetYearCopy(ctx: MenusContext) {
	const workbook = ctx.state.draft?.workbook;
	const source = ctx.state.loaded?.output;
	if (!workbook || !source) return;
	const dialog = document.createElement("dialog");
	dialog.className = "sheet-monthly sheet-year-copy";
	dialog.setAttribute("aria-labelledby", "year-copy-title");
	dialog.innerHTML = `
		<h2 id="year-copy-title">Copy into a new year</h2>
		<p data-intro>The copy uses the last saved version of every tab. Your original stays unchanged. Save any pending edits first if you want them in the copy.</p>
		<form>
			<fieldset>
				<label class="field">New workbook name<input name="title" maxlength="120" required></label>
				<label class="field">Old year<input name="fromYear" type="number" min="1900" max="9997" required></label>
				<label class="field">New year<input name="toYear" type="number" min="1901" max="9998" required></label>
				<label class="field">Date alignment<select name="alignment" required>
					<option value="">Choose date alignment</option>
					<option value="date">Same month and day</option>
					<option value="weekday">Same weekday (move by whole weeks)</option>
				</select></label>
				<p>Only dates entered for the old year move. Same month and day uses February 28 when there is no leap day. Same weekday uses the whole-week shift closest to New Year’s Day; some dates may land outside the new year. Formulas stay in place.</p>
				<label class="field">External links<select name="links" required>
					<option value="">Choose what to do with links</option>
					<option value="keep">Keep links</option>
					<option value="remove">Turn off external links; keep cell text and formulas</option>
				</select></label>
				<label class="field">Saved calendar filters<select name="calendarFilters">
					<option value="keep">Keep filters and show them in the review</option>
					<option value="remove">Clear calendar criteria; keep other filters</option>
				</select></label>
				<h3>Inputs and balances by tab</h3>
				<p>Leave fields blank to keep existing inputs. To clear entries, give cell ranges without their headings. To carry a balance, give a closing cell and an opening cell (for example C12=B2 or Summary!C12=B2); the saved amount becomes a fixed opening value.</p>
				<div data-tabs></div>
			</fieldset>
			<p role="alert" hidden></p>
			<section data-review hidden></section>
			<footer>
				<button type="button" data-cancel>Cancel</button>
				<button type="button" data-back hidden>Edit choices</button>
				<button type="submit" data-primary>Preview copy</button>
				<button type="button" data-save data-primary hidden>Create copy</button>
				<button type="button" data-open data-primary hidden>Open new workbook</button>
			</footer>
		</form>`;
	const form = dialog.querySelector("form")!;
	const fields = form.querySelector("fieldset")!;
	const intro = dialog.querySelector<HTMLElement>("[data-intro]")!;
	const tabs = form.querySelector<HTMLElement>("[data-tabs]")!;
	const alert = form.querySelector<HTMLElement>("[role=alert]")!;
	const review = form.querySelector<HTMLElement>("[data-review]")!;
	const field = (name: string) =>
		form.elements.namedItem(name) as HTMLInputElement;
	const previewButton =
		form.querySelector<HTMLButtonElement>('[type="submit"]')!;
	const cancel = form.querySelector<HTMLButtonElement>("[data-cancel]")!;
	const back = form.querySelector<HTMLButtonElement>("[data-back]")!;
	const save = form.querySelector<HTMLButtonElement>("[data-save]")!;
	const open = form.querySelector<HTMLButtonElement>("[data-open]")!;
	const title = field("title");
	const fromYear = field("fromYear");
	const toYear = field("toYear");
	const sourceTitle = source.title;
	const yearInTitle = /\b(?:19|20)\d{2}\b/.exec(sourceTitle);
	const inferredYear = yearInTitle
		? Number(yearInTitle[0])
		: new Date().getFullYear() - 1;
	fromYear.value = String(inferredYear);
	toYear.value = String(inferredYear + 1);
	let customTitle = false;
	let latest:
		| {
				plan: SheetYearCopyPlan;
				revisionId: string;
				title: string;
				saveId: string;
		  }
		| undefined;

	function nameCopy() {
		if (customTitle) return;
		const base = yearInTitle
			? sourceTitle.replace(yearInTitle[0], "").trim()
			: sourceTitle;
		title.value = `${base.slice(0, 115).trimEnd()} ${toYear.value}`.trim();
	}
	nameCopy();
	title.oninput = () => {
		customTitle = true;
	};
	toYear.oninput = nameCopy;

	const inputs = workbook.sheets
		.filter((sheet) => !sheet.pivot)
		.map((sheet) => {
			const group = document.createElement("details");
			group.open = sheet.id === workbook.activeSheetId;
			const summary = document.createElement("summary");
			summary.textContent = `${sheet.name}${sheet.hidden ? " (hidden tab)" : ""}`;
			group.append(summary);
			const input = (labelText: string, placeholder: string) => {
				const label = document.createElement("label");
				label.className = "field";
				label.textContent = `${labelText} · ${sheet.name}`;
				const control = document.createElement("input");
				control.maxLength = 2_000;
				control.placeholder = placeholder;
				control.autocomplete = "off";
				label.append(control);
				group.append(label);
				return control;
			};
			const clear = input("Clear inputs", "B2:B30, D2");
			const balances = input("Carry balances", "C12=B2");
			tabs.append(group);
			return { id: sheet.id, clear, balances };
		});
	const notice = (message = "") => {
		alert.textContent = message;
		alert.hidden = !message;
	};
	const describeError = (error: unknown) =>
		error instanceof Error && error.message !== "not_permitted"
			? error.message
			: "You don’t have access to copy this Sheet in this workspace.";
	const busy = (value: boolean) => {
		for (const control of [fields, previewButton, cancel, back, save])
			control.disabled = value;
	};
	const paragraph = (message: string) => {
		const p = document.createElement("p");
		p.textContent = message;
		review.append(p);
	};
	back.onclick = () => {
		latest = undefined;
		intro.hidden = fields.hidden = previewButton.hidden = false;
		review.hidden = back.hidden = save.hidden = true;
		notice();
		dialog.scrollTop = 0;
		title.focus({ preventScroll: true });
	};
	form.onsubmit = async (event) => {
		event.preventDefault();
		if (fields.hidden) return;
		if (toYear.valueAsNumber <= fromYear.valueAsNumber) {
			notice("The new year must be later than the old year.");
			return;
		}
		const plan: SheetYearCopyPlan = {
			fromYear: fromYear.valueAsNumber,
			toYear: toYear.valueAsNumber,
			alignment: field("alignment").value as SheetYearCopyPlan["alignment"],
			links: field("links").value as SheetYearCopyPlan["links"],
			calendarFilters: field("calendarFilters")
				.value as SheetYearCopyPlan["calendarFilters"],
			tabs: inputs
				.map(({ id, clear, balances }) => ({
					id,
					clear: clear.value.trim(),
					balances: balances.value.trim(),
				}))
				.filter(({ clear, balances }) => clear || balances),
		};
		if (!title.value.trim()) {
			notice("Enter a name for the new workbook.");
			title.focus();
			return;
		}
		busy(true);
		notice();
		try {
			const result = await ctx.bridge.call<SheetYearCopyPreview>(
				"sheet.yearCopy.preview",
				plan,
			);
			latest = {
				plan,
				revisionId: result.revisionId,
				title: title.value.trim(),
				saveId: crypto.randomUUID(),
			};
			intro.hidden = fields.hidden = previewButton.hidden = true;
			review.hidden = back.hidden = save.hidden = false;
			review.replaceChildren();
			const heading = document.createElement("h3");
			heading.textContent = `Review ${latest.title}`;
			review.append(heading);
			paragraph(
				`${result.cleared} inputs cleared · ${result.datesMoved} dates moved · ${result.balances.length} balances carried`,
			);
			for (const balance of result.balances)
				paragraph(`${balance.from} → ${balance.to}: ${balance.amount}`);
			paragraph(
				"Check each item below. Anything marked Keep stays as shown. Formulas and other references can be edited in the copy.",
			);
			for (const [kind, label] of Object.entries(reviewHeadings)) {
				const items = result.review.filter((item) => item.kind === kind);
				if (!items.length) continue;
				const group = document.createElement("details");
				const summary = document.createElement("summary");
				const list = document.createElement("ul");
				summary.textContent = `${label} (${items.length})`;
				for (const { location, detail, removed } of items) {
					const item = document.createElement("li");
					item.textContent = `${location}: ${detail}${removed === true ? " — Remove" : removed === false ? " — Keep" : ""}`;
					list.append(item);
				}
				group.open = true;
				group.append(summary, list);
				review.append(group);
			}
			if (!result.review.length)
				paragraph(
					"No saved calendar filters, external links or old-year references found.",
				);
			dialog.scrollTop = 0;
			heading.tabIndex = -1;
			heading.focus({ preventScroll: true });
		} catch (error) {
			notice(describeError(error));
		} finally {
			busy(false);
		}
	};
	save.onclick = async () => {
		if (!latest) return;
		busy(true);
		notice();
		try {
			const url = await ctx.bridge.call<string>("sheet.yearCopy.save", latest);
			review.replaceChildren();
			paragraph(`Created “${latest.title}”. The original is unchanged.`);
			latest = undefined;
			back.hidden = save.hidden = true;
			open.hidden = false;
			cancel.textContent = "Done";
			open.onclick = () =>
				void ctx.bridge
					.call("app.openLink", { url })
					.catch(() => notice("Open the new workbook from workspace files."));
			open.focus();
		} catch (error) {
			notice(describeError(error));
		} finally {
			busy(false);
		}
	};
	cancel.onclick = () => dialog.close();
	dialog.oncancel = (event) => {
		if (cancel.disabled) event.preventDefault();
	};
	dialog.onclose = () => {
		dialog.remove();
		ctx.q("#more").focus({ preventScroll: true });
	};
	ctx.root.append(dialog);
	dialog.showModal();
}
