// Tedix UI kit: paste this block unchanged at the top of an app's client.js
// (or import from "tedix:ui" in modular runtime apps). Plain DOM, no external
// network. Styles only with the host's --tedix-* variables and system fallbacks
// so apps match Tedix OS in light and dark mode. Every visible word comes from
// the caller; text is set with textContent, never HTML.
const ui = (() => {
	const style = document.createElement("style");
	style.id = "tedix-ui";
	style.textContent = `
:root{--tx-bg:var(--tedix-bg,Canvas);--tx-surface:var(--tedix-surface,Canvas);--tx-subtle:var(--tedix-surface-subtle,color-mix(in srgb,var(--tx-fg) 4%,var(--tx-bg)));--tx-elevated:var(--tedix-surface-elevated,var(--tx-surface));--tx-control:var(--tedix-control,color-mix(in srgb,var(--tx-fg) 6%,var(--tx-surface)));--tx-fg:var(--tedix-fg,CanvasText);--tx-muted:var(--tedix-muted-fg,GrayText);--tx-quiet:var(--tedix-muted,color-mix(in srgb,var(--tx-fg) 5%,var(--tx-surface)));--tx-line:var(--tedix-border,color-mix(in srgb,CanvasText 16%,Canvas));--tx-accent:var(--tedix-primary,AccentColor);--tx-on-accent:var(--tedix-on-primary,AccentColorText);--tx-info:var(--tedix-info,var(--tx-accent));--tx-danger:var(--tedix-danger,CanvasText);--tx-warning:var(--tedix-warning,CanvasText);--tx-success:var(--tedix-success,CanvasText);--tx-chart-1:var(--tedix-chart-1,var(--tx-accent));--tx-chart-2:var(--tedix-chart-2,color-mix(in srgb,var(--tx-info) 78%,var(--tx-fg)));--tx-chart-3:var(--tedix-chart-3,color-mix(in srgb,var(--tx-success) 82%,var(--tx-fg)));--tx-chart-4:var(--tedix-chart-4,color-mix(in srgb,var(--tx-warning) 82%,var(--tx-fg)));--tx-chart-5:var(--tedix-chart-5,color-mix(in srgb,var(--tx-danger) 82%,var(--tx-fg)));--tx-chart-6:var(--tedix-chart-6,var(--tx-muted));--tx-radius:var(--tedix-radius,10px);background:var(--tx-bg);color:var(--tx-fg);font:14px/1.5 var(--tedix-font,system-ui,-apple-system,sans-serif)}
body{background:var(--tx-bg);color:var(--tx-fg)}
.tx-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:34px;min-width:34px;padding:6px 12px;border:1px solid var(--tx-line);border-radius:calc(var(--tx-radius) * .8);background:var(--tx-surface);color:var(--tx-fg);font:500 .875rem/1.25 var(--tedix-font,inherit);cursor:pointer;white-space:normal;transition:background-color .12s ease,border-color .12s ease}
.tx-button:hover:not(:disabled){background:color-mix(in srgb,var(--tx-fg) 5%,var(--tx-surface))}
.tx-button.tx-primary{background:var(--tx-accent);color:var(--tx-on-accent);border-color:var(--tx-accent)}
.tx-button.tx-primary:hover:not(:disabled){background:color-mix(in srgb,var(--tx-accent) 88%,var(--tx-fg))}
.tx-button.tx-quiet{background:transparent;border-color:transparent}
.tx-button.tx-quiet:hover:not(:disabled){background:color-mix(in srgb,var(--tx-fg) 6%,transparent)}
.tx-button:disabled{opacity:.55;cursor:default}
:is(.tx-button,.tx-select select,.tx-input input,.tx-th-sort):focus-visible{outline:2px solid var(--tx-accent);outline-offset:2px}
.tx-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.tx-tabs,.tx-segmented{display:inline-flex;gap:3px;flex-wrap:wrap;align-items:center;padding:3px;border:1px solid var(--tx-line);border-radius:calc(var(--tx-radius) * .9);background:var(--tx-subtle)}
.tx-tabs .tx-button,.tx-segmented .tx-button{min-height:30px;padding:4px 12px;border-color:transparent;border-radius:calc(var(--tx-radius) * .65);background:transparent;color:var(--tx-muted);font-size:.8125rem}
.tx-tabs [aria-selected=true],.tx-segmented [aria-pressed=true]{background:var(--tx-elevated);color:var(--tx-fg);border-color:var(--tx-line)}
.tx-muted{color:var(--tx-muted)}
.tx-alert{color:var(--tx-danger);border:1px solid color-mix(in srgb,var(--tx-danger) 45%,var(--tx-line));background:color-mix(in srgb,var(--tx-danger) 8%,var(--tx-surface));border-radius:var(--tx-radius);padding:10px 14px;font-size:.875rem}
.tx-confirm{display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:12px 14px;border:1px solid var(--tx-line);border-radius:var(--tx-radius);background:var(--tx-quiet)}
.tx-confirm p{margin:0;flex-basis:100%}
.tx-select,.tx-input{display:inline-flex;flex-direction:column;gap:4px;font-size:.75rem;font-weight:500;color:var(--tx-muted)}
.tx-select select,.tx-input input{min-height:34px;padding:5px 10px;border:1px solid var(--tx-line);border-radius:calc(var(--tx-radius) * .8);background:var(--tx-surface);color:var(--tx-fg);font:400 .875rem/1.3 var(--tedix-font,inherit)}
.tx-table-toolbar{display:flex;justify-content:space-between;align-items:end;gap:10px;flex-wrap:wrap;margin-bottom:8px}
.tx-table-toolbar .tx-input{flex:1 1 240px;max-width:360px}
.tx-table-toolbar .tx-input input{width:100%;box-sizing:border-box}
.tx-table{overflow-x:auto;border:1px solid var(--tx-line);border-radius:var(--tx-radius);background:var(--tx-surface)}
.tx-table table{border-collapse:collapse;width:100%;font-size:.875rem}
.tx-table caption{text-align:start;padding:10px 14px;font-weight:600;border-bottom:1px solid var(--tx-line)}
.tx-table :is(th,td){padding:9px 12px;border-top:1px solid var(--tx-line);text-align:start;vertical-align:middle;overflow-wrap:anywhere}
.tx-table thead th{border-top:0;background:var(--tx-subtle);color:var(--tx-muted);font-size:.75rem;font-weight:600;letter-spacing:.01em;position:sticky;top:0}
.tx-table tbody tr:hover{background:color-mix(in srgb,var(--tx-fg) 3%,var(--tx-surface))}
.tx-table .tx-end{text-align:end;font-variant-numeric:tabular-nums}
.tx-th-sort{display:inline-flex;align-items:center;gap:4px;padding:0;border:0;background:none;color:inherit;font:inherit;cursor:pointer;text-align:inherit}
.tx-pager{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;font-size:.8125rem;color:var(--tx-muted);font-variant-numeric:tabular-nums}
.tx-chips .tx-button[aria-pressed=true]{background:var(--tx-accent);color:var(--tx-on-accent);border-color:var(--tx-accent)}
.tx-chips .tx-button{min-height:30px;border-radius:999px;padding:4px 12px;font-size:.8125rem}
.tx-tag{display:inline-flex;align-items:center;gap:4px;font-size:.75rem;font-weight:500;line-height:1.35;padding:2px 8px;border-radius:999px;background:color-mix(in srgb,var(--tx-fg) 8%,var(--tx-surface));color:var(--tx-fg);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.tx-tag.tx-success{background:color-mix(in srgb,var(--tx-success) 18%,var(--tx-surface));color:var(--tx-success)}
.tx-tag.tx-warning{background:color-mix(in srgb,var(--tx-warning) 20%,var(--tx-surface));color:var(--tx-warning)}
.tx-tag.tx-danger{background:color-mix(in srgb,var(--tx-danger) 16%,var(--tx-surface));color:var(--tx-danger)}
.tx-tag.tx-accent{background:color-mix(in srgb,var(--tx-accent) 16%,var(--tx-surface));color:var(--tx-accent)}
.tx-tag.tx-strong{background:var(--tx-accent);color:var(--tx-on-accent)}
.tx-card,.tx-tile{background:var(--tx-surface);border:1px solid var(--tx-line);border-radius:var(--tx-radius);padding:16px;color:var(--tx-fg)}
.tx-card>h2,.tx-card-head h2{font-size:1rem;font-weight:600;margin:0 0 8px;line-height:1.35}
.tx-card-head{display:flex;justify-content:space-between;align-items:start;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.tx-card-head h2{margin:0}
.tx-card-sub{margin:2px 0 0;font-size:.8125rem;color:var(--tx-muted)}
.tx-tile{display:flex;flex-direction:column;gap:6px;width:100%;min-height:44px;text-align:start;font:inherit}
button.tx-tile{cursor:pointer;transition:border-color .12s ease,background-color .12s ease}
button.tx-tile:hover{border-color:color-mix(in srgb,var(--tx-accent) 45%,var(--tx-line))}
.tx-tile-top{display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.tx-value{display:block;font-size:1.65rem;font-weight:650;line-height:1.15;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.tx-spark{width:100%;height:28px;display:block;overflow:visible}
.tx-bars{display:grid;gap:6px}
.tx-bar{display:grid;grid-template-columns:minmax(90px,36%) 1fr minmax(4ch,auto);gap:10px;align-items:center;font-size:.8125rem;min-height:28px;width:100%;padding:2px 4px;border:0;border-radius:6px;background:none;color:inherit;font-family:inherit;text-align:start}
button.tx-bar{cursor:pointer}
button.tx-bar:hover{background:color-mix(in srgb,var(--tx-fg) 4%,transparent)}
.tx-track{background:color-mix(in srgb,var(--tx-fg) 8%,var(--tx-surface));border-radius:4px;height:10px;overflow:hidden}
.tx-track,.tx-fill{display:block}
.tx-fill{background:var(--tx-accent);height:10px;border-radius:4px;min-width:3px}
.tx-n{text-align:end;font-variant-numeric:tabular-nums;color:var(--tx-muted);font-weight:500}
.tx-popover-wrap{position:relative;display:inline-block}
.tx-popover-panel{position:absolute;inset-block-start:calc(100% + 6px);inset-inline-start:0;z-index:40;min-width:240px;max-width:min(360px,92vw);padding:12px;border:1px solid var(--tx-line);border-radius:var(--tx-radius);background:var(--tx-elevated);color:var(--tx-fg)}
.tx-popover-panel[hidden]{display:none}
.tx-date-filter{display:inline-flex;flex-wrap:wrap;gap:6px;align-items:center}
.tx-date-trigger{gap:8px;font-variant-numeric:tabular-nums;color:var(--tx-muted)}
.tx-date-trigger svg{flex:none}
.tx-date-trigger.tx-active{color:var(--tx-fg);border-color:color-mix(in srgb,var(--tx-accent) 55%,var(--tx-line));background:color-mix(in srgb,var(--tx-accent) 8%,var(--tx-surface))}
.tx-date-trigger[aria-expanded=true]{border-color:var(--tx-accent)}
.tx-date-panel{display:grid;gap:12px;min-width:280px}
.tx-date-fields{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.tx-date-panel .tx-input{display:flex}
.tx-date-panel .tx-input input{width:100%;box-sizing:border-box}
.tx-date-actions{display:flex;justify-content:flex-end}
.tx-chart{position:relative;display:flex;flex-direction:column;gap:8px}
.tx-chart-svg{width:100%;display:block;overflow:visible}
.tx-chart-legend{display:flex;flex-wrap:wrap;gap:12px;font-size:.75rem;color:var(--tx-muted)}
.tx-chart-legend-item{display:inline-flex;align-items:center;gap:6px}
.tx-chart-swatch{width:10px;height:10px;border-radius:3px;display:inline-block}
.tx-chart-tip{position:absolute;inset-block-start:8px;inset-inline-end:8px;pointer-events:none;padding:6px 10px;border:1px solid var(--tx-line);border-radius:calc(var(--tx-radius) * .75);background:var(--tx-elevated);font-size:.75rem;font-variant-numeric:tabular-nums;display:grid;gap:2px}
.tx-chart-tip[hidden]{display:none}
.tx-skeleton{display:grid;gap:8px}
.tx-skeleton-bar{height:14px;border-radius:6px;background:color-mix(in srgb,var(--tx-fg) 9%,var(--tx-surface));animation:tx-pulse 1.4s ease-in-out infinite}
@keyframes tx-pulse{0%,100%{opacity:.55}50%{opacity:1}}
.tx-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:28px 16px;text-align:center;border:1px dashed var(--tx-line);border-radius:var(--tx-radius);color:var(--tx-muted)}
.tx-empty h3{margin:0;font-size:.95rem;color:var(--tx-fg)}
.tx-empty p{margin:0;max-width:44ch;font-size:.85rem}
:is(button.tx-tile,button.tx-bar):focus-visible{outline:2px solid var(--tx-accent);outline-offset:2px}
@media (pointer:coarse){.tx-button,.tx-tabs .tx-button,.tx-segmented .tx-button,.tx-chips .tx-button,.tx-select select,.tx-input input,button.tx-bar{min-height:44px;min-width:44px}}
`;
	document.head.append(style);

	const SVG_NS = "http://www.w3.org/2000/svg";

	/** el("p", {class, text, attrs, on}, ...children): a node; text never becomes HTML. */
	function el(tag, props = {}, ...children) {
		const node = document.createElement(tag);
		if (props.class) node.className = props.class;
		if (props.text != null) node.textContent = String(props.text);
		for (const [name, value] of Object.entries(props.attrs ?? {}))
			if (value != null && value !== false)
				node.setAttribute(name, value === true ? "" : String(value));
		for (const [event, handler] of Object.entries(props.on ?? {}))
			if (typeof handler === "function") node.addEventListener(event, handler);
		for (const child of children.flat())
			if (child != null && child !== false)
				node.append(child instanceof Node ? child : String(child));
		return node;
	}

	function svgEl(tag, attrs = {}, ...children) {
		const node = document.createElementNS(SVG_NS, tag);
		for (const [name, value] of Object.entries(attrs))
			if (value != null && value !== false)
				node.setAttribute(name, String(value));
		for (const child of children.flat()) if (child) node.append(child);
		return node;
	}

	/** A button; variant "primary" or "quiet"; class adds the app's own classes. */
	function button(
		label,
		onClick,
		{ variant = "", disabled = false, attrs = {}, class: extra = "" } = {},
	) {
		return el("button", {
			class: ["tx-button", variant && `tx-${variant}`, extra]
				.filter(Boolean)
				.join(" "),
			text: label,
			attrs: { type: "button", disabled, ...attrs },
			on: { click: onClick },
		});
	}

	/** Live text for progress; screen readers announce it politely. */
	const status = (text) =>
		el("p", { class: "tx-muted", text, attrs: { role: "status" } });
	/** An error the person must notice. */
	const alert = (text) =>
		el("p", { class: "tx-alert", text, attrs: { role: "alert" } });

	/**
	 * Tabs with arrow, Home and End keys. items: [[value, label], ...].
	 * onChange(value) must re-render; focus follows the chosen tab.
	 * Give the panel the id `${id}-panel` and aria-labelledby `${id}-${value}`.
	 */
	function tabs({ id, label, items, value, onChange, disabled = false }) {
		const list = el("div", {
			class: "tx-tabs",
			attrs: { role: "tablist", "aria-label": label },
		});
		const values = items.map(([v]) => v);
		const choose = (next) => {
			onChange(next);
			queueMicrotask(() => document.getElementById(`${id}-${next}`)?.focus());
		};
		for (const [v, text] of items) {
			const tab = button(text, () => choose(v), {
				disabled,
				attrs: {
					id: `${id}-${v}`,
					role: "tab",
					"aria-selected": String(v === value),
					"aria-controls": `${id}-panel`,
					tabindex: v === value ? "0" : "-1",
				},
			});
			tab.addEventListener("keydown", (event) => {
				const at = values.indexOf(value);
				const next = {
					ArrowRight: values[(at + 1) % values.length],
					ArrowLeft: values[(at - 1 + values.length) % values.length],
					Home: values[0],
					End: values[values.length - 1],
				}[event.key];
				if (next === undefined || disabled) return;
				event.preventDefault();
				choose(next);
			});
			list.append(tab);
		}
		return list;
	}

	/** Segmented single-select toggle bar. items: [[value, label], ...]. */
	function segmented({ label, items, value, onChange, disabled = false }) {
		return el(
			"div",
			{
				class: "tx-segmented",
				attrs: { role: "group", "aria-label": label },
			},
			items.map(([v, text]) =>
				button(text, () => onChange(v), {
					disabled,
					attrs: { "aria-pressed": String(v === value) },
				}),
			),
		);
	}

	/** An in-app confirmation; native confirm() is blocked in the sandbox. */
	function confirm({
		label,
		question,
		confirmLabel,
		cancelLabel,
		onConfirm,
		onCancel,
		disabled = false,
	}) {
		return el(
			"section",
			{ class: "tx-confirm", attrs: { "aria-label": label } },
			el("p", { text: question }),
			button(cancelLabel, onCancel, { disabled }),
			button(confirmLabel, onConfirm, { variant: "primary", disabled }),
		);
	}

	/** A labelled select. options: [[value, label], ...]. */
	function select({ label, options, value, onChange, disabled = false }) {
		const control = el("select", {
			attrs: { disabled },
			on: { change: () => onChange(control.value) },
		});
		for (const [v, text] of options)
			control.append(el("option", { text, attrs: { value: v } }));
		control.value = value ?? "";
		return el(
			"label",
			{ class: "tx-select" },
			el("span", { text: label }),
			control,
		);
	}

	/** A labelled input (text, search, date, month, week, number). */
	function input({
		label,
		value = "",
		placeholder = "",
		type = "text",
		onInput,
		onChange,
		disabled = false,
		class: extra = "",
	}) {
		const control = el("input", {
			attrs: {
				type,
				value,
				placeholder: placeholder || null,
				disabled,
			},
			on: {
				input: onInput ? () => onInput(control.value) : null,
				change: onChange ? () => onChange(control.value) : null,
			},
		});
		control.value = value ?? "";
		return el(
			"label",
			{ class: `tx-input ${extra}`.trim() },
			label ? el("span", { text: label }) : null,
			control,
		);
	}

	// Opens panel from trigger; closes on a second click, Escape or outside click.
	function disclosure({ wrap, trigger, panel, onOpen }) {
		let isOpen = false;
		const close = () => {
			if (!isOpen) return;
			isOpen = false;
			panel.hidden = true;
			trigger.setAttribute("aria-expanded", "false");
			document.removeEventListener("mousedown", onOutside);
			document.removeEventListener("keydown", onKey);
		};
		const onOutside = (event) => {
			if (!wrap.contains(event.target)) close();
		};
		const onKey = (event) => {
			if (event.key === "Escape") {
				close();
				trigger.focus();
			}
		};
		trigger.addEventListener("click", () => {
			if (isOpen) {
				close();
				return;
			}
			isOpen = true;
			onOpen?.({ close });
			panel.hidden = false;
			trigger.setAttribute("aria-expanded", "true");
			document.addEventListener("mousedown", onOutside);
			document.addEventListener("keydown", onKey);
		});
		return close;
	}

	/** Accessible disclosure popover that closes on Escape or outside click. */
	function popover({
		label,
		triggerLabel,
		variant = "",
		disabled = false,
		content,
	}) {
		const panel = el("div", {
			class: "tx-popover-panel",
			attrs: { role: "dialog", "aria-label": label, hidden: true },
		});
		const trigger = button(triggerLabel, null, {
			variant,
			disabled,
			attrs: { "aria-haspopup": "dialog", "aria-expanded": "false" },
		});
		const wrap = el("div", { class: "tx-popover-wrap" }, trigger, panel);
		disclosure({
			wrap,
			trigger,
			panel,
			onOpen: ({ close }) =>
				panel.replaceChildren(
					typeof content === "function" ? content({ close }) : content,
				),
		});
		return wrap;
	}

	const CUSTOM_PRESETS = ["range", "month", "week"];

	function parseDay(iso) {
		const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? "");
		return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
	}

	/**
	 * Date filter: segmented presets plus a compact button that shows the chosen
	 * custom range and opens a popover with week, month or from–to pickers.
	 * value is {preset, from?, to?, month?, week?}; onChange gets the whole value.
	 * labels: {from, to, month, week, custom, done, locale}.
	 */
	function dateFilter({
		label,
		presets = [],
		value = {},
		onChange,
		allowRange = false,
		allowMonth = false,
		allowWeek = false,
		labels = {},
		disabled = false,
	}) {
		const read = (next) =>
			typeof next === "string" ? { preset: next } : { ...(next ?? {}) };
		let current = read(value);
		const shape = (opts) =>
			JSON.stringify([
				opts.label,
				opts.presets ?? [],
				Boolean(opts.allowRange),
				Boolean(opts.allowMonth),
				Boolean(opts.allowWeek),
				opts.labels ?? {},
			]);
		const builtShape = shape({
			label,
			presets,
			allowRange,
			allowMonth,
			allowWeek,
			labels,
		});
		const emit = (patch) => onChange({ ...current, ...patch });
		const bar = el("div", {
			class: "tx-date-filter",
			attrs: { role: "group", "aria-label": label },
		});
		const presetBar = presets.length
			? segmented({
					label,
					items: presets,
					value: "",
					disabled,
					onChange: (preset) => emit({ preset }),
				})
			: null;
		if (presetBar) bar.append(presetBar);

		const field = (key, type, patch) => {
			const wrap = input({
				label: labels[key] ?? "",
				type,
				value: "",
				disabled,
				onChange: (next) => emit(patch(next)),
			});
			return { wrap, control: wrap.querySelector("input"), key };
		};
		const fields = [];
		if (allowWeek)
			fields.push(field("week", "week", (week) => ({ preset: "week", week })));
		if (allowMonth)
			fields.push(
				field("month", "month", (month) => ({ preset: "month", month })),
			);
		const from = allowRange
			? field("from", "date", (next) => ({ preset: "range", from: next }))
			: null;
		const to = allowRange
			? field("to", "date", (next) => ({ preset: "range", to: next }))
			: null;

		let trigger = null;
		let triggerText = null;
		if (fields.length || allowRange) {
			const panel = el("div", {
				class: "tx-popover-panel tx-date-panel",
				attrs: {
					role: "dialog",
					"aria-label": labels.custom ?? label,
					hidden: true,
				},
			});
			triggerText = el("span");
			trigger = el(
				"button",
				{
					class: "tx-button tx-date-trigger",
					attrs: {
						type: "button",
						"aria-haspopup": "dialog",
						"aria-expanded": "false",
					},
				},
				svgEl(
					"svg",
					{
						viewBox: "0 0 24 24",
						width: 15,
						height: 15,
						fill: "none",
						stroke: "currentColor",
						"stroke-width": 1.75,
						"stroke-linecap": "round",
						"aria-hidden": "true",
					},
					svgEl("path", { d: "M8 2v3M16 2v3M3.5 9h17" }),
					svgEl("path", {
						d: "M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z",
					}),
				),
				triggerText,
			);
			const wrap = el("div", { class: "tx-popover-wrap" }, trigger, panel);
			const close = disclosure({
				wrap,
				trigger,
				panel,
				onOpen: () =>
					queueMicrotask(() => panel.querySelector("input")?.focus()),
			});
			for (const f of fields) panel.append(f.wrap);
			if (from && to)
				panel.append(
					el("div", { class: "tx-date-fields" }, from.wrap, to.wrap),
				);
			panel.append(
				el(
					"div",
					{ class: "tx-date-actions" },
					button(labels.done ?? "Done", close, { variant: "quiet" }),
				),
			);
			bar.append(wrap);
		}

		const format = (date, withYear) =>
			new Intl.DateTimeFormat(labels.locale, {
				day: "numeric",
				month: "short",
				year: withYear ? "numeric" : undefined,
			}).format(date);
		function describe() {
			const { preset } = current;
			const month = /^(\d{4})-(\d{2})$/.exec(current.month ?? "");
			if (preset === "month" && month)
				return new Intl.DateTimeFormat(labels.locale, {
					month: "long",
					year: "numeric",
				}).format(new Date(Number(month[1]), Number(month[2]) - 1, 1));
			const week = /^(\d{4})-W(\d{1,2})$/.exec(current.week ?? "");
			if (preset === "week" && week)
				return `${labels.week || "Week"} ${Number(week[2])}, ${week[1]}`;
			if (preset === "range") {
				const a = parseDay(current.from);
				const b = parseDay(current.to);
				if (a && b)
					return `${format(a, a.getFullYear() !== b.getFullYear())} – ${format(b, true)}`;
				if (a) return `${labels.from || "From"} ${format(a, true)}`;
				if (b) return `${labels.to || "To"} ${format(b, true)}`;
			}
			return labels.custom ?? "Custom";
		}

		const setValue = (control, next) => {
			const str = next ?? "";
			if (control.value !== str) control.value = str;
		};
		function sync() {
			const active = current.preset ?? presets[0]?.[0] ?? "";
			if (presetBar)
				[...presetBar.children].forEach((b, i) => {
					b.setAttribute("aria-pressed", String(presets[i]?.[0] === active));
					b.disabled = disabled;
				});
			for (const f of fields) {
				setValue(f.control, current[f.key]);
				f.control.disabled = disabled;
			}
			if (from && to) {
				setValue(from.control, current.from);
				setValue(to.control, current.to);
				for (const f of [from, to]) f.control.disabled = disabled;
				if (current.to) from.control.max = current.to;
				else from.control.removeAttribute("max");
				if (current.from) to.control.min = current.from;
				else to.control.removeAttribute("min");
			}
			if (trigger) {
				triggerText.textContent = describe();
				trigger.classList.toggle(
					"tx-active",
					CUSTOM_PRESETS.includes(current.preset),
				);
				trigger.disabled = disabled;
			}
		}
		sync();
		/** Update value, disabled and onChange in place; false when the layout changed. */
		bar.txUpdate = (next) => {
			if (shape(next) !== builtShape) return false;
			current = read(next.value);
			disabled = Boolean(next.disabled);
			onChange = next.onChange;
			sync();
			return true;
		};
		return bar;
	}

	/**
	 * A table with an optional pager. columns: [{key, label, end?, render?(row)}];
	 * render may return text or a node. labels: {previous, next, range} where range
	 * may use {from}, {to} and {total}. Omit pageSize to show every row.
	 */
	function table({
		caption,
		columns,
		rows,
		empty,
		pageSize,
		page = 0,
		onPage,
		labels = {},
	}) {
		const wrap = el("div");
		if (!rows.length) {
			wrap.append(el("p", { class: "tx-muted", text: empty }));
			return wrap;
		}
		const pages = pageSize ? Math.max(1, Math.ceil(rows.length / pageSize)) : 1;
		const current = Math.min(Math.max(page, 0), pages - 1);
		const shown = pageSize
			? rows.slice(current * pageSize, (current + 1) * pageSize)
			: rows;
		const head = el(
			"tr",
			{},
			columns.map((c) =>
				el("th", {
					class: c.end ? "tx-end" : "",
					text: c.label,
					attrs: { scope: "col" },
				}),
			),
		);
		const body = shown.map((row) =>
			el(
				"tr",
				{},
				columns.map((c) => {
					const value = c.render ? c.render(row) : row[c.key];
					return el(
						"td",
						{ class: c.end ? "tx-end" : "" },
						value instanceof Node ? value : String(value ?? ""),
					);
				}),
			),
		);
		wrap.append(
			el(
				"div",
				{
					class: "tx-table",
					attrs: { tabindex: "0", role: "region", "aria-label": caption },
				},
				el(
					"table",
					{},
					caption ? el("caption", { text: caption }) : null,
					el("thead", {}, head),
					el("tbody", {}, body),
				),
			),
		);
		if (pages > 1) {
			const from = current * pageSize + 1;
			const range = (labels.range ?? "{from}–{to} / {total}")
				.replace("{from}", from)
				.replace("{to}", from + shown.length - 1)
				.replace("{total}", rows.length);
			wrap.append(
				el(
					"nav",
					{ class: "tx-pager", attrs: { "aria-label": caption } },
					button(labels.previous ?? "‹", () => onPage(current - 1), {
						disabled: current === 0,
					}),
					el("span", { text: range, attrs: { "aria-live": "polite" } }),
					button(labels.next ?? "›", () => onPage(current + 1), {
						disabled: current >= pages - 1,
					}),
				),
			);
		}
		return wrap;
	}

	/**
	 * Self-contained interactive data table with instant search, sortable columns
	 * and pagination. columns: [{key, label, end?, sortable?, sortValue?(row), render?(row)}].
	 */
	function dataTable({
		caption,
		columns,
		rows,
		empty = "",
		searchable = false,
		searchLabel = "",
		searchPlaceholder = "",
		pageSize = 10,
		defaultSort = null,
		labels = {},
	}) {
		const root = el("div");
		let query = "";
		let sortKey = defaultSort?.key ?? null;
		let sortDir = defaultSort?.direction === "desc" ? "desc" : "asc";
		let page = 0;

		const toolbar = searchable
			? el("div", { class: "tx-table-toolbar" })
			: null;
		const content = el("div");
		if (toolbar) {
			const search = input({
				label: searchLabel,
				type: "search",
				placeholder: searchPlaceholder,
				value: "",
				onInput: (next) => {
					query = next.trim().toLowerCase();
					page = 0;
					draw();
				},
			});
			toolbar.append(search);
			root.append(toolbar);
		}
		root.append(content);

		function compare(a, b, col) {
			const read = (row) => (col.sortValue ? col.sortValue(row) : row[col.key]);
			const va = read(a);
			const vb = read(b);
			if (va == null && vb == null) return 0;
			if (va == null) return 1;
			if (vb == null) return -1;
			if (typeof va === "number" && typeof vb === "number") return va - vb;
			return String(va).localeCompare(String(vb), undefined, { numeric: true });
		}

		function draw() {
			const filtered = query
				? rows.filter((row) =>
						columns.some((col) =>
							String(col.sortValue ? col.sortValue(row) : (row[col.key] ?? ""))
								.toLowerCase()
								.includes(query),
						),
					)
				: rows.slice();
			const activeCol = columns.find((c) => c.key === sortKey);
			if (activeCol) {
				filtered.sort((a, b) =>
					sortDir === "asc"
						? compare(a, b, activeCol)
						: compare(b, a, activeCol),
				);
			}
			if (!filtered.length) {
				content.replaceChildren(el("p", { class: "tx-muted", text: empty }));
				return;
			}
			const pages = pageSize
				? Math.max(1, Math.ceil(filtered.length / pageSize))
				: 1;
			const current = Math.min(Math.max(page, 0), pages - 1);
			const shown = pageSize
				? filtered.slice(current * pageSize, (current + 1) * pageSize)
				: filtered;
			const head = el(
				"tr",
				{},
				columns.map((col) => {
					const canSort = col.sortable !== false;
					const sorted = sortKey === col.key;
					const ariaSort = !canSort
						? null
						: sorted
							? sortDir === "asc"
								? "ascending"
								: "descending"
							: "none";
					const indicator = sorted ? (sortDir === "asc" ? " ↑" : " ↓") : "";
					return el(
						"th",
						{
							class: col.end ? "tx-end" : "",
							attrs: { scope: "col", "aria-sort": ariaSort },
						},
						canSort
							? el("button", {
									class: "tx-th-sort",
									text: `${col.label}${indicator}`,
									attrs: { type: "button" },
									on: {
										click: () => {
											if (sortKey === col.key) {
												sortDir = sortDir === "asc" ? "desc" : "asc";
											} else {
												sortKey = col.key;
												sortDir = col.end ? "desc" : "asc";
											}
											page = 0;
											draw();
										},
									},
								})
							: col.label,
					);
				}),
			);
			const body = shown.map((row) =>
				el(
					"tr",
					{},
					columns.map((col) => {
						const value = col.render ? col.render(row) : row[col.key];
						return el(
							"td",
							{ class: col.end ? "tx-end" : "" },
							value instanceof Node ? value : String(value ?? ""),
						);
					}),
				),
			);
			const nodes = [
				el(
					"div",
					{
						class: "tx-table",
						attrs: { tabindex: "0", role: "region", "aria-label": caption },
					},
					el(
						"table",
						{},
						caption ? el("caption", { text: caption }) : null,
						el("thead", {}, head),
						el("tbody", {}, body),
					),
				),
			];
			if (pages > 1) {
				const from = current * pageSize + 1;
				const range = (labels.range ?? "{from}–{to} / {total}")
					.replace("{from}", from)
					.replace("{to}", from + shown.length - 1)
					.replace("{total}", filtered.length);
				nodes.push(
					el(
						"nav",
						{ class: "tx-pager", attrs: { "aria-label": caption } },
						button(
							labels.previous ?? "‹",
							() => {
								page = current - 1;
								draw();
							},
							{ disabled: current === 0 },
						),
						el("span", { text: range, attrs: { "aria-live": "polite" } }),
						button(
							labels.next ?? "›",
							() => {
								page = current + 1;
								draw();
							},
							{ disabled: current >= pages - 1 },
						),
					),
				);
			}
			content.replaceChildren(...nodes);
		}
		draw();
		/** New rows, columns, caption or labels keep search, sort and page; false when the toolbar changed. */
		root.txUpdate = (next) => {
			if (
				Boolean(next.searchable) !== Boolean(searchable) ||
				(next.searchLabel ?? "") !== searchLabel ||
				(next.searchPlaceholder ?? "") !== searchPlaceholder ||
				(next.pageSize ?? 10) !== pageSize
			)
				return false;
			caption = next.caption;
			columns = next.columns;
			rows = next.rows;
			empty = next.empty ?? "";
			labels = next.labels ?? {};
			draw();
			return true;
		};
		return root;
	}

	/** On/off filter chips; one is pressed. items: [[value, label], ...]. */
	function chips({ label, items, value, onChange, disabled = false }) {
		return el(
			"div",
			{
				class: "tx-row tx-chips",
				attrs: { role: "group", "aria-label": label },
			},
			items.map(([v, text]) =>
				button(text, () => onChange(v), {
					disabled,
					attrs: { "aria-pressed": String(v === value) },
				}),
			),
		);
	}

	/** A small label; tone is success, warning, danger, accent or strong. */
	const tag = (text, tone = "") =>
		el("span", { class: `tx-tag${tone ? ` tx-${tone}` : ""}`, text });

	/** A bordered panel with an optional heading, subtitle and header actions. */
	function card(
		{ title, subtitle, actions, class: extra = "" } = {},
		...children
	) {
		const header =
			subtitle || actions
				? el(
						"div",
						{ class: "tx-card-head" },
						el(
							"div",
							{},
							title ? el("h2", { text: title }) : null,
							subtitle
								? el("p", { class: "tx-card-sub", text: subtitle })
								: null,
						),
						actions ? el("div", { class: "tx-row" }, actions) : null,
					)
				: title
					? el("h2", { text: title })
					: null;
		return el(
			"section",
			{ class: `tx-card ${extra}`.trim() },
			header,
			...children,
		);
	}

	function sparklineSvg(values) {
		if (!Array.isArray(values) || values.length < 2) return null;
		const min = Math.min(...values);
		const max = Math.max(...values);
		const span = max - min || 1;
		const pts = values
			.map((v, i) => {
				const x = (i / (values.length - 1)) * 120;
				const y = 24 - ((v - min) / span) * 20;
				return `${x.toFixed(1)},${y.toFixed(1)}`;
			})
			.join(" ");
		return svgEl(
			"svg",
			{
				class: "tx-spark",
				viewBox: "0 0 120 28",
				preserveAspectRatio: "none",
				"aria-hidden": "true",
			},
			svgEl("polyline", {
				fill: "none",
				stroke: "var(--tx-chart-1)",
				"stroke-width": "2",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
				points: pts,
			}),
		);
	}

	/** A key figure; with onClick the whole tile is one button. Optional delta and sparkline. */
	function tile({ value, label, delta, deltaTone = "", sparkline, onClick }) {
		const top =
			delta != null
				? el(
						"span",
						{ class: "tx-tile-top" },
						el("span", { class: "tx-value", text: value }),
						tag(delta, deltaTone),
					)
				: el("span", { class: "tx-value", text: value });
		const parts = [
			top,
			el("span", { class: "tx-muted", text: label }),
			sparkline ? sparklineSvg(sparkline) : null,
		];
		return onClick
			? el(
					"button",
					{
						class: "tx-tile",
						attrs: { type: "button", "aria-label": `${label}: ${value}` },
						on: { click: onClick },
					},
					parts,
				)
			: el("div", { class: "tx-tile" }, parts);
	}

	/** Horizontal bars. entries: [[name, count], ...]; onPick(name) makes rows buttons. */
	function bars({ label, entries, onPick }) {
		const max = Math.max(1, ...entries.map(([, n]) => n));
		return el(
			"div",
			{ class: "tx-bars", attrs: { role: "group", "aria-label": label } },
			entries.map(([name, n]) => {
				const fill = el("span", { class: "tx-fill" });
				fill.style.width = `${(n / max) * 100}%`;
				return el(
					onPick ? "button" : "div",
					{
						class: "tx-bar",
						attrs: {
							type: onPick ? "button" : null,
							"aria-label": `${name}: ${n}`,
						},
						on: onPick ? { click: () => onPick(name) } : {},
					},
					el("span", { text: name }),
					el(
						"span",
						{ class: "tx-track", attrs: { "aria-hidden": "true" } },
						fill,
					),
					el("span", {
						class: "tx-n",
						text: n,
						attrs: { "aria-hidden": "true" },
					}),
				);
			}),
		);
	}

	/**
	 * Responsive SVG chart (line, area, bar, or combo) with gridlines, formatted
	 * axes, legend and hover/focus crosshair tooltip.
	 * series: [{name, values: number[], type?: "line"|"bar"|"area", tone?: 1..6}].
	 */
	function chart({
		label,
		type = "line",
		categories = [],
		series = [],
		height = 220,
		empty = "",
		formatValue = (n) => String(n),
	}) {
		const wrap = el("div", {
			class: "tx-chart",
			attrs: { role: "region", "aria-label": label },
		});
		const count = Math.max(
			categories.length,
			...series.map((s) => s.values?.length ?? 0),
			0,
		);
		if (!count || !series.length) {
			wrap.append(el("p", { class: "tx-muted", text: empty }));
			return wrap;
		}
		const W = 640;
		const H = Math.max(140, height);
		const pad = { top: 14, right: 16, bottom: 28, left: 46 };
		const plotW = W - pad.left - pad.right;
		const plotH = H - pad.top - pad.bottom;
		const allNums = series.flatMap((s) =>
			(s.values ?? []).filter(
				(v) => typeof v === "number" && Number.isFinite(v),
			),
		);
		const rawMax = allNums.length ? Math.max(0, ...allNums) : 1;
		const rawMin = allNums.length ? Math.min(0, ...allNums) : 0;
		const span = rawMax - rawMin || 1;
		const yOf = (v) => pad.top + plotH - ((v - rawMin) / span) * plotH;
		const xOf = (i) =>
			count === 1 ? pad.left + plotW / 2 : pad.left + (i / (count - 1)) * plotW;
		const bandW = plotW / count;
		const colorOf = (s, idx) =>
			`var(--tx-chart-${Math.min(6, Math.max(1, s.tone ?? idx + 1))})`;

		const grid = svgEl("g", { "aria-hidden": "true" });
		for (let step = 0; step <= 3; step++) {
			const ratio = step / 3;
			const val = rawMin + span * ratio;
			const y = pad.top + plotH - plotH * ratio;
			grid.append(
				svgEl("line", {
					x1: pad.left,
					x2: W - pad.right,
					y1: y.toFixed(1),
					y2: y.toFixed(1),
					stroke: "var(--tx-line)",
					"stroke-dasharray": step === 0 ? null : "3 3",
				}),
				svgEl(
					"text",
					{
						x: pad.left - 8,
						y: (y + 4).toFixed(1),
						"text-anchor": "end",
						fill: "var(--tx-muted)",
						"font-size": "11",
					},
					formatValue(Math.round(val * 100) / 100),
				),
			);
		}

		const xStep = Math.max(1, Math.ceil(count / 7));
		for (let i = 0; i < count; i += xStep) {
			const text = categories[i];
			if (text == null) continue;
			const x = type === "bar" ? pad.left + bandW * (i + 0.5) : xOf(i);
			grid.append(
				svgEl(
					"text",
					{
						x: x.toFixed(1),
						y: H - 6,
						"text-anchor": "middle",
						fill: "var(--tx-muted)",
						"font-size": "11",
					},
					String(text),
				),
			);
		}

		const barSeries = series.filter((s) => (s.type ?? type) === "bar");
		const marks = svgEl("g", { "aria-hidden": "true" });
		series.forEach((s, idx) => {
			const kind = s.type ?? type;
			const color = colorOf(s, idx);
			const vals = s.values ?? [];
			if (kind === "bar") {
				const bIdx = barSeries.indexOf(s);
				const groupW = Math.min(36, bandW * 0.72);
				const singleW = Math.max(3, groupW / Math.max(1, barSeries.length) - 2);
				const zeroY = yOf(0);
				vals.forEach((v, i) => {
					if (typeof v !== "number") return;
					const center = type === "bar" ? pad.left + bandW * (i + 0.5) : xOf(i);
					const x = center - groupW / 2 + bIdx * (singleW + 2);
					const vy = yOf(v);
					marks.append(
						svgEl("rect", {
							x: x.toFixed(1),
							y: Math.min(vy, zeroY).toFixed(1),
							width: singleW.toFixed(1),
							height: Math.max(2, Math.abs(zeroY - vy)).toFixed(1),
							rx: "2",
							fill: color,
							opacity: barSeries.length < series.length ? "0.45" : "0.9",
						}),
					);
				});
				return;
			}
			const coords = vals
				.map((v, i) => (typeof v === "number" ? [xOf(i), yOf(v)] : null))
				.filter(Boolean);
			if (!coords.length) return;
			if (kind === "area" && coords.length > 1) {
				const d = [
					`M ${coords[0][0].toFixed(1)} ${yOf(rawMin).toFixed(1)}`,
					...coords.map(([x, y]) => `L ${x.toFixed(1)} ${y.toFixed(1)}`),
					`L ${coords[coords.length - 1][0].toFixed(1)} ${yOf(rawMin).toFixed(1)} Z`,
				].join(" ");
				marks.append(svgEl("path", { d, fill: color, opacity: "0.14" }));
			}
			if (coords.length > 1) {
				marks.append(
					svgEl("polyline", {
						fill: "none",
						stroke: color,
						"stroke-width": "2.25",
						"stroke-linecap": "round",
						"stroke-linejoin": "round",
						points: coords
							.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
							.join(" "),
					}),
				);
			}
			coords.forEach(([x, y]) => {
				if (count <= 24 || coords.length === 1) {
					marks.append(
						svgEl("circle", {
							cx: x.toFixed(1),
							cy: y.toFixed(1),
							r: "3",
							fill: color,
						}),
					);
				}
			});
		});

		const guide = svgEl("line", {
			x1: "0",
			x2: "0",
			y1: pad.top,
			y2: pad.top + plotH,
			stroke: "var(--tx-muted)",
			"stroke-dasharray": "2 2",
			visibility: "hidden",
		});
		const tip = el("div", { class: "tx-chart-tip", attrs: { hidden: true } });
		const showAt = (i) => {
			const gx = type === "bar" ? pad.left + bandW * (i + 0.5) : xOf(i);
			guide.setAttribute("x1", gx.toFixed(1));
			guide.setAttribute("x2", gx.toFixed(1));
			guide.setAttribute("visibility", "visible");
			tip.replaceChildren(
				categories[i] != null
					? el("strong", { text: String(categories[i]) })
					: null,
				...series.map((s) =>
					el("span", {
						text: `${s.name}: ${s.values?.[i] != null ? formatValue(s.values[i]) : "–"}`,
					}),
				),
			);
			tip.hidden = false;
		};
		const hideTip = () => {
			guide.setAttribute("visibility", "hidden");
			tip.hidden = true;
		};
		const hit = svgEl("g");
		for (let i = 0; i < count; i++) {
			const x = pad.left + (i / count) * plotW;
			const rect = svgEl("rect", {
				x: x.toFixed(1),
				y: pad.top,
				width: bandW.toFixed(1),
				height: plotH,
				fill: "transparent",
				tabindex: "0",
				role: "graphics-symbol",
				"aria-label": `${categories[i] ?? i + 1}: ${series.map((s) => `${s.name} ${s.values?.[i] ?? "–"}`).join(", ")}`,
			});
			rect.addEventListener("mouseenter", () => showAt(i));
			rect.addEventListener("focus", () => showAt(i));
			rect.addEventListener("mouseleave", hideTip);
			rect.addEventListener("blur", hideTip);
			hit.append(rect);
		}

		const svg = svgEl(
			"svg",
			{
				class: "tx-chart-svg",
				viewBox: `0 0 ${W} ${H}`,
			},
			grid,
			marks,
			guide,
			hit,
		);
		const legend =
			series.length > 1
				? el(
						"div",
						{ class: "tx-chart-legend" },
						series.map((s, idx) => {
							const swatch = el("span", { class: "tx-chart-swatch" });
							swatch.style.background = colorOf(s, idx);
							return el(
								"span",
								{ class: "tx-chart-legend-item" },
								swatch,
								el("span", { text: s.name }),
							);
						}),
					)
				: null;
		wrap.append(svg, tip, legend);
		return wrap;
	}

	/** Loading placeholder shimmer. */
	function skeleton({ lines = 3, height = 14, label = "" } = {}) {
		return el(
			"div",
			{
				class: "tx-skeleton",
				attrs: {
					role: label ? "status" : null,
					"aria-label": label || null,
					"aria-busy": "true",
				},
			},
			Array.from({ length: lines }, (_, i) => {
				const bar = el("span", { class: "tx-skeleton-bar" });
				bar.style.height = `${height}px`;
				bar.style.width = i === lines - 1 && lines > 1 ? "68%" : "100%";
				return bar;
			}),
		);
	}

	/** Bordered empty-state callout with optional heading, body and action node. */
	function empty({ title, body, action } = {}) {
		return el(
			"div",
			{ class: "tx-empty" },
			title ? el("h3", { text: title }) : null,
			body ? el("p", { text: body }) : null,
			action ?? null,
		);
	}

	return {
		el,
		button,
		status,
		alert,
		tabs,
		segmented,
		confirm,
		select,
		input,
		popover,
		dateFilter,
		table,
		dataTable,
		chips,
		tag,
		card,
		tile,
		bars,
		chart,
		skeleton,
		empty,
	};
})();

// ---- The review app ----
const appStyle = document.createElement("style");
appStyle.textContent = `
body{padding:16px;margin:0}main{max-width:640px;margin:auto}h1{font-size:1.6rem;margin:0}
p{white-space:pre-wrap;overflow-wrap:anywhere}header{margin:16px 0}
article{padding:20px;border:1px solid var(--tx-line);border-radius:calc(var(--tx-radius) * 1.5);background:var(--tx-surface)}
h2{font-size:1.25rem;margin:8px 0}section+section,.tx-tabs,.tx-row{margin:16px 0}
`;
document.head.append(appStyle);
const root = document.getElementById("app");
let cards = [];
let tab = "open";
let busy = false;
// Every visible word comes from config.settings.copy, so each organization sets
// its own language and wording without changing code.
let copy = { errors: {} };
let message = "…";
let failure = "";
let confirmingReset = false;

async function call(method, args = []) {
	return tedix.call("app.call", { method, args });
}
async function run(action) {
	if (busy) return;
	busy = true;
	failure = "";
	render();
	try {
		await action();
	} catch (error) {
		failure =
			copy.errors[error.code ?? error.message] ??
			copy.errors.failed ??
			String(error.code ?? error.message);
	} finally {
		busy = false;
		render();
	}
}
async function load() {
	const context = await tedix.call("context");
	copy = {
		...context.settings.copy,
		errors: context.settings.copy?.errors ?? {},
	};
	document.documentElement.lang = context.settings.locale ?? "en";
	if (!context.settings.slot) throw new Error("slot_unbound");
	message = copy.loading;
	cards = await call("cards");
	message = copy.loaded;
}
function render() {
	const visible = cards.filter((card) =>
		tab === "open" ? !card.verdict : card.verdict,
	);
	const card = visible[0];
	const panel = ui.el(
		"section",
		{
			attrs: {
				id: "cards-panel",
				role: "tabpanel",
				"aria-labelledby": `cards-${tab}`,
			},
		},
		ui.el("p", {
			class: "tx-muted",
			text: String(copy.count).replace("{n}", visible.length),
		}),
	);
	if (card) {
		const rate = (verdict) => () =>
			run(async () => {
				await call("rate", [card.id, verdict]);
				await load();
			});
		panel.append(
			ui.el(
				"article",
				{},
				ui.el("p", { class: "tx-muted", text: card.category }),
				ui.el("h2", { text: card.title }),
				ui.el("p", { text: card.body }),
				card.verdict &&
					ui.el("p", {
						text: card.verdict === "useful" ? copy.useful : copy.notUseful,
					}),
				ui.el(
					"div",
					{ class: "tx-row" },
					ui.button(copy.useful, rate("useful"), {
						variant: "primary",
						disabled: busy,
					}),
					ui.button(copy.notUseful, rate("not_useful"), { disabled: busy }),
					ui.button(
						copy.next,
						() => {
							cards = [...cards.filter((item) => item.id !== card.id), card];
							render();
						},
						{ disabled: busy },
					),
				),
			),
		);
	} else if (!busy && !failure)
		panel.append(
			ui.el("p", { text: tab === "open" ? copy.allDone : copy.noneReviewed }),
		);
	const main = ui.el(
		"main",
		{},
		ui.el(
			"header",
			{ class: "tx-row" },
			ui.el("h1", { text: copy.title }),
			ui.button(copy.reload, () => run(load), { disabled: busy }),
		),
		ui.status(message),
		ui.tabs({
			id: "cards",
			label: copy.tabs,
			items: [
				["open", copy.open],
				["reviewed", copy.reviewed],
			],
			value: tab,
			disabled: busy,
			onChange: (value) => {
				tab = value;
				render();
			},
		}),
		panel,
		ui.button(
			copy.reset,
			() => {
				confirmingReset = true;
				render();
			},
			{ disabled: busy },
		),
		confirmingReset &&
			ui.confirm({
				label: copy.resetLabel,
				question: copy.resetQuestion,
				cancelLabel: copy.cancel,
				confirmLabel: copy.confirmReset,
				disabled: busy,
				onCancel: () => {
					confirmingReset = false;
					render();
				},
				onConfirm: () =>
					run(async () => {
						await call("reset");
						confirmingReset = false;
						tab = "open";
						await load();
					}),
			}),
		failure && ui.alert(failure),
	);
	root.replaceChildren(main);
}
await run(load);
