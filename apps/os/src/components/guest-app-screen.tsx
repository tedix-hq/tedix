import { useEffect, useMemo } from "react";
import { GuestApp, GuestName } from "@/components/guest-app-content";
import { guestCopy } from "@/components/guest-app-copy";
import {
	type GuestPageState,
	identifyGuest,
} from "@/components/guest-app-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";

/** A guest's app once its share session is known, in the organization's words. */
export function GuestAppScreen({
	embedded = false,
	state,
	setState,
	forget,
	back,
}: {
	embedded?: boolean;
	state: GuestPageState;
	setState: (state: GuestPageState) => void;
	/** Drops the stored share session after the server refuses it. */
	forget: () => void;
	/** Returns to the shared workspace the app was opened from. */
	back?: { label: string; onBack: () => void };
}) {
	const organization =
		state.status === "ready" || state.status === "identify"
			? state.share.organization
			: null;
	const { locale, t } = useMemo(() => guestCopy(organization), [organization]);
	useEffect(() => {
		document.documentElement.lang = locale;
	}, [locale]);

	if (state.status === "loading")
		return (
			<main
				className="mx-auto grid min-h-dvh w-full max-w-5xl place-items-center p-4"
				aria-busy
			>
				<Text as="p" role="body" tone="secondary" className="m-0">
					{t("share_opening_app")}
				</Text>
			</main>
		);
	if (state.status === "unavailable")
		return (
			<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center p-4">
				<Alert variant="destructive">
					<AlertTitle>{t("share_link_unavailable")}</AlertTitle>
					<AlertDescription>
						{t("share_link_unavailable_hint")}
					</AlertDescription>
				</Alert>
			</main>
		);
	if (state.status === "identify")
		return (
			<GuestName
				t={t}
				embedded={embedded}
				appName={state.app.app.name}
				back={
					back ??
					(embedded
						? undefined
						: {
								label:
									state.app.app.workspaceName ??
									state.share.organization?.name ??
									state.app.app.name,
								onBack: () => window.history.back(),
							})
				}
				onContinue={async (guestName) => {
					try {
						setState(await identifyGuest(state, guestName));
					} catch {
						forget();
						setState({ status: "unavailable" });
					}
				}}
			/>
		);
	return (
		<GuestApp
			state={state}
			t={t}
			locale={locale}
			back={back}
			embedded={embedded}
		/>
	);
}
