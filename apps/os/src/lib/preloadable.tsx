import { type ComponentType, lazy, useState } from "react";

/**
 * A page body in its own file that a route loader fetches ahead with
 * `preload`. Once the file is here the body draws at once. A plain `lazy`
 * still shows its placeholder first, and React keeps any placeholder on
 * screen for 300 ms.
 */
export function preloadable<Props extends object>(
	load: () => Promise<ComponentType<Props>>,
) {
	let Ready: ComponentType<Props> | undefined;
	const preload = async () => {
		Ready ??= await load();
	};
	const Waiting = lazy(async () => ({ default: await load() }));
	function PageBody(props: Props) {
		// The choice is kept while mounted, so a file that lands later never
		// remounts what the person is using.
		const [Body] = useState(() => Ready ?? Waiting);
		return <Body {...props} />;
	}
	return Object.assign(PageBody, { preload });
}
