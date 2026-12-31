import { DEFAULT_OS_LOCALE, setOsLocale } from "@/shared/os-locale";
import { isGermanOsLocale } from "@/shared/os-copy-de";

/** The sandbox cannot read the host's personal preferences directly. */
export function initializeEditorLocale(bridge: {
	format?: { locale?: () => string };
}) {
	const locale = bridge.format?.locale?.() || DEFAULT_OS_LOCALE;
	setOsLocale(locale);
	document.documentElement.lang = locale;
}

/** Only used on built-in editor chrome, before any file content is mounted. */
export function editorChrome(
	markup: string,
	labels: Readonly<Record<string, string>>,
) {
	if (!isGermanOsLocale()) return markup;
	const translate = (label: string) => {
		if (Object.hasOwn(labels, label)) return labels[label]!;
		const shortcut = / \([^()]*\)$/.exec(label);
		if (!shortcut) return label;
		const name = label.slice(0, shortcut.index);
		return Object.hasOwn(labels, name) ? labels[name] + shortcut[0] : label;
	};
	return markup.replace(
		/( (?:aria-label|title|placeholder)=")([^"]*)(")|(>\s*)([^<>]*?)(\s*)(?=<)/g,
		(_match, attribute, label, quote, before, text, after) =>
			attribute
				? attribute + translate(label) + quote
				: before + translate(text) + after,
	);
}
