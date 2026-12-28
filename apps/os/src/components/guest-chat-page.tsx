/**
 * The page a chat guest link opens, without an account: the chat as it is
 * written, and a message box whose sends wait for the person who shared it.
 */

import type { GuestChatView } from "@tedix/api-contract/schemas/os-guest-chat";
import { useEffect, useRef, useState } from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { LoadingArea } from "@/components/loading-area";
import { ShareRequestError, shareRequest } from "@/lib/share-session-refresh";
import { followDeviceTheme } from "@/lib/theme";
import { absoluteTime } from "@/lib/time";

const POLL_MS = 2_000;
/** This browser's session, kept so a reload does not lose the one link. */
const SESSION_KEY = "tedix:guest-chat-session";

type Page =
	| { status: "loading" }
	| { status: "unavailable" }
	| { status: "open"; view: GuestChatView };

const gone = (error: unknown) =>
	error instanceof ShareRequestError && error.status === 404;

interface Stored {
	/** The link secret that opened it: the same link never opens twice. */
	link: string;
	session: string;
}

function stored(): Stored | null {
	try {
		return JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null");
	} catch {
		return null;
	}
}

function forget() {
	try {
		localStorage.removeItem(SESSION_KEY);
	} catch {
		// Nothing was stored.
	}
}

/** Opens a new link once, or takes up the session this browser already holds. */
async function openSession(linkToken: string | null): Promise<string | null> {
	const held = stored();
	if (!linkToken || held?.link === linkToken) return held?.session ?? null;
	const { sessionToken } = (await shareRequest("/api/os-shared/chat/open", {
		token: linkToken,
	})) as { sessionToken: string };
	try {
		localStorage.setItem(
			SESSION_KEY,
			JSON.stringify({ link: linkToken, session: sessionToken }),
		);
	} catch {
		// Without storage the link works until this tab reloads.
	}
	return sessionToken;
}

export function GuestChatPage() {
	const [page, setPage] = useState<Page>({ status: "loading" });
	const [session, setSession] = useState<string | null>(null);
	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	// One open survives StrictMode's effect replay.
	const opening = useRef<Promise<string | null> | null>(null);
	const refresh = useRef<() => void>(() => {});

	useEffect(() => followDeviceTheme(), []);

	useEffect(() => {
		let alive = true;
		opening.current ??= (() => {
			const token = window.location.hash.slice(1) || null;
			window.history.replaceState(
				window.history.state,
				"",
				window.location.pathname,
			);
			return openSession(token).catch(() => null);
		})();
		void opening.current.then((token) => {
			if (!alive) return;
			if (token) setSession(token);
			else setPage({ status: "unavailable" });
		});
		return () => {
			alive = false;
		};
	}, []);

	useEffect(() => {
		if (!session) return;
		let alive = true;
		let timer: ReturnType<typeof setTimeout>;
		const read = async () => {
			clearTimeout(timer);
			try {
				const view = (await shareRequest("/api/os-shared/chat/read", {
					sessionToken: session,
				})) as GuestChatView;
				if (alive) setPage({ status: "open", view });
			} catch (error) {
				// A stopped or expired link takes the chat off the screen at once.
				if (gone(error)) {
					forget();
					if (alive) setPage({ status: "unavailable" });
					return;
				}
			}
			if (alive) timer = setTimeout(() => void read(), POLL_MS);
		};
		refresh.current = () => void read();
		void read();
		return () => {
			alive = false;
			clearTimeout(timer);
		};
	}, [session]);

	const send = async () => {
		const text = draft.trim();
		if (!text || !session || sending) return;
		setSending(true);
		setProblem(null);
		try {
			await shareRequest("/api/os-shared/chat/send", {
				sessionToken: session,
				text,
			});
			setDraft("");
		} catch (error) {
			setProblem(
				error instanceof ShareRequestError && error.status === 429
					? "Wait for an answer to the messages you already sent."
					: "Your message was not sent. Try again.",
			);
		} finally {
			setSending(false);
			refresh.current();
		}
	};

	if (page.status === "loading") return <LoadingArea className="min-h-dvh" />;
	if (page.status === "unavailable")
		return (
			<main className="grid min-h-dvh place-content-center p-4">
				<Empty
					title="This link is not available"
					description="It may have expired, been stopped, or been opened in another browser."
				/>
			</main>
		);
	const { view } = page;
	return (
		<main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-4 p-4">
			<header className="grid gap-1">
				<Text as="h1" role="title" className="m-0">
					{view.title}
				</Text>
				<Text as="p" role="caption" tone="secondary" className="m-0">
					Shared with you until {absoluteTime(view.expiresAt)}.
				</Text>
			</header>
			<ol className="m-0 flex flex-1 list-none flex-col gap-3 p-0">
				{view.messages.map((message) => (
					<li key={message.id} data-role={message.role}>
						{message.role === "step" ? (
							<Text as="span" role="caption" tone="secondary">
								{message.text}
							</Text>
						) : (
							<>
								<Text as="p" role="label" tone="secondary" className="m-0">
									{message.role === "user" ? "Message" : "Reply"}
								</Text>
								<ChatMarkdown content={message.text} preserveLineBreaks />
							</>
						)}
					</li>
				))}
				{view.pending.map((message) => (
					<li key={message.id} data-role="pending">
						<Text as="p" role="label" tone="secondary" className="m-0">
							Waiting for approval
						</Text>
						<Text as="p" className="m-0 whitespace-pre-wrap">
							{message.text}
						</Text>
					</li>
				))}
			</ol>
			{view.working ? (
				<div role="status">
					<Text as="p" tone="secondary" className="m-0">
						Writing a reply…
					</Text>
				</div>
			) : null}
			{problem ? (
				<Alert variant="destructive">
					<AlertDescription>{problem}</AlertDescription>
				</Alert>
			) : null}
			<form
				className="sticky bottom-0 grid gap-2 bg-kumo-base pb-2"
				onSubmit={(event) => {
					event.preventDefault();
					void send();
				}}
			>
				<Textarea
					aria-label="Message"
					maxLength={4000}
					onChange={(event) => setDraft(event.currentTarget.value)}
					placeholder="Your message waits for approval before it runs"
					rows={3}
					value={draft}
				/>
				<Button
					className="justify-self-end"
					disabled={!draft.trim() || sending}
					type="submit"
				>
					Send for approval
				</Button>
			</form>
		</main>
	);
}
