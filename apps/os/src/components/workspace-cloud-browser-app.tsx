import { useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { TEDIX_DESKTOP_DOWNLOAD_URL } from "@/lib/public-links-config";
import { GuestBrowserViewSchema } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type {
	WorkspaceCloudBrowserAction,
	WorkspaceCloudBrowserStatus,
} from "@tedix/api-contract/schemas/workspace-chat-actions";

export const WORKSPACE_CLOUD_BROWSER_ENTRY =
	"tedix:app/workspace-cloud-browser";

type BrowserState = Exclude<
	WorkspaceCloudBrowserStatus,
	{ state: "error" | "busy" }
>;
type Command = WorkspaceCloudBrowserAction["command"];
const REFRESH_MS = 3_000;

export function WorkspaceCloudBrowserApp({
	workspaceId,
	conversationId,
}: {
	workspaceId: string;
	conversationId: string;
}) {
	const [address, setAddress] = useState("");
	const [status, setStatus] = useState<BrowserState>();
	const [message, setMessage] = useState("");
	const [pending, setPending] = useState(false);
	const [reload, setReload] = useState(0);

	async function request(
		command: Command,
		signal?: AbortSignal,
	): Promise<WorkspaceCloudBrowserStatus> {
		const response = await fetch(
			`/workspace/${encodeURIComponent(workspaceId)}/chat`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				cache: "no-store",
				body: JSON.stringify({
					type: "cloud_browser",
					conversationId,
					command,
				}),
				signal,
			},
		);
		if (!response.headers.get("Content-Type")?.includes("application/json"))
			throw new Error("The cloud browser is temporarily unavailable.");
		return response.json();
	}

	useEffect(() => {
		if (pending) return;
		const abort = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		let revision: string | undefined;
		async function refresh() {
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
				} else if (next.state !== "busy") {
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
			}
			if (!abort.signal.aborted) timer = setTimeout(refresh, REFRESH_MS);
		}
		void refresh();
		return () => {
			abort.abort();
			clearTimeout(timer);
		};
	}, [conversationId, pending, reload, workspaceId]);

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
	return (
		<section aria-label="Cloud browser" className="flex h-full flex-col">
			{status?.state === "closed" && (
				<form
					className="flex flex-col gap-2 p-3"
					onSubmit={(event) => {
						event.preventDefault();
						const value = address.trim();
						const url = /^[a-z][a-z\d+.-]*:\/\//i.test(value)
							? value
							: `https://${value}`;
						const parsed = URL.canParse(url) ? new URL(url) : null;
						if (
							!parsed ||
							!/^https?:$/.test(parsed.protocol) ||
							parsed.username ||
							parsed.password
						) {
							setMessage("Enter an HTTP or HTTPS address.");
							return;
						}
						void change({ type: "open", url: parsed.href });
					}}
				>
					<label htmlFor="cloud-browser-address">Website address</label>
					<div className="flex gap-2">
						<Input
							id="cloud-browser-address"
							className="min-w-0 flex-1"
							value={address}
							onChange={(event) => setAddress(event.target.value)}
							placeholder="example.com"
							maxLength={2000}
							required
							disabled={pending}
						/>
						<Button type="submit" disabled={pending}>
							Open
						</Button>
					</div>
				</form>
			)}
			{active && (
				<div className="flex flex-wrap items-center gap-2 px-3 py-2">
					<Text role="caption" className="mr-auto">
						{active.state === "person"
							? "You have control"
							: "Tedi has control"}
					</Text>
					<Button
						size="sm"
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
						{active.state === "person" ? "Give to Tedi" : "Take control"}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={pending}
						onClick={() =>
							void change({ type: "close", revision: active.revision })
						}
					>
						End session
					</Button>
				</div>
			)}
			<Text role="caption" tone="secondary" className="px-3 py-2">
				Sign-ins last while this browser stays open. Some sites block cloud
				browsers. Use{" "}
				<Link
					href={TEDIX_DESKTOP_DOWNLOAD_URL}
					target="_blank"
					rel="noopener noreferrer"
				>
					Tedix Desktop
				</Link>{" "}
				for those sites.
			</Text>
			{message && (
				<p role="status" className="px-3 py-2 text-sm">
					{message}
				</p>
			)}
			{active?.view && !pending && (
				<iframe
					src={active.view.url}
					title="Cloud browser Live View"
					className="min-h-0 flex-1 border-0"
					referrerPolicy="no-referrer"
					sandbox="allow-scripts allow-same-origin"
				/>
			)}
			{(active || (!status && message)) && (
				<Button
					className="m-2 self-start"
					size="xs"
					variant="ghost"
					disabled={pending}
					onClick={() => {
						setMessage("");
						setReload((value) => value + 1);
					}}
				>
					Reconnect browser view
				</Button>
			)}
		</section>
	);
}
