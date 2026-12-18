import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { Loader } from "@/components/kumo/loader";
import { continueDesktopOauth } from "@/lib/connections-actions";
import { useDocumentTitle } from "@/lib/use-document-title";

export const Route = createFileRoute("/oauth/desktop")({
	component: DesktopOauthPage,
});

function DesktopOauthPage() {
	useDocumentTitle("Open connection");
	const started = useRef(false);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		setFailed(!continueDesktopOauth(window));
	}, []);
	return (
		<main className="centered-state">
			{failed ? (
				<Alert
					variant="destructive"
					title="This connection could not be opened"
				>
					<AlertDescription>
						Go to <Link href="/account/connections">Connections</Link> to try
						reconnecting your account.
					</AlertDescription>
				</Alert>
			) : (
				<div className="flex items-center gap-2" role="status">
					<Loader aria-hidden="true" />
					<span>Opening the connection…</span>
				</div>
			)}
		</main>
	);
}
