import {
	CircleNotch,
	DownloadSimple,
	DotsThree,
	Globe,
	Robot,
	UsersThree,
	Warning,
	X,
} from "@phosphor-icons/react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { CloudBrowserSignIn } from "@/components/workspace-cloud-browser-sign-in";
import { osApi } from "@/lib/api";
import {
	createCloudBrowserPageInput,
	pageSizeForLiveView,
} from "@/lib/cloud-browser-page-input";
import { TEDIX_DESKTOP_DOWNLOAD_URL } from "@/lib/public-links-config";
import { useMediaQuery } from "@/lib/use-media-query";
import { requestWorkspaceCloudBrowser } from "@/lib/workspace-cloud-browser";
import { GuestBrowserViewSchema } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type {
	WorkspaceCloudBrowserAction,
	WorkspaceCloudBrowserStatus,
} from "@tedix/api-contract/schemas/workspace-chat-actions";
import {
	CloudBrowserAskMenu,
	CloudBrowserElementChoice,
	useCloudBrowserAsk,
} from "./cloud-browser-ask";
import { CloudBrowserTouchBar } from "./cloud-browser-touch-bar";
import { CloudBrowserWatchScroll } from "./cloud-browser-watch-scroll";

type BrowserState = Exclude<
	WorkspaceCloudBrowserStatus,
	{ state: "error" | "busy" }
>;
type Command = WorkspaceCloudBrowserAction["command"];
const REFRESH_MS = 3_000;

/** The address to open: a web address as typed, or a search for other words. */
function addressToOpen(typed: string): string | null {
	const value = typed.trim();
	if (!value) return null;
	const explicit = /^[a-z][a-z\d+.-]*:\/\//i.test(value);
	if (!explicit && (/\s/.test(value) || !value.includes(".")))
		return `https://duckduckgo.com/?q=${encodeURIComponent(value)}`;
	const url = explicit ? value : `https://${value}`;
	const parsed = URL.canParse(url) ? new URL(url) : null;
	if (
		!parsed ||
		!/^https?:$/.test(parsed.protocol) ||
		parsed.username ||
		parsed.password
	)
		return null;
	return parsed.href;
}

function hostOf(url: string) {
	return URL.canParse(url) ? new URL(url).hostname : url;
}

export function WorkspaceCloudBrowserApp({
	workspaceId,
	conversationId,
	presentation,
	onClose,
}: {
	workspaceId: string;
	conversationId: string;
	presentation?: string;
	/** Set where this fills the screen, so its toolbar closes it. */
	onClose?: () => void;
}) {
	const [address, setAddress] = useState("");
	const [status, setStatus] = useState<BrowserState>();
	const [message, setMessage] = useState("");
	const [pending, setPending] = useState(false);
	/** The address being opened, or the one that failed to open. */
	const [opening, setOpening] = useState("");
	const [reload, setReload] = useState(0);
	const [downloadHelp, setDownloadHelp] = useState(false);

	async function request(
		command: Command,
		signal?: AbortSignal,
	): Promise<WorkspaceCloudBrowserStatus> {
		return requestWorkspaceCloudBrowser(
			{ workspaceId, conversationId },
			command,
			signal,
		);
	}

	const touch = useMediaQuery("(pointer: coarse)");
	const [touchNote, setTouchNote] = useState("");
	const pageInput = useMemo(
		() =>
			createCloudBrowserPageInput(async () => {
				for (let attempt = 0; attempt < 5; attempt++) {
					const next = await request({ type: "status", connect: true });
					const view =
						next.state === "person"
							? GuestBrowserViewSchema.safeParse(next.view)
							: undefined;
					if (view?.success) return view.data.url;
					if (next.state !== "busy") break;
					await new Promise((resolve) => setTimeout(resolve, 400));
				}
				throw new Error("The person is not in control");
			}),
		[workspaceId, conversationId],
	);

	useEffect(() => {
		if (pending) return;
		const abort = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let revision: string | undefined;
		let asking = false;
		// An open browser can hand over or end. A new presentation also
		// restarts the lookup, even if the previous browser was closed.
		let open = false;
		async function refresh() {
			timer = undefined;
			asking = true;
			open = false;
			try {
				const next = await request(
					{ type: "status", connect: true, viewRevision: revision },
					abort.signal,
				);
				if (abort.signal.aborted) return;
				if (next.state === "error") {
					setStatus(undefined);
					setMessage(next.message);
					return;
				}
				if (next.state === "closed") {
					revision = undefined;
					setStatus(next);
				} else if (next.state === "busy") {
					open = true;
				} else {
					open = true;
					const view = GuestBrowserViewSchema.safeParse(next.view);
					const reuse = revision === next.revision;
					revision = view.success || reuse ? next.revision : undefined;
					setStatus((previous) => ({
						...next,
						view: view.success
							? view.data
							: reuse && previous?.state === next.state
								? previous.view
								: undefined,
					}));
				}
			} catch {
				if (abort.signal.aborted) return;
				setStatus(undefined);
				revision = undefined;
				setMessage("The cloud browser connection was interrupted.");
				open = true;
			} finally {
				asking = false;
			}
			// A page nobody looks at asks again when it is shown.
			if (!abort.signal.aborted && open && !document.hidden)
				timer = setTimeout(refresh, REFRESH_MS);
		}
		const onShown = () => {
			if (!document.hidden && !asking && !timer) void refresh();
		};
		document.addEventListener("visibilitychange", onShown);
		void refresh();
		return () => {
			abort.abort();
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", onShown);
		};
	}, [conversationId, pending, presentation, reload, workspaceId]);

	async function change(
		command: Exclude<Command, { type: "status" }>,
		approvalId?: string,
	) {
		setPending(true);
		setMessage("");
		// Remove the interactive connection before asking the runtime to hand over.
		setStatus((previous) =>
			previous && previous.state !== "closed"
				? { ...previous, view: undefined }
				: previous,
		);
		try {
			if (command.type === "give" && approvalId) {
				await osApi.tediApprovals.resolve({
					id: approvalId,
					status: "approved",
					resolution:
						"Finished the browser step and returned control to the tedi.",
				});
			}
			const result = await request(command);
			if (result.state === "error") setMessage(result.message);
			else if (result.state === "busy")
				setMessage(
					"The Tedi is finishing a browser action. Try again in a moment.",
				);
			else setStatus(result);
		} catch {
			setMessage("The browser change could not be completed. Try again.");
		} finally {
			setPending(false);
		}
	}

	const active = status && status.state !== "closed" ? status : undefined;
	const closed = status?.state === "closed";
	const openAddress = (event?: FormEvent) => {
		event?.preventDefault();
		const url = addressToOpen(address);
		if (!url) {
			setMessage("Enter a web address, for example example.com.");
			return;
		}
		setOpening(url);
		setDownloadHelp(false);
		void change({ type: "open", url });
	};
	const reconnect = () => {
		setMessage("");
		setReload((value) => value + 1);
	};
	const failed = Boolean(message) && !pending && !active?.view;
	const openingHost = pending && opening && !active ? hostOf(opening) : "";
	const controlledView =
		!pending && active?.state === "person" && !active.privatePreview
			? active.view?.url
			: undefined;
	const usesTouch = touch && Boolean(controlledView);
	const viewArea = useRef<HTMLDivElement>(null);
	const ask = useCloudBrowserAsk(pageInput, controlledView, onClose);
	useEffect(() => {
		const area = viewArea.current;
		if (!controlledView || !area) return;
		let timer: ReturnType<typeof setTimeout>;
		// Also reports the first size.
		const sizes = new ResizeObserver(() => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				// A page that cannot be sized still shows, cut off as before.
				void pageInput.fit(area.clientWidth, area.clientHeight).catch(() => {});
			}, 400);
		});
		sizes.observe(area);
		return () => {
			clearTimeout(timer);
			sizes.disconnect();
			pageInput.close();
			setTouchNote("");
		};
	}, [controlledView, pageInput]);
	// A person in control sizes the page from here; a tedi's page is sized by
	// Tedix, so watching it never needs a connection into the page.
	const watching =
		!pending &&
		(active?.state === "tedi" || active?.privatePreview) &&
		Boolean(active.view);
	// Another page needs its own size, even in the same browser.
	const presentedRevision = active?.presentationRevision;
	const onePage =
		active?.view !== undefined &&
		new URL(active.view.url).searchParams.get("mode") === "tab";
	useEffect(() => {
		const area = viewArea.current;
		if (!watching || !area) return;
		const abort = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		// Also reports the first size.
		const sizes = new ResizeObserver(() => {
			clearTimeout(timer);
			timer = setTimeout(async () => {
				const fit = pageSizeForLiveView(
					area.clientWidth,
					area.clientHeight,
					onePage,
				);
				// A browser busy with another request takes the size on a later try.
				for (let attempt = 0; fit && attempt < 3; attempt++) {
					const next = await request(
						{ type: "status", fit },
						abort.signal,
					).catch(() => undefined);
					if (abort.signal.aborted || next?.state !== "busy") return;
					await new Promise((resolve) => setTimeout(resolve, 1_000));
				}
			}, 400);
		});
		sizes.observe(area);
		return () => {
			clearTimeout(timer);
			sizes.disconnect();
			abort.abort();
		};
	}, [watching, onePage, presentedRevision, workspaceId, conversationId]);
	async function runTouch(action: () => Promise<unknown>) {
		setTouchNote("");
		try {
			if ((await action()) !== "none") return true;
			setTouchNote("Tap a field in the page first, then type here.");
		} catch {
			setTouchNote("The page did not answer. Reload the browser view.");
		}
		return false;
	}
	return (
		<section
			aria-label="Cloud browser"
			className="flex h-full min-h-0 min-w-0 flex-col"
		>
			<div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-kumo-line border-b px-2 py-1.5 coarse:min-h-12 max-sm:min-h-12">
				{onClose ? (
					<Button
						aria-label="Back to chat"
						size="icon-sm"
						variant="ghost"
						onClick={onClose}
					>
						<X aria-hidden />
					</Button>
				) : null}
				{active || openingHost ? (
					<div className="type-tedix-caption flex min-h-8 min-w-0 flex-[1_1_13rem] items-start gap-2 rounded-2xl bg-kumo-tint px-3 py-2">
						<span className="flex h-lh shrink-0 items-center text-kumo-subtle">
							{active?.state === "tedi" && !active.privatePreview ? (
								<Robot aria-hidden size={16} />
							) : (
								<Globe aria-hidden size={16} />
							)}
						</span>
						<span className="min-w-0 wrap-anywhere">
							{active?.privatePreview
								? "Private draft preview"
								: active?.state === "tedi"
									? "Tedi is working"
									: openingHost || active?.view?.host || "You have control"}
							{active?.state === "person" &&
							!active.privatePreview &&
							!active.signedInSite &&
							!active.approvalId ? (
								<span className="block text-kumo-subtle">
									Ask Tedi in chat to use this browser.
								</span>
							) : null}
						</span>
					</div>
				) : (
					<form className="min-w-0 flex-1" onSubmit={openAddress}>
						<Input
							aria-label="Search or enter address"
							className="!h-8 rounded-full bg-kumo-tint px-4"
							value={address}
							onChange={(event) => setAddress(event.target.value)}
							placeholder="Search or enter address"
							maxLength={2000}
							autoCapitalize="off"
							autoComplete="off"
							autoCorrect="off"
							spellCheck={false}
							inputMode="url"
							enterKeyHint="go"
							disabled={pending || !closed}
							// The person opened this tab to type an address.
							autoFocus
						/>
					</form>
				)}
				{active ? (
					<div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
						{active.sharedChat ? (
							<span
								title="Other people can open this chat. Only you see this browser. What Tedi reads or does here appears in the chat."
								className="type-tedix-caption mr-1 inline-flex items-center gap-1 rounded-full border border-kumo-line px-2 py-0.5 text-kumo-subtle"
							>
								<UsersThree aria-hidden size={15} />
								Shared chat
							</span>
						) : null}
						{active.signedInSite || active.privatePreview ? null : (
							<Button
								size="sm"
								variant={active.state === "person" ? "secondary" : "default"}
								disabled={pending}
								onClick={() =>
									void change(
										{
											type: active.state === "person" ? "give" : "take",
											revision: active.revision,
										},
										active.approvalId,
									)
								}
							>
								{active.state === "tedi"
									? "Take control"
									: active.approvalId
										? "Let Tedi continue"
										: "Give control"}
							</Button>
						)}
						{active.privatePreview ? null : <CloudBrowserAskMenu ask={ask} />}
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										aria-label="Browser menu"
										size="icon-sm"
										variant="ghost"
									/>
								}
							>
								<DotsThree aria-hidden />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								<DropdownMenuItem disabled={pending} onClick={reconnect}>
									Reload
								</DropdownMenuItem>
								<DropdownMenuItem onClick={() => setDownloadHelp(true)}>
									Download a file
								</DropdownMenuItem>
								{usesTouch ? (
									<DropdownMenuItem
										onClick={() => void runTouch(pageInput.clear)}
									>
										Clear the tapped field
									</DropdownMenuItem>
								) : null}
								<DropdownMenuItem
									disabled={pending}
									onClick={() =>
										void change({ type: "close", revision: active.revision })
									}
								>
									Close this browser
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				) : null}
			</div>
			{active?.state === "person" && !active.privatePreview && !pending ? (
				<CloudBrowserSignIn
					key={active.revision}
					browser={active}
					request={request}
					onKept={({ site }) =>
						setStatus((previous) =>
							previous && previous.state !== "closed"
								? { ...previous, signedInSite: site }
								: previous,
						)
					}
				/>
			) : null}
			{active && downloadHelp ? (
				<div className="type-tedix-caption flex shrink-0 items-start gap-2 border-kumo-line border-b bg-kumo-tint px-3 py-2">
					<p
						role="status"
						className="flex min-w-0 flex-1 items-start gap-2 py-1"
					>
						<span className="flex h-lh shrink-0 items-center text-kumo-subtle">
							<DownloadSimple aria-hidden size={16} />
						</span>
						<span>
							Open the page in Tedix Desktop and choose{" "}
							<strong>Save to workspace Files</strong>.
						</span>
					</p>
					<Button
						aria-label="Dismiss download tip"
						size="icon-sm"
						variant="ghost"
						onClick={() => setDownloadHelp(false)}
					>
						<X aria-hidden />
					</Button>
				</div>
			) : null}
			{ask.note ? (
				<p
					role="status"
					className="type-tedix-caption shrink-0 border-kumo-line border-b px-3 py-1.5"
				>
					{ask.note}
				</p>
			) : null}
			<div ref={viewArea} className="relative min-h-0 flex-1">
				{active?.view && !pending ? (
					<iframe
						key={`view:${active.revision}`}
						src={active.view.url}
						title="Cloud browser Live View"
						className="absolute inset-0 size-full border-0"
						referrerPolicy="no-referrer"
						sandbox="allow-scripts allow-same-origin"
						// The scroll layer over a watched page takes the keys.
						tabIndex={watching ? -1 : undefined}
					/>
				) : (
					<div className="absolute inset-0 grid justify-items-center [place-content:safe_center] gap-3 overflow-auto p-6 text-center">
						{failed ? (
							<>
								<Warning aria-hidden className="size-8 text-kumo-subtle" />
								<Text role="body">
									{opening
										? "Couldn’t open the page"
										: "The browser is not available"}
								</Text>
								<p role="status" className="type-tedix-caption max-w-xs">
									{message}
								</p>
								<Button
									size="sm"
									variant="secondary"
									onClick={opening && closed ? () => openAddress() : reconnect}
								>
									Try again
								</Button>
							</>
						) : pending || !status || active ? (
							<>
								<CircleNotch
									aria-hidden
									className="size-6 text-kumo-subtle motion-safe:animate-spin"
								/>
								<p
									role="status"
									className="type-tedix-caption text-kumo-subtle"
								>
									{openingHost ? "Opening page…" : "Connecting…"}
								</p>
							</>
						) : (
							<>
								<span className="grid size-12 place-items-center rounded-2xl bg-kumo-tint text-kumo-subtle">
									<Globe aria-hidden size={25} />
								</span>
								<Text role="section">Open a website beside your chat</Text>
								<Text
									role="caption"
									tone="secondary"
									className="max-w-64 text-pretty"
								>
									Open a page, then ask Tedi in chat to use it. If a site won’t
									open here, try{" "}
									<Link
										href={TEDIX_DESKTOP_DOWNLOAD_URL}
										target="_blank"
										rel="noopener noreferrer"
									>
										Tedix Desktop
									</Link>
									.
								</Text>
							</>
						)}
					</div>
				)}
				{watching && active ? (
					<CloudBrowserWatchScroll
						key={active.revision}
						scroll={(deltaY) =>
							request({ type: "scroll", revision: active.revision, deltaY })
						}
					/>
				) : null}
				{ask.choosing ? <CloudBrowserElementChoice {...ask.choosing} /> : null}
			</div>
			{usesTouch && !ask.choosing ? (
				<CloudBrowserTouchBar
					input={pageInput}
					note={touchNote}
					run={runTouch}
				/>
			) : null}
		</section>
	);
}
