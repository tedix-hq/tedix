const root = document.getElementById("app");

function element(tag, value) {
	const node = document.createElement(tag);
	if (value !== undefined) node.textContent = value;
	return node;
}

const style = element(
	"style",
	`
	body { margin: 0; color: var(--tedix-fg, CanvasText); background: var(--tedix-bg, Canvas); font-family: var(--tedix-font, system-ui); }
	main { max-width: 90rem; margin: auto; padding: clamp(1rem, 3vw, 2rem); }
	header { display: flex; justify-content: space-between; align-items: start; gap: 1rem; }
	h1 { margin: 0; font-size: 1.6rem; }
	p, small { color: var(--tedix-muted-fg, GrayText); }
	p { margin: .6rem 0 1.25rem; max-width: 70ch; }
	button { font: inherit; color: inherit; background: var(--tedix-surface, ButtonFace); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); padding: .4rem .8rem; cursor: pointer; }
	.scroll { overflow: auto; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	table { border-collapse: collapse; width: 100%; font-size: .875rem; }
	th, td { padding: .75rem; text-align: left; vertical-align: top; border-bottom: 1px solid var(--tedix-border, GrayText); }
	thead { background: var(--tedix-muted, Canvas); }
	tr:last-child td, tbody tr:last-child th { border-bottom: 0; }
	thead th { white-space: nowrap; }
	tbody th { overflow-wrap: anywhere; min-width: 9rem; }
	.metric { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
	small { display: block; margin-top: .2rem; }
`,
);
document.head.append(style);

async function start() {
	const {
		settings: { copy, locale },
	} = await tedix.call("context");
	const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
	const percent = new Intl.NumberFormat(locale, {
		style: "percent",
		maximumFractionDigits: 1,
	});
	const currency = new Intl.NumberFormat(locale, {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: 6,
	});
	const minutes = new Intl.NumberFormat(locale, {
		style: "unit",
		unit: "minute",
		unitDisplay: "short",
		maximumFractionDigits: 1,
	});
	const main = element("main");
	const header = element("header");
	const title = element("h1", copy.title);
	const reload = element("button", copy.reload);
	reload.type = "button";
	header.append(title, reload);
	const status = element("p");
	status.setAttribute("role", "status");
	const results = element("div");
	main.append(header, element("p", copy.description), status, results);
	root.replaceChildren(main);

	function showTable(rows) {
		const table = element("table");
		const columns = [
			"model",
			"tool",
			"effort",
			"workKind",
			"successRate",
			"rounds",
			"personTime",
			"cost",
			"sample",
			"clef",
		];
		const headings = table.createTHead().insertRow();
		for (const [index, column] of columns.entries()) {
			const cell = element("th", copy[column]);
			cell.scope = "col";
			if (index >= 4) cell.className = "metric";
			headings.append(cell);
		}
		const body = table.createTBody();
		const coverage = (samples, total) =>
			`${number.format(samples)}/${number.format(total)}`;
		for (const record of rows) {
			const row = body.insertRow();
			const model = element("th", record.model ?? copy.unknown);
			model.scope = "row";
			row.append(model);
			for (const value of [record.tool, record.effort, record.workKind]) {
				row.insertCell().textContent = value ?? copy.unknown;
			}
			const metric = (value, sample) => {
				const cell = row.insertCell();
				cell.className = "metric";
				cell.textContent = value ?? copy.unknown;
				if (sample !== undefined) cell.append(element("small", sample));
			};
			metric(
				percent.format(record.successRate),
				coverage(record.succeeded, record.attempts),
			);
			metric(
				record.roundsPerSuccess === null
					? null
					: number.format(record.roundsPerSuccess),
			);
			metric(
				record.averagePersonWaitSeconds === null
					? null
					: minutes.format(record.averagePersonWaitSeconds / 60),
				record.personWaitSamples
					? number.format(record.personWaitSamples)
					: undefined,
			);
			metric(
				record.pricedAttempts ? currency.format(record.costUsd) : null,
				coverage(record.pricedAttempts, record.attempts),
			);
			metric(number.format(record.attempts));
			metric(number.format(record.decidedByClef));
		}
		const scroll = element("div");
		scroll.className = "scroll";
		scroll.tabIndex = 0;
		scroll.setAttribute("role", "region");
		scroll.setAttribute("aria-label", copy.title);
		scroll.append(table);
		results.replaceChildren(scroll);
	}

	async function read() {
		reload.disabled = true;
		status.hidden = false;
		status.textContent = copy.loading;
		results.replaceChildren();
		try {
			const { rows } = await tedix.call("app.call", { method: "summary" });
			if (rows.length) showTable(rows);
			status.hidden = rows.length > 0 && rows.length < 1000;
			status.textContent = rows.length ? copy.partial : copy.empty;
		} catch {
			status.textContent = copy.unavailable;
		} finally {
			reload.disabled = false;
		}
	}

	reload.addEventListener("click", read);
	await read();
}

void start();
