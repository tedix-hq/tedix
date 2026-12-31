import { type ComponentType, type ReactNode, useEffect, useState } from "react";

/**
 * A part of a page in its own file that the rest works without, such as the
 * approvals bell. A plain `lazy` throws when the file cannot be fetched, which
 * takes the whole page with it offline. Offline this shows `offline` in its
 * place and asks again when the connection is back. A failure with a
 * connection still throws, so the reload for an updated app happens.
 */
export function optionalLazy<Props extends object>(
	load: () => Promise<ComponentType<Props>>,
	{ loading, offline }: { loading?: ReactNode; offline?: ReactNode } = {},
) {
	let Ready: ComponentType<Props> | undefined;
	return function OptionalPart(props: Props) {
		const [Body, setBody] = useState(() => Ready);
		const [failure, setFailure] = useState<{ error: unknown }>();
		useEffect(() => {
			if (Body) return;
			let gone = false;
			const fetchBody = () =>
				void load().then(
					(loaded) => {
						Ready = loaded;
						if (!gone) setBody(() => loaded);
					},
					(error: unknown) => {
						if (!gone) setFailure({ error });
					},
				);
			fetchBody();
			window.addEventListener("online", fetchBody);
			return () => {
				gone = true;
				window.removeEventListener("online", fetchBody);
			};
		}, [Body]);
		if (Body) return <Body {...props} />;
		if (!failure) return loading ?? null;
		if (navigator.onLine) throw failure.error;
		return offline ?? null;
	};
}
