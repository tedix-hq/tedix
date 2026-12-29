import { Kbd } from "@/components/kumo/kbd";

export function SearchShortcut() {
	const isApple =
		typeof navigator !== "undefined" &&
		/Mac|iPhone|iPad/.test(navigator.userAgent);
	return (
		<Kbd aria-hidden="true" className="ms-auto max-sm:hidden coarse:hidden">
			{isApple ? "⌘K" : "Ctrl+K"}
		</Kbd>
	);
}
