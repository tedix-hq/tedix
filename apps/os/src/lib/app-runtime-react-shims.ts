/** JSX and DOM entry points for the sandbox's React module. */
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
