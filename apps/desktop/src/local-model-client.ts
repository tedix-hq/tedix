import {
	ollamaChatRequest,
	ollamaChatResponse,
} from "@tedix/api-contract/utils/ollama-chat";

export const localModelProviders = {
	ollama: { label: "Ollama", port: 11434 },
	lmstudio: { label: "LM Studio", port: 1234 },
	compatible: { label: "OpenAI-compatible server", port: 8080 },
} as const;

export type LocalModelProvider = keyof typeof localModelProviders;
export type LocalModelServer = { provider: LocalModelProvider; port: number };
export type LocalModelPreferences = {
	ports: Record<LocalModelProvider, number>;
	modelKey: string;
};
export type LocalModelMessage = { role: "user" | "assistant"; content: string };
export type LocalModelRequest = LocalModelServer & {
	model: string;
	messages: LocalModelMessage[];
};

type LocalFetch = (url: string, init: RequestInit) => Promise<Response>;

export function validModelPort(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 1 &&
		value <= 65535
	);
}

function serverOrigin(server: LocalModelServer): string {
	if (
		!Object.hasOwn(localModelProviders, server?.provider) ||
		!validModelPort(server.port)
	)
		throw new Error("Choose a provider and a port between 1 and 65535.");
	return `http://127.0.0.1:${server.port}`;
}

function ollamaCloudModel(id: string): boolean {
	return /(?:^cloud\/|:cloud$|-cloud$)/i.test(id);
}

async function requestLocalModel(
	server: LocalModelServer,
	path:
		| "/v1/models"
		| "/api/tags"
		| "/api/pull"
		| "/api/chat"
		| "/v1/chat/completions",
	init: RequestInit,
	transport: LocalFetch,
) {
	const origin = serverOrigin(server);
	const provider = localModelProviders[server.provider].label;
	let response: Response;
	try {
		response = await transport(origin + path, { ...init, redirect: "error" });
	} catch {
		init.signal?.throwIfAborted();
		throw new Error(
			`Couldn't reach ${provider} on port ${server.port}. Check that its local server is running.`,
		);
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new Error(
			`${provider} couldn't complete the request (HTTP ${response.status}). Check the server and model, then try again.`,
		);
	}
	return response;
}

export async function listLocalModels(
	server: LocalModelServer,
	transport: LocalFetch = fetch,
): Promise<string[]> {
	const ollama = server.provider === "ollama";
	const response = await requestLocalModel(
		server,
		ollama ? "/api/tags" : "/v1/models",
		{ signal: AbortSignal.timeout(5000) },
		transport,
	);
	const unreadableList = `${localModelProviders[server.provider].label} on port ${server.port} did not answer like a model server.`;
	let body: { data?: unknown; models?: unknown } | null;
	try {
		body = await response.json();
	} catch {
		throw new Error(unreadableList);
	}
	const list = ollama ? body?.models : body?.data;
	if (!Array.isArray(list)) throw new Error(unreadableList);

	const models = list as ({
		id?: unknown;
		name?: unknown;
		remote_host?: unknown;
		remote_model?: unknown;
	} | null)[];
	const ids = ollama
		? models
				.filter((model) => !model?.remote_host && !model?.remote_model)
				.map((model) => model?.name)
		: models.map((model) => model?.id);
	return [
		...new Set(
			ids.filter(
				(id): id is string =>
					typeof id === "string" &&
					id.length > 0 &&
					id.length <= 512 &&
					(ollama ? !ollamaCloudModel(id) : !id.startsWith("text-embedding-")),
			),
		),
	].sort();
}

/** Reads pictures, is small enough for most Macs and points precisely. */
export const SCREEN_MODEL = {
	id: "qwen3-vl:4b-instruct",
	name: "Qwen3-VL 4B",
	bytes: 3_337_225_651,
};

/** Downloads `SCREEN_MODEL` with Ollama. Ending `signal` ends the download. */
export async function downloadScreenModel(
	port: number,
	/** From 0 to 1. */
	progress: (part: number) => void,
	signal: AbortSignal,
	transport: LocalFetch = fetch,
): Promise<void> {
	const response = await requestLocalModel(
		{ provider: "ollama", port },
		"/api/pull",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: SCREEN_MODEL.id }),
			signal,
		},
		transport,
	);
	const completed = new Map<string, number>();
	let shown = -1;
	let done = false;
	const read = (line: string) => {
		if (!line.trim()) return;
		const news = JSON.parse(line) as {
			status?: unknown;
			error?: unknown;
			digest?: unknown;
			completed?: unknown;
		};
		if (news.error) throw new Error(String(news.error).slice(0, 200));
		if (news.status === "success") done = true;
		if (typeof news.digest !== "string" || typeof news.completed !== "number")
			return;
		completed.set(news.digest, news.completed);
		const bytes = [...completed.values()].reduce((sum, one) => sum + one, 0);
		const part =
			Math.floor(Math.min(1, bytes / SCREEN_MODEL.bytes) * 100) / 100;
		if (part > shown) progress((shown = part));
	};
	const decoder = new TextDecoder();
	let rest = "";
	for await (const chunk of response.body ?? []) {
		rest += decoder.decode(chunk, { stream: true });
		const lines = rest.split("\n");
		rest = lines.pop()!;
		for (const line of lines) read(line);
	}
	read(rest);
	signal.throwIfAborted();
	if (!done) throw new Error("Ollama ended before the download was complete.");
}

/** Stream a reply from a model server on this Mac. */
export async function streamLocalModelReply(
	request: LocalModelRequest,
	onText: (text: string) => void,
	signal: AbortSignal,
	transport: LocalFetch = fetch,
): Promise<string> {
	const { model, messages } = request;
	if (
		typeof model !== "string" ||
		!model ||
		model.length > 512 ||
		(request.provider === "ollama" && ollamaCloudModel(model)) ||
		!Array.isArray(messages) ||
		messages.length === 0 ||
		messages.length > 80 ||
		messages.some(
			(message) =>
				(message?.role !== "user" && message?.role !== "assistant") ||
				typeof message.content !== "string" ||
				message.content.length > 48_000,
		)
	)
		throw new Error(
			"Choose a local model and enter a message, or start a shorter chat.",
		);

	const ollama = request.provider === "ollama";
	const body = {
		model,
		messages: messages.map(({ role, content }) => ({ role, content })),
		stream: true,
		max_tokens: 4096,
	};
	const answer = await requestLocalModel(
		request,
		ollama ? "/api/chat" : "/v1/chat/completions",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "text/event-stream",
			},
			body: JSON.stringify(ollama ? ollamaChatRequest(body) : body),
			signal,
		},
		transport,
	);
	const response = ollama ? await ollamaChatResponse(answer, true) : answer;
	if (
		!response.body ||
		!response.headers.get("content-type")?.includes("text/event-stream")
	) {
		await response.body?.cancel().catch(() => {});
		throw new Error("The model server didn't return a streaming reply.");
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let reply = "";
	let finished = false;
	let cutShort = false;
	try {
		for (;;) {
			const chunk = await reader.read();
			signal.throwIfAborted();
			if (chunk.done) break;
			buffer += decoder
				.decode(chunk.value, { stream: true })
				.replaceAll("\r", "");
			if (buffer.length > 1_048_576)
				throw new Error("The model sent an oversized event.");
			let boundary: number;
			while ((boundary = buffer.indexOf("\n\n")) !== -1) {
				const event = buffer.slice(0, boundary);
				buffer = buffer.slice(boundary + 2);
				const data = event
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (!data) continue;
				if (data === "[DONE]") {
					finished = true;
					break;
				}
				const payload = JSON.parse(data) as {
					error?: unknown;
					choices?: {
						delta?: { content?: unknown };
						finish_reason?: unknown;
					}[];
				};
				if (payload.error)
					throw new Error(
						"The local model reported an error during its reply.",
					);
				const choice = payload.choices?.[0];
				const text = choice?.delta?.content;
				if (typeof text === "string" && text.length > 0) {
					reply += text;
					if (reply.length > 48_000)
						throw new Error("The reply exceeded the chat length limit.");
					onText(text);
				}
				if (typeof choice?.finish_reason === "string") {
					finished = true;
					cutShort = choice.finish_reason === "length";
				}
			}
			if (finished) break;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
	if (!finished)
		throw new Error("The model connection closed before the reply finished.");
	if (!reply.trim())
		throw new Error(
			cutShort
				? "The reply hit the length limit before any text. Try a shorter question."
				: "The selected model returned no text.",
		);
	// First, because a task summary keeps only the start of a long reply.
	return cutShort
		? `This reply was cut short by the length limit. Try a shorter question.\n\n${reply}`
		: reply;
}
