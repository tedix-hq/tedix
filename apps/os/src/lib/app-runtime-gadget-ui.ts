/** React bindings, layout primitives, and Tedix hooks for `@tedix/gadget-ui`. */
export const TEDIX_GADGET_UI_MODULE_SOURCE = `import { __createRoot, __isRendering, __untracked, useEffect, useRef, useState } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { ui } from "tedix:ui";
import { ICONS } from "tedix:icons";

function toDomIfVnode(val) {
	if (val && typeof val === "object" && val.$$vnode) {
		const holder = document.createElement("span");
		holder.style.display = "contents";
		__createRoot(holder).render(val);
		return holder;
	}
	return val;
}

function isPlain(value) {
	if (!value || typeof value !== "object") return false;
	const proto = Object.getPrototypeOf(value);
	return Array.isArray(value) || proto === Object.prototype || proto === null;
}

// Structural equality for kit props. Functions always match because kit nodes reach
// the latest ones through liveFunctions; DOM nodes compare by identity.
function sameData(a, b, depth = 0) {
	if (Object.is(a, b)) return true;
	if (typeof a === "function" && typeof b === "function") return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
	if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
	// A VNode may hold handlers that liveFunctions cannot reach, so only the same one matches.
	if (a.$$vnode || b.$$vnode) return false;
	if (!isPlain(a) || !isPlain(b) || Array.isArray(a) !== Array.isArray(b) || depth > 8) return false;
	const ka = Object.keys(a);
	if (ka.length !== Object.keys(b).length) return false;
	for (const k of ka) {
		if (!Object.hasOwn(b, k) || !sameData(a[k], b[k], depth + 1)) return false;
	}
	return true;
}

// Replace each function in props with one that calls the function at the same
// path in the latest props, so a kept DOM node never runs a stale closure.
function liveFunctions(value, live, path, depth = 0) {
	if (typeof value === "function") {
		return (...args) => {
			let fn = live.current;
			for (const part of path) fn = fn == null ? undefined : fn[part];
			return typeof fn === "function" ? fn(...args) : undefined;
		};
	}
	if (depth > 4 || !isPlain(value) || value.$$vnode) return value;
	let changed = false;
	const out = Array.isArray(value) ? [] : {};
	for (const k of Object.keys(value)) {
		const next = liveFunctions(value[k], live, path.concat(k), depth + 1);
		if (next !== value[k]) changed = true;
		out[k] = next;
	}
	return changed ? out : value;
}

function captureFocus(root) {
	const active = document.activeElement;
	if (!active || active === root || !root.contains(active)) return null;
	const path = [];
	for (let n = active; n && n !== root; n = n.parentNode) {
		path.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
	}
	let selection = null;
	try {
		if (typeof active.selectionStart === "number") selection = [active.selectionStart, active.selectionEnd];
	} catch {}
	return { path, selection };
}

function restoreFocus(root, saved) {
	let target = root;
	for (const idx of saved.path) target = target?.childNodes[idx];
	if (!target || typeof target.focus !== "function" || document.activeElement === target) return;
	target.focus();
	if (saved.selection) {
		try { target.setSelectionRange(saved.selection[0], saved.selection[1]); } catch {}
	}
}

const kitUpdate = (node, props) => typeof node.txUpdate === "function" && node.txUpdate(props) !== false;

/**
 * Keep one kit DOM node per component instance. Re-renders with equal data reuse it,
 * patch() may update it in place, and otherwise it is rebuilt with focus restored.
 */
function useKitNode(build, props, patch) {
	if (!__isRendering()) return build(props);
	const live = useRef(props);
	live.current = props;
	const box = useRef(null);
	const prev = box.current;
	let refocus = null;
	if (!prev || !sameData(prev.props, props)) {
		const current = liveFunctions(props, live, []);
		if (prev && patch && __untracked(() => patch(prev.node, current, prev.props))) {
			prev.props = props;
		} else {
			refocus = prev ? captureFocus(prev.node) : null;
			box.current = { node: __untracked(() => build(current)), props };
		}
	}
	const node = box.current.node;
	useEffect(() => {
		if (refocus) restoreFocus(node, refocus);
	}, [node]);
	return node;
}

function patchControl(selector) {
	return (node, next, prev) => {
		const { value: nextValue, ...nextRest } = next;
		const { value: prevValue, ...prevRest } = prev;
		if (!sameData(nextRest, prevRest)) return false;
		const control = node.querySelector(selector);
		const str = nextValue == null ? "" : String(nextValue);
		if (control && control.value !== str) control.value = str;
		return Boolean(control);
	};
}

function withVnodeColumns(props) {
	if (!props.columns) return props;
	const columns = props.columns.map((col) =>
		col.render
			? { ...col, render: (row) => toDomIfVnode(col.render(row)) }
			: col
	);
	return { ...props, columns };
}

// Ensure extra layout utility styles exist once in document.head.
if (!document.getElementById("tedix-gadget-ui-layout")) {
	const s = document.createElement("style");
	s.id = "tedix-gadget-ui-layout";
	s.textContent = [
		".tx-page{max-width:1120px;margin:0 auto;padding:8px 4px;display:flex;flex-direction:column;gap:16px}",
		".tx-page-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}",
		".tx-page-head h1{margin:0;font-size:1.35rem;font-weight:650;line-height:1.25}",
		".tx-page-sub{margin:4px 0 0;color:var(--tx-muted);font-size:.875rem}",
		".tx-stack-v{display:flex;flex-direction:column}",
		".tx-stack-h{display:flex;flex-direction:row;flex-wrap:wrap;align-items:center}",
		".tx-gap-sm{gap:8px}.tx-gap-md{gap:14px}.tx-gap-lg{gap:22px}",
		".tx-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}",
		".tx-grid-2{grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}",
		".tx-grid-3{grid-template-columns:repeat(auto-fit,minmax(210px,1fr))}",
		".tx-grid-4{grid-template-columns:repeat(auto-fit,minmax(175px,1fr))}",
	].join("\\n");
	document.head.append(s);
}

export function Page({ title, subtitle, actions, children }) {
	return jsxs("main", {
		className: "tx-page",
		children: [
			(title || subtitle || actions) ? jsxs("header", {
				className: "tx-page-head",
				children: [
					jsxs("div", {
						children: [
							title ? jsx("h1", { children: title }) : null,
							subtitle ? jsx("p", { className: "tx-page-sub", children: subtitle }) : null,
						],
					}),
					actions ? jsx("div", { className: "tx-row", children: actions }) : null,
				],
			}) : null,
			children,
		],
	});
}

export function Stack({ direction = "vertical", gap = "md", children }) {
	const cls = (direction === "horizontal" ? "tx-stack-h " : "tx-stack-v ") + "tx-gap-" + gap;
	return jsx("div", { className: cls, children });
}

export function Grid({ columns = 3, children }) {
	return jsx("div", { className: "tx-grid tx-grid-" + columns, children });
}

export function Card({ title, subtitle, actions, children }) {
	return jsxs("section", {
		className: "tx-card",
		children: [
			(title || subtitle || actions) ? jsxs("div", {
				className: "tx-card-head",
				children: [
					jsxs("div", {
						children: [
							title ? jsx("h2", { children: title }) : null,
							subtitle ? jsx("p", { className: "tx-card-sub", children: subtitle }) : null,
						],
					}),
					actions ? jsx("div", { className: "tx-row", children: actions }) : null,
				],
			}) : null,
			children,
		],
	});
}

export function Button({ variant = "", disabled = false, onClick, children }) {
	const cls = ["tx-button", variant ? "tx-" + variant : ""].filter(Boolean).join(" ");
	return jsx("button", { type: "button", className: cls, disabled, onClick, children });
}

export function Badge({ tone = "", children }) {
	return jsx("span", { className: "tx-tag" + (tone ? " tx-" + tone : ""), children });
}

export function Metric(props) {
	return useKitNode(ui.tile, props);
}

export function Tabs(props) {
	return useKitNode(ui.tabs, props);
}

export function SegmentedControl(props) {
	return useKitNode(ui.segmented, props);
}

export function DateRangeFilter(props) {
	return useKitNode(ui.dateFilter, props, kitUpdate);
}

export function Select(props) {
	return useKitNode(ui.select, props, patchControl("select"));
}

export function Input(props) {
	return useKitNode(ui.input, props, patchControl("input"));
}

export function DataTable(props) {
	return useKitNode(
		(p) => ui.dataTable(withVnodeColumns(p)),
		props,
		(node, p) => kitUpdate(node, withVnodeColumns(p)),
	);
}

export function Chart(props) {
	return useKitNode(ui.chart, props);
}

export function HorizontalBars(props) {
	return useKitNode(ui.bars, props);
}

export function Popover(props) {
	return useKitNode((p) => {
		const content = typeof p.content === "function"
			? (ctx) => toDomIfVnode(p.content(ctx))
			: toDomIfVnode(p.content);
		return ui.popover({ ...p, content });
	}, props);
}

export function Confirm(props) {
	return useKitNode(ui.confirm, props);
}

export function Skeleton(props) {
	return useKitNode(ui.skeleton, props);
}

export function EmptyState(props) {
	return useKitNode((p) => ui.empty({ ...p, action: toDomIfVnode(p.action) }), props);
}

export function Alert({ children }) {
	return jsx("p", { className: "tx-alert", role: "alert", children });
}

export function Status({ children }) {
	return jsx("p", { className: "tx-muted", role: "status", children });
}

export function Icon({ name, size = 16, label = "" }) {
	const paths = ICONS[name] ?? ICONS.info;
	return jsx("svg", {
		viewBox: "0 0 24 24",
		width: String(size),
		height: String(size),
		fill: "none",
		stroke: "currentColor",
		"stroke-width": "1.75",
		"stroke-linecap": "round",
		"stroke-linejoin": "round",
		role: label ? "img" : null,
		"aria-label": label || null,
		"aria-hidden": label ? null : "true",
		children: paths.map((d) => jsx("path", { d })),
	});
}

export function useTedixContext() {
	const [ctx, setCtx] = useState(null);
	const [error, setError] = useState(null);
	useEffect(() => {
		let active = true;
		window.tedix.call("context").then(
			(res) => { if (active) setCtx(res); },
			(err) => { if (active) setError(err); }
		);
		return () => { active = false; };
	}, []);
	return { context: ctx, error, loading: !ctx && !error };
}

export function useFocusAnchor(focus) {
	useEffect(() => {
		if (window.tedix && typeof window.tedix.reportFocus === "function") {
			window.tedix.reportFocus(focus || null);
		}
	}, [focus?.anchor, focus?.label, focus?.context]);
}
`;
