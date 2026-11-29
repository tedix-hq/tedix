import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { continueDesktopOauth } from "@/lib/connections-actions";

export const Route = createFileRoute("/oauth/desktop")({
	component: DesktopOauthPage,
});

function DesktopOauthPage() {
	const started = useRef(false);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		setFailed(!continueDesktopOauth(window));
	}, []);
	return (
		<main className="centered-state" role={failed ? "alert" : "status"}>
			{failed
				? "This connection could not be opened. Try reconnecting the account in Tedix Desktop."
				: "Opening the connection…"}
		</main>
	);
}
