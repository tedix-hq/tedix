import { CheckCircle, Key } from "@phosphor-icons/react";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Text } from "@/components/kumo/text";
import type {
	WorkspaceCloudBrowserAction,
	WorkspaceCloudBrowserStatus,
} from "@tedix/api-contract/schemas/workspace-chat-actions";

type OpenBrowser = Extract<
	WorkspaceCloudBrowserStatus,
	{ state: "person" | "tedi" }
>;
type Command = WorkspaceCloudBrowserAction["command"];
type SignIn = NonNullable<OpenBrowser["signIn"]>;

/**
 * Below the address while the person controls the browser: keep the sign-in of
 * the page that is open, and choose whether this Tedi may use it.
 */
export function CloudBrowserSignIn({
	browser,
	request,
	onKept,
	onChatUse,
}: {
	browser: OpenBrowser;
	request: (command: Command) => Promise<WorkspaceCloudBrowserStatus>;
	onKept: (signIn: SignIn) => void;
	/** The answer to allowing or stopping the sign-in's use in a shared chat. */
	onChatUse: (status: OpenBrowser) => void;
}) {
	const [offer, setOffer] = useState<SignIn>();
	const [open, setOpen] = useState(false);
	const [allowTedi, setAllowTedi] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<Error>();
	const site = browser.signedInSite;
	const allowedHere = browser.sharedChat?.signInAllowed === true;

	async function changeChatUse(allow: boolean) {
		if (!site) return;
		setPending(true);
		setError(undefined);
		try {
			const command = {
				type: "chat_use",
				revision: browser.revision,
				site,
				allow,
			} as const;
			let result = await request(command);
			for (let attempt = 0; result.state === "busy" && attempt < 5; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 400));
				result = await request(command);
			}
			if (result.state === "error") throw new Error(result.message);
			if (result.state !== "person" && result.state !== "tedi")
				throw new Error("The browser is busy. Try again in a moment.");
			onChatUse(result);
		} catch (cause) {
			setError(
				cause instanceof Error
					? cause
					: new Error("The cloud browser did not answer. Try again."),
			);
		} finally {
			setPending(false);
		}
	}

	async function ask(command: Command, done: (signIn: SignIn) => void) {
		setPending(true);
		setError(undefined);
		try {
			let result = await request(command);
			// The view refreshes on its own and holds the browser for a moment.
			for (let attempt = 0; result.state === "busy" && attempt < 5; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 400));
				result = await request(command);
			}
			if (result.state === "error") throw new Error(result.message);
			if (!("signIn" in result) || !result.signIn)
				throw new Error("The browser is busy. Try again in a moment.");
			done(result.signIn);
		} catch (cause) {
			setError(
				cause instanceof Error
					? cause
					: new Error("The cloud browser did not answer. Try again."),
			);
		} finally {
			setPending(false);
		}
	}

	return (
		<div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-kumo-line border-b px-3 py-1">
			<span className="flex min-w-0 flex-1 items-center gap-1.5">
				{site ? (
					<CheckCircle
						aria-hidden
						weight="fill"
						className="shrink-0 text-kumo-success"
					/>
				) : (
					<Key aria-hidden className="shrink-0 text-kumo-subtle" />
				)}
				<Text role="caption" tone="secondary" className="truncate">
					{!site
						? "Signed in here?"
						: allowedHere
							? `Tedi can use ${site} in this chat. Everyone in the chat sees what it does.`
							: `Signed in to ${site}`}
				</Text>
			</span>
			{site && browser.sharedChat ? (
				<Button
					size="sm"
					variant={allowedHere ? "ghost" : "secondary"}
					disabled={pending}
					onClick={() => void changeChatUse(!allowedHere)}
				>
					{allowedHere ? "Stop" : "Let Tedi use it in this chat"}
				</Button>
			) : null}
			{allowedHere ? null : (
				<Button
					size="sm"
					variant="ghost"
					loading={pending && !open}
					disabled={pending}
					onClick={() =>
						void ask(
							{ type: "sign_in", revision: browser.revision },
							(next) => {
								setOffer(next);
								setAllowTedi(next.tediAllowed);
								setOpen(true);
							},
						)
					}
				>
					{site ? "Change" : "Keep me signed in"}
				</Button>
			)}
			{error && !open ? (
				<p role="alert" className="type-tedix-caption w-full">
					{error.message}
				</p>
			) : null}
			<ConfirmDialog
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					setError(undefined);
				}}
				title={`Keep me signed in to ${offer?.site ?? "this site"}?`}
				description="Saved encrypted for 90 days, only for you. Remove it under Settings, Preferences."
				confirmLabel="Keep me signed in"
				pendingLabel="Saving…"
				retryLabel="Try again"
				isPending={pending}
				error={error}
				onConfirm={() =>
					offer &&
					void ask(
						{
							type: "keep",
							revision: browser.revision,
							site: offer.site,
							allowTedi,
						},
						(kept) => {
							setOpen(false);
							onKept(kept);
						},
					)
				}
			>
				<Checkbox
					checked={allowTedi}
					onCheckedChange={(checked) => setAllowTedi(checked === true)}
					disabled={pending}
					label={
						<span className="grid gap-0.5">
							<Text as="span" weight="medium">
								Let this Tedi use it
							</Text>
							<Text as="span" role="caption" tone="secondary">
								It can read, click and fill in forms on {offer?.site} as you,
								when you ask or on a schedule you wrote. It never sees your
								password.
							</Text>
						</span>
					}
				/>
			</ConfirmDialog>
		</div>
	);
}
