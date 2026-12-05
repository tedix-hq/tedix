import {
	AGENT_BROWSER_CHAT_PATH,
	AgentBrowserChatDeleteResultSchema,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatTurnSchema,
	type AgentBrowserChatTurn,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import { useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";

async function chatRequest(
	method: "GET" | "POST" | "DELETE",
	address: { workspaceId: string; turnId: string; text?: string } | null,
	signal?: AbortSignal,
): Promise<unknown> {
	const url = new URL(AGENT_BROWSER_CHAT_PATH, window.location.origin);
	if (method === "GET" && address) {
		url.searchParams.set("workspaceId", address.workspaceId);
		url.searchParams.set("turnId", address.turnId);
	}
	const response = await fetch(url, {
		method,
		credentials: "omit",
		redirect: "error",
		signal,
		...(method !== "GET" && {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(address),
		}),
	});
	if (!response.ok)
		throw new Error(`Chat request refused (HTTP ${response.status}).`);
	return response.json();
}

export function AgentBrowserChatApp() {
	const [workspace, setWorkspace] = useState<{
		workspaceId: string;
		workspaceName: string;
	} | null>(null);
	const [text, setText] = useState("");
	const [turnId, setTurnId] = useState(() => crypto.randomUUID());
	const [turn, setTurn] = useState<AgentBrowserChatTurn | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [deleted, setDeleted] = useState(false);
	const workspaceId = workspace?.workspaceId;
	const running = turn?.status === "running";

	useEffect(() => {
		const controller = new AbortController();
		void chatRequest("GET", null, controller.signal)
			.then((value) =>
				setWorkspace(AgentBrowserChatReadResultSchema.parse(value)),
			)
			.catch(() => {
				if (!controller.signal.aborted)
					setError("The test workspace could not be opened.");
			});
		return () => controller.abort();
	}, []);

	useEffect(() => {
		if (!workspaceId || !running) return;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const readReply = async () => {
			try {
				const result = AgentBrowserChatReadResultSchema.parse(
					await chatRequest("GET", { workspaceId, turnId }, controller.signal),
				);
				if (!result.turn) throw new Error("Missing turn");
				if (controller.signal.aborted) return;
				setTurn(result.turn);
				if (result.turn.status === "running")
					timer = setTimeout(readReply, 2000);
			} catch {
				if (!controller.signal.aborted)
					setError("The reply could not be read.");
			}
		};
		timer = setTimeout(readReply, 2000);
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [workspaceId, turnId, running]);

	async function send() {
		if (!workspaceId || !text.trim() || busy || turn) return;
		setBusy(true);
		setDeleted(false);
		setError("");
		try {
			const result = await chatRequest("POST", { workspaceId, turnId, text });
			setTurn(AgentBrowserChatTurnSchema.parse(result));
		} catch {
			setError("The message receipt could not be read. You can retry.");
		} finally {
			setBusy(false);
		}
	}

	async function remove() {
		if (!workspaceId || !turn || running || busy) return;
		setBusy(true);
		setError("");
		try {
			AgentBrowserChatDeleteResultSchema.parse(
				await chatRequest("DELETE", { workspaceId, turnId }),
			);
			setTurn(null);
			setText("");
			setTurnId(crypto.randomUUID());
			setDeleted(true);
		} catch {
			setError("The chat could not be deleted.");
		} finally {
			setBusy(false);
		}
	}

	return (
		<main className="mx-auto flex w-full max-w-2xl flex-col gap-4 overflow-auto p-6">
			<Text as="h1" role="title">
				Chat
			</Text>
			{workspace && <Text tone="secondary">{workspace.workspaceName}</Text>}
			{error && <p role="alert">{error}</p>}
			{deleted && <p role="status">Chat deleted</p>}
			{workspace && !turn && (
				<form
					className="flex flex-col items-start gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						void send();
					}}
				>
					<Textarea
						aria-label="Message Tedix"
						value={text}
						onChange={(event) => setText(event.target.value)}
						maxLength={2000}
						disabled={busy}
					/>
					<Button type="submit" disabled={busy || !text.trim()}>
						Send
					</Button>
				</form>
			)}
			{turn && (
				<>
					<p className="whitespace-pre-wrap">{text}</p>
					{running ? (
						<p role="status">Waiting for reply</p>
					) : (
						<>
							<p data-testid="agent-chat-reply" className="whitespace-pre-wrap">
								{turn.status === "finished"
									? turn.reply
									: "The reply did not finish."}
							</p>
							<Button
								variant="outline"
								disabled={busy}
								onClick={() => void remove()}
							>
								Delete chat
							</Button>
						</>
					)}
				</>
			)}
		</main>
	);
}
