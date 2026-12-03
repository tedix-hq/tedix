/**
 * Compact, zero-network React-compatible JSX runtime (`react`, `react/jsx-runtime`,
 * `react-dom/client`) and Kumo-themed component library (`@tedix/gadget-ui`)
 * injected via `<script type="importmap">` for `.tsx` workspace gadgets.
 *
 * Preserves live DOM nodes (`<input>`, `<select>`, scroll positions) across
 * state updates so interactive filters, searches, and charts never lose focus.
 */

export const TEDIX_REACT_MODULE_SOURCE = `const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_TAGS = new Set(["svg", "g", "path", "rect", "circle", "line", "polyline", "polygon", "text", "defs", "linearGradient", "stop"]);

export const Fragment = Symbol.for("tedix.fragment");

export function createElement(type, props, ...children) {
	const normalized = { ...(props || {}) };
	if (children.length === 1) normalized.children = children[0];
	else if (children.length > 1) normalized.children = children;
	return { $$vnode: true, type, props: normalized, key: normalized.key ?? null };
}

export function createContext(defaultValue) {
	const ctx = {
		_currentValue: defaultValue,
		Provider({ value, children }) {
			const prev = ctx._currentValue;
			ctx._currentValue = value;
			try {
				return children;
			} finally {
				ctx._currentValue = prev;
			}
		},
	};
	return ctx;
}

let activeInstance = null;
let activeHookIndex = 0;

function getHookSlot() {
	if (!activeInstance) throw new Error("Hooks can only run inside a component");
	const idx = activeHookIndex++;
	const hooks = activeInstance.hooks;
	if (idx >= hooks.length) hooks.push({ initialized: false, value: undefined, deps: undefined, cleanup: undefined });
	return hooks[idx];
}

function depsChanged(prev, next) {
	if (!prev || !next || prev.length !== next.length) return true;
	for (let i = 0; i < prev.length; i++) {
		if (!Object.is(prev[i], next[i])) return true;
	}
	return false;
}

export function useState(initial) {
	const slot = getHookSlot();
	const owner = activeInstance;
	if (!slot.initialized) {
		slot.initialized = true;
		slot.value = typeof initial === "function" ? initial() : initial;
	}
	const setState = (updater) => {
		const next = typeof updater === "function" ? updater(slot.value) : updater;
		if (!Object.is(next, slot.value)) {
			slot.value = next;
			owner.root.schedule();
		}
	};
	return [slot.value, setState];
}

export function useReducer(reducer, initialArg, init) {
	const [state, setState] = useState(() => (init ? init(initialArg) : initialArg));
	const dispatch = (action) => setState((prev) => reducer(prev, action));
	return [state, dispatch];
}

export function useRef(initialValue) {
	const slot = getHookSlot();
	if (!slot.initialized) {
		slot.initialized = true;
		slot.value = { current: initialValue };
	}
	return slot.value;
}

export function useMemo(factory, deps) {
	const slot = getHookSlot();
	if (!slot.initialized || depsChanged(slot.deps, deps)) {
		slot.initialized = true;
		slot.deps = deps;
		slot.value = factory();
	}
	return slot.value;
}

export function useCallback(fn, deps) {
	return useMemo(() => fn, deps);
}

export function useEffect(effect, deps) {
	const slot = getHookSlot();
	const owner = activeInstance;
	if (!slot.initialized || depsChanged(slot.deps, deps)) {
		slot.initialized = true;
		slot.deps = deps;
		owner.root.pendingEffects.push(() => {
			if (typeof slot.cleanup === "function") {
				try { slot.cleanup(); } catch {}
			}
			slot.cleanup = effect();
		});
	}
}

export function useContext(ctx) {
	return ctx._currentValue;
}

/** True while a component renders, so hook-based helpers can fall back when called directly. */
export function __isRendering() {
	return activeInstance !== null;
}

/** Run fn outside the current component so nested direct calls cannot claim its hook slots. */
export function __untracked(fn) {
	const prevInst = activeInstance;
	const prevIdx = activeHookIndex;
	activeInstance = null;
	try {
		return fn();
	} finally {
		activeInstance = prevInst;
		activeHookIndex = prevIdx;
	}
}

function flattenChildren(raw, out = []) {
	if (raw == null || typeof raw === "boolean") return out;
	if (Array.isArray(raw)) {
		for (const item of raw) flattenChildren(item, out);
		return out;
	}
	if (typeof raw === "object" && raw.$$vnode && raw.type === Fragment) {
		flattenChildren(raw.props?.children, out);
		return out;
	}
	out.push(raw);
	return out;
}

function eventName(dom, key) {
	const ev = key.slice(2).toLowerCase();
	return ev === "change" && (dom.tagName === "INPUT" || dom.tagName === "TEXTAREA") && dom.type !== "checkbox" && dom.type !== "radio" && dom.type !== "date" && dom.type !== "month" && dom.type !== "week" ? "input" : ev;
}

function applyProps(dom, nextProps, prevProps, isSvg) {
	const prev = prevProps || {};
	const next = nextProps || {};
	for (const k of Object.keys(prev)) {
		if (k === "children" || k === "key" || k === "ref" || k in next) continue;
		if (k.startsWith("on") && typeof prev[k] === "function") {
			dom.removeEventListener(eventName(dom, k), prev[k]);
		} else if (k === "className" || k === "class") {
			dom.removeAttribute("class");
		} else if (k === "style") {
			dom.removeAttribute("style");
		} else {
			dom.removeAttribute(k);
		}
	}
	for (const [k, v] of Object.entries(next)) {
		if (k === "children" || k === "key") continue;
		if (k === "ref") {
			if (typeof v === "function") v(dom);
			else if (v && typeof v === "object") v.current = dom;
			continue;
		}
		if (k.startsWith("on") && (typeof v === "function" || typeof prev[k] === "function")) {
			if (prev[k] !== v) {
				const ev = eventName(dom, k);
				if (typeof prev[k] === "function") dom.removeEventListener(ev, prev[k]);
				if (typeof v === "function") dom.addEventListener(ev, v);
			}
			continue;
		}
		if (k === "className" || k === "class") {
			if (v) dom.setAttribute("class", String(v));
			else dom.removeAttribute("class");
			continue;
		}
		if (k === "style" && v && typeof v === "object") {
			dom.removeAttribute("style");
			for (const [sk, sv] of Object.entries(v)) {
				if (sv == null) continue;
				if (sk.startsWith("--")) dom.style.setProperty(sk, String(sv));
				else dom.style[sk] = String(sv);
			}
			continue;
		}
		if (k === "value" && ("value" in dom) && !isSvg) {
			const str = v == null ? "" : String(v);
			if (dom.value !== str) dom.value = str;
			continue;
		}
		if (k === "checked" && ("checked" in dom)) {
			dom.checked = Boolean(v);
			continue;
		}
		if (k === "disabled" && ("disabled" in dom)) {
			dom.disabled = Boolean(v);
			continue;
		}
		if (v == null || v === false) dom.removeAttribute(k);
		else dom.setAttribute(k, v === true ? "" : String(v));
	}
}

export function __createRoot(container) {
	const root = {
		container,
		vnode: null,
		instances: new Map(),
		seenInstances: new Set(),
		pendingEffects: [],
		scheduled: false,
		schedule() {
			if (this.scheduled) return;
			this.scheduled = true;
			queueMicrotask(() => {
				this.scheduled = false;
				this.commit();
			});
		},
		render(vnode) {
			this.vnode = vnode;
			this.commit();
		},
		unmount() {
			for (const inst of this.instances.values()) {
				for (const h of inst.hooks) {
					if (typeof h.cleanup === "function") {
						try { h.cleanup(); } catch {}
					}
				}
			}
			this.instances.clear();
			this.container.replaceChildren();
		},
		commit() {
			this.seenInstances = new Set();
			this.pendingEffects = [];
			reconcileChildren(this, this.container, [this.vnode], "root", false);
			for (const [id, inst] of this.instances.entries()) {
				if (!this.seenInstances.has(id)) {
					for (const h of inst.hooks) {
						if (typeof h.cleanup === "function") {
							try { h.cleanup(); } catch {}
						}
					}
					this.instances.delete(id);
				}
			}
			const effects = this.pendingEffects.slice();
			this.pendingEffects = [];
			for (const run of effects) run();
		},
	};
	return root;
}

function expandToDomDescriptors(root, item, path, out) {
	if (item == null || typeof item === "boolean") return;
	if (typeof item === "string" || typeof item === "number") {
		out.push({ kind: "text", text: String(item), path });
		return;
	}
	if (typeof Node !== "undefined" && item instanceof Node) {
		out.push({ kind: "dom", node: item, path });
		return;
	}
	if (Array.isArray(item)) {
		item.forEach((sub, idx) => expandToDomDescriptors(root, sub, path + "." + idx, out));
		return;
	}
	if (item.$$vnode) {
		if (item.type === Fragment) {
			flattenChildren(item.props?.children).forEach((sub, idx) =>
				expandToDomDescriptors(root, sub, path + ".f" + idx, out)
			);
			return;
		}
		if (typeof item.type === "function") {
			const id = path + ":" + (item.type.name || "fn") + ":" + (item.key ?? "");
			let inst = root.instances.get(id);
			if (!inst || inst.type !== item.type) {
				inst = { type: item.type, hooks: [], root };
				root.instances.set(id, inst);
			}
			root.seenInstances.add(id);
			const prevInst = activeInstance;
			const prevIdx = activeHookIndex;
			activeInstance = inst;
			activeHookIndex = 0;
			let rendered;
			try {
				rendered = item.type(item.props || {});
			} finally {
				activeInstance = prevInst;
				activeHookIndex = prevIdx;
			}
			expandToDomDescriptors(root, rendered, id + ">", out);
			return;
		}
		if (typeof item.type === "string") {
			out.push({ kind: "element", vnode: item, path });
		}
	}
}

function reconcileChildren(root, parentDom, rawItems, basePath, parentSvg) {
	const descriptors = [];
	flattenChildren(rawItems).forEach((item, i) => {
		const keyPart = item && typeof item === "object" && item.key != null ? "k:" + item.key : String(i);
		expandToDomDescriptors(root, item, basePath + "/" + keyPart, descriptors);
	});

	const existing = Array.from(parentDom.childNodes);
	const nextNodes = [];

	descriptors.forEach((desc, idx) => {
		const cur = existing[idx];
		if (desc.kind === "text") {
			if (cur && cur.nodeType === 3) {
				if (cur.nodeValue !== desc.text) cur.nodeValue = desc.text;
				nextNodes.push(cur);
			} else {
				nextNodes.push(document.createTextNode(desc.text));
			}
			return;
		}
		if (desc.kind === "dom") {
			nextNodes.push(desc.node);
			return;
		}
		const tag = desc.vnode.type;
		const isSvg = parentSvg || SVG_TAGS.has(tag);
		let elNode;
		if (cur && cur.nodeType === 1 && cur.tagName.toLowerCase() === tag.toLowerCase() && cur.__tedixVProps !== undefined) {
			elNode = cur;
		} else {
			elNode = isSvg ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
		}
		applyProps(elNode, desc.vnode.props, elNode.__tedixVProps, isSvg);
		elNode.__tedixVProps = desc.vnode.props;
		reconcileChildren(root, elNode, desc.vnode.props?.children, desc.path, isSvg);
		nextNodes.push(elNode);
	});

	// Place nextNodes in order, then trim: parentDom must end with exactly nextNodes.
	// A displaced child that is not reused later is replaced, never left behind.
	const keep = new Set(nextNodes);
	nextNodes.forEach((node, idx) => {
		const currentAtIdx = parentDom.childNodes[idx];
		if (currentAtIdx === node) return;
		if (currentAtIdx && !keep.has(currentAtIdx)) parentDom.replaceChild(node, currentAtIdx);
		else parentDom.insertBefore(node, currentAtIdx || null);
	});
	while (parentDom.childNodes.length > nextNodes.length) {
		parentDom.removeChild(parentDom.lastChild);
	}
}

export default {
	Fragment,
	createElement,
	createContext,
	useState,
	useReducer,
	useRef,
	useMemo,
	useCallback,
	useEffect,
	useContext,
};
`;

export const TEDIX_JSX_RUNTIME_MODULE_SOURCE = `import { Fragment, createElement } from "react";
export { Fragment };
export function jsx(type, props, key) {
	const next = key !== undefined ? { ...props, key } : (props || {});
	return { $$vnode: true, type, props: next, key: key ?? next.key ?? null };
}
export const jsxs = jsx;
export const jsxDEV = jsx;
export function createElem(type, props, ...children) {
	return createElement(type, props, ...children);
}
`;

export const TEDIX_REACT_DOM_CLIENT_MODULE_SOURCE = `import { __createRoot } from "react";
export function createRoot(container) {
	if (!container) throw new Error("Target container is not a DOM element");
	return __createRoot(container);
}
export default { createRoot };
`;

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
