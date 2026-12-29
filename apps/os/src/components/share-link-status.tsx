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
	return (
		<main className="mx-auto grid min-h-dvh w-full max-w-xl place-items-center p-4">
			<Alert variant="warning">
				<AlertTitle>Your file is archived</AlertTitle>
				<AlertDescription>
					In Tedix, open Files → Archived and choose Restore from the file’s
					menu.
				</AlertDescription>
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
