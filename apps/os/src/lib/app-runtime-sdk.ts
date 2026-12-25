import kitSource from "../../../../plugins/tedix/skills/tedix-build-app/assets/ui-kit.js?raw";
import { TEDIX_GADGET_UI_MODULE_SOURCE } from "./app-runtime-gadget-ui";
import { TEDIX_DELTA_MODULE_SOURCE } from "@tedix/api-contract/generated/tedix-delta-module";
import { TEDIX_REACT_MODULE_SOURCE } from "./app-runtime-react-module";
import {
	TEDIX_JSX_RUNTIME_MODULE_SOURCE,
	TEDIX_REACT_DOM_CLIENT_MODULE_SOURCE,
} from "./app-runtime-react-shims";

/**
 * Zero-network ES module sources injected into the gadget sandbox `<script type="importmap">`.
 * Every specifier resolves to an immutable `data:text/javascript;base64,...` URL so apps
 * import `tedix:ui`, `tedix:charts`, `tedix:icons` and `tedix:delta` with zero external
 * network access. The app host gives server code the same `tedix:delta`.
 */

export const TEDIX_UI_MODULE_SOURCE = `${kitSource}
export { ui };
export const {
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
} = ui;
export default ui;
`;

export const TEDIX_CHARTS_MODULE_SOURCE = `import { ui } from "tedix:ui";
export const chart = (options) => ui.chart(options);
export const lineChart = (options) => ui.chart({ ...options, type: "line" });
export const areaChart = (options) => ui.chart({ ...options, type: "area" });
export const barChart = (options) => ui.chart({ ...options, type: "bar" });
const comboChart = (options) => ui.chart({ ...options, type: "combo" });
export const horizontalBars = (options) => ui.bars(options);
export default { chart, lineChart, areaChart, barChart, comboChart, horizontalBars };
`;

export const TEDIX_ICONS_MODULE_SOURCE = `const SVG_NS = "http://www.w3.org/2000/svg";

export const ICONS = {
	calendar: ["M8 2v3M16 2v3M3.5 9h17", "M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z"],
	chart: ["M4 19V5M4 19h16", "M8 15l3-4 3 2 4-5"],
	trendUp: ["M3 17l6-6 4 4 7-7", "M15 8h5v5"],
	trendDown: ["M3 7l6 6 4-4 7 7", "M15 16h5v-5"],
	search: ["M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14Z", "M20 20l-3.8-3.8"],
	filter: ["M4 6h16M7 12h10M10 18h4"],
	sort: ["M8 5v14M8 5L5 8M8 5l3 3", "M16 19V5M16 19l-3-3M16 19l3-3"],
	refresh: ["M20 11a8 8 0 1 0 2 5.3", "M20 4v7h-7"],
	download: ["M12 3v12m0 0l-4-4m4 4l4-4", "M4 19h16"],
	externalLink: ["M14 4h6v6", "M10 14L20 4", "M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"],
	check: ["M5 12.5l4.5 4.5L19 7.5"],
	x: ["M6 6l12 12M18 6L6 18"],
	plus: ["M12 5v14M5 12h14"],
	sparkles: ["M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3Z", "M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"],
	alert: ["M12 9v4M12 17h.01", "M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"],
	info: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "M12 11v5M12 8h.01"],
	clock: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "M12 7v5l3 2"],
	users: ["M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2", "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z", "M22 21v-2a4 4 0 0 0-3-3.87", "M16 3.13a4 4 0 0 1 0 7.75"],
	layers: ["M12 3L2 8l10 5 10-5-10-5Z", "M2 12l10 5 10-5", "M2 16l10 5 10-5"],
	sliders: ["M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3", "M2 14h4M10 8h4M18 16h4"],
	chevronRight: ["M9 6l6 6-6 6"],
	chevronDown: ["M6 9l6 6 6-6"],
	arrowLeft: ["M19 12H5m0 0l6-6m-6 6l6 6"],
	arrowRight: ["M5 12h14m0 0l-6-6m6 6l-6 6"],
	inbox: ["M4 5h16l2 9v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-5l2-9Z", "M2 14h6l2 3h4l2-3h6"],
	star: ["M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4 6.1 20.5l1.2-6.5-4.8-4.6 6.6-.9L12 2.5Z"],
	tag: ["M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z", "M7.5 7.5h.01"],
	folder: ["M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z"],
	file: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6Z", "M14 2v6h6"],
	table: ["M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z", "M3 10h18M9 3v18"],
	eye: ["M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"],
	settings: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1Z"],
};

export function icon(name, { size = 16, label = "" } = {}) {
	const paths = ICONS[name] ?? ICONS.info;
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", String(size));
	svg.setAttribute("height", String(size));
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "1.75");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	if (label) {
		svg.setAttribute("role", "img");
		svg.setAttribute("aria-label", label);
	} else {
		svg.setAttribute("aria-hidden", "true");
	}
	for (const d of paths) {
		const path = document.createElementNS(SVG_NS, "path");
		path.setAttribute("d", d);
		svg.append(path);
	}
	return svg;
}

export default { ICONS, icon };
`;

export const BUILTIN_GADGET_MODULES: Readonly<Record<string, string>> = {
	"tedix:ui": TEDIX_UI_MODULE_SOURCE,
	"tedix:charts": TEDIX_CHARTS_MODULE_SOURCE,
	"tedix:icons": TEDIX_ICONS_MODULE_SOURCE,
	"tedix:delta": TEDIX_DELTA_MODULE_SOURCE,
	react: TEDIX_REACT_MODULE_SOURCE,
	"react/jsx-runtime": TEDIX_JSX_RUNTIME_MODULE_SOURCE,
	"react-dom/client": TEDIX_REACT_DOM_CLIENT_MODULE_SOURCE,
	"@tedix/gadget-ui": TEDIX_GADGET_UI_MODULE_SOURCE,
};
