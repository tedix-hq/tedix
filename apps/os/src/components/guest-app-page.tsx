import { useEffect, useRef, useState } from "react";
import { GuestAppScreen } from "@/components/guest-app-screen";
import {
	forgetGuest,
	type GuestPageState,
	redeemGuestApp,
} from "@/components/guest-app-state";
import { followDeviceTheme } from "@/lib/theme";

/** Opens a legacy share link outside the signed-in OS layout. */
export function GuestAppPage() {
	const [state, setState] = useState<GuestPageState>({ status: "loading" });
	// One redemption survives StrictMode's effect replay: the first run strips
	// the fragment, so the replay finds nothing to redeem.
	const opening = useRef<Promise<GuestPageState> | null>(null);

	useEffect(() => followDeviceTheme(), []);

	useEffect(() => {
		let alive = true;
		const token = new URLSearchParams(window.location.hash.slice(1)).get(
			"token",
		);
		window.history.replaceState(
			window.history.state,
			"",
			window.location.pathname + window.location.search,
		);
		if (!opening.current) {
			if (!token) {
				setState({ status: "unavailable" });
				return;
			}
			opening.current = redeemGuestApp(token).catch((): GuestPageState => {
				forgetGuest();
				return { status: "unavailable" };
			});
		}
		void opening.current.then((next) => {
			if (alive) setState(next);
		});
		return () => {
			alive = false;
		};
	}, []);

	return (
		<GuestAppScreen state={state} setState={setState} forget={forgetGuest} />
	);
}
