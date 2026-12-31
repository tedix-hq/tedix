import type { GuestShare } from "@/components/guest-app-state";
import { useEffect, useRef } from "react";
import { guestCopy } from "@/components/guest-app-copy";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";

export function SharePreviewUnavailable({
	notInvited,
}: {
	notInvited: boolean;
}) {
	return (
		<Alert variant="warning" data-share-preview-unavailable>
			<AlertTitle>
				{notInvited
					? "Only invited people can open this link"
					: "This link can't be opened right now"}
			</AlertTitle>
			<AlertDescription>
				{notInvited
					? "Add your own email to the invite list to see what they see."
					: "People who open it are told it is unavailable."}
			</AlertDescription>
		</Alert>
	);
}

/**
 * Before the link opens, the organization is unknown: the guest's own
 * browser language picks the words.
 */
export function ShareOpeningScreen() {
	const { t } = guestCopy();
	return (
		<main
			className="mx-auto grid min-h-dvh w-full max-w-5xl place-items-center p-4"
			aria-busy
		>
			<Text as="p" role="body" tone="secondary" className="m-0">
				{t("share_opening_link")}
			</Text>
		</main>
	);
}

export function ShareArchivedFileScreen() {
	const { t } = guestCopy();
	return (
		<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center p-4">
			<Alert variant="warning">
				<AlertTitle>{t("share_archived_title")}</AlertTitle>
				<AlertDescription>{t("share_archived_hint")}</AlertDescription>
			</Alert>
		</main>
	);
}

/**
 * The connection dropped, so nothing is known about the link. The page opens
 * again by itself once the browser is back online.
 */
export function ShareConnectionLostScreen({
	organization,
	onRetry,
}: {
	/** Known only when this page had already opened the link. */
	organization?: GuestShare["organization"];
	onRetry: () => void;
}) {
	const { t } = guestCopy(organization);
	const retry = useRef(onRetry);
	useEffect(() => {
		retry.current = onRetry;
	});
	useEffect(() => {
		const again = () => retry.current();
		window.addEventListener("online", again);
		return () => window.removeEventListener("online", again);
	}, []);
	return (
		<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center p-4">
			<Alert variant="warning" data-share-connection-lost>
				<AlertTitle>{t("share_connection_lost")}</AlertTitle>
				<AlertDescription>{t("share_connection_lost_hint")}</AlertDescription>
				<Button
					size="sm"
					variant="outline"
					className="mt-2 justify-self-start"
					onClick={onRetry}
				>
					{t("share_check_again")}
				</Button>
			</Alert>
		</main>
	);
}

export function ShareUnavailableScreen({
	signedIn,
	onRetry,
}: {
	signedIn: boolean;
	/** Opens the link again, for a person who was just given access. */
	onRetry?: () => void;
}) {
	const { t } = guestCopy();
	return (
		<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center p-4">
			<Alert variant="destructive" data-share-unavailable>
				<AlertTitle>{t("share_link_unavailable")}</AlertTitle>
				<AlertDescription>
					{signedIn
						? t("share_no_access_hint")
						: t("share_link_unavailable_hint")}
				</AlertDescription>
				{onRetry ? (
					<Button
						size="sm"
						variant="outline"
						className="mt-2 justify-self-start"
						onClick={onRetry}
					>
						{t("share_check_again")}
					</Button>
				) : null}
			</Alert>
		</main>
	);
}
