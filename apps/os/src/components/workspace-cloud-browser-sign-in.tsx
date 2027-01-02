import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Text } from "@/components/kumo/text";
import { formatClockTime } from "@/lib/time";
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
	const usedUntil = browser.sharedChat?.signInUntil;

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
		<div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-kumo-line border-b px-3 py-1.5">
			<Text role="caption" tone="secondary" className="min-w-0">
				{!site
					? "Signed in to this site? Keep it for next time."
					: !browser.sharedChat
						? `Your sign-in to ${site} is saved. A Tedi you allowed opens it when you ask in the chat.`
						: usedUntil
							? `The Tedi can use your sign-in to ${site} when you ask in this chat, until ${formatClockTime(usedUntil)}. Everyone who can open the chat sees what it reads and does there.`
							: `Your sign-in to ${site} is saved. Other people can open this chat, so the Tedi uses it here only if you allow it.`}
			</Text>
			{site && browser.sharedChat ? (
				<Button
					size="sm"
					variant={usedUntil ? "ghost" : "secondary"}
					disabled={pending}
					onClick={() => void changeChatUse(!usedUntil)}
				>
					{usedUntil ? "Stop" : "Let Tedi use it in this chat"}
				</Button>
			) : null}
			<Button
				size="sm"
				variant="ghost"
				loading={pending && !open}
				disabled={pending}
				onClick={() =>
					void ask({ type: "sign_in", revision: browser.revision }, (next) => {
						setOffer(next);
						setAllowTedi(next.tediAllowed);
						setOpen(true);
					})
				}
			>
				{site ? "Change" : "Keep me signed in"}
			</Button>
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
				description="Tedix stores this sign-in encrypted for 90 days, for you only. Remove it at any time under Settings, Preferences."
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
								When you ask, or when a schedule you wrote runs, it can read,
								click and fill in forms on {offer?.site} as you, even while your
								computer is off. It never sees your password or cookies.
							</Text>
						</span>
					}
				/>
			</ConfirmDialog>
		</div>
	);
}
