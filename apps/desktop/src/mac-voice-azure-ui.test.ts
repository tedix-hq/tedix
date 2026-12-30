import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { startAzureVoice } from "./mac-voice-azure-ui";

test("voice waits for fresh display context, then mute cancels review and discards a late result", async () => {
	const window = new Window();
	const { document } = window;
	document.body.innerHTML = `
		<div id="setup"></div><button id="mute"></button><button id="interrupt"></button>
		<p id="input-permission"></p><p id="status"></p><audio></audio>
		<section id="review" hidden><img id="review-image"/><span id="review-marker"></span>
		<p id="review-description"></p></section>`;
	// Happy DOM shares media prototypes across windows. Keep this fixture local.
	const create = document.createElement.bind(document);
	Object.defineProperty(document, "createElement", {
		value(tag: string, options?: { is?: string }) {
			const element = create(tag, options);
			if (tag === "video")
				Object.defineProperties(element, {
					videoWidth: { value: 960 },
					videoHeight: { value: 540 },
					play: { value: async () => {} },
				});
			if (tag === "canvas")
				Object.assign(element, {
					getContext: () => ({ drawImage: () => {} }),
					toDataURL: () => "data:image/jpeg;base64,AA==",
				});
			return element;
		},
	});
	const previousDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	Object.defineProperty(globalThis, "document", {
		value: document,
		configurable: true,
	});
	const outgoing: object[] = [];
	const events = Object.assign(new EventTarget(), {
		readyState: "open",
		send: (message: string) => outgoing.push(JSON.parse(message)),
	});
	const receive = async (event: object) => {
		events.dispatchEvent(
			new MessageEvent("message", { data: JSON.stringify(event) }),
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
	};
	let revision = 0;
	const interruptAzure = mock(async (_muted: boolean) => ++revision);
	const action = Promise.withResolvers<string>();
	const review = mock(() => action.promise);
	const mic = { enabled: true } as MediaStreamTrack;
	const finish = mock();
	const stop = startAzureVoice({
		bridge: {
			interruptAzure,
			target: async () => ({ appName: "TextEdit" }),
			review,
			float: async () => {},
			inputPermission: async () => "denied",
		},
		events: events as unknown as RTCDataChannel,
		maxMessageSize: () => 64_000,
		display: new window.MediaStream() as unknown as MediaStream,
		mic,
		reply: document.querySelector("audio") as unknown as HTMLAudioElement,
		status: document.querySelector("#status") as unknown as HTMLElement,
		interruptButton: document.querySelector(
			"#interrupt",
		) as unknown as HTMLButtonElement,
		finish,
	});
	try {
		expect(mic.enabled).toBe(false);
		await receive({ type: "session.created" });
		expect(mic.enabled).toBe(true);
		expect(document.querySelector("#input-permission")?.textContent).toContain(
			"Accessibility",
		);
		const speech = {
			type: "input_audio_buffer.speech_started",
			item_id: "spoken",
		};
		const commit = { type: "input_audio_buffer.committed", item_id: "spoken" };
		await receive(speech);
		await receive(commit);
		expect(outgoing).toMatchObject([
			{
				type: "conversation.item.create",
				item: {
					id: "item_tedix_1",
					content: [{ type: "input_text" }, { type: "input_image" }],
				},
			},
		]);
		await receive({
			type: "conversation.item.done",
			item: { id: "item_tedix_1" },
		});
		expect(outgoing.at(-1)).toMatchObject({
			type: "response.create",
			response: { metadata: { turn: "1" } },
		});
		const response = { id: "answer", metadata: { turn: "1" } };
		await receive({ type: "response.created", response });
		await receive({
			type: "response.done",
			response: {
				...response,
				status: "completed",
				output: [
					{
						type: "function_call",
						name: "type_text",
						arguments: '{"text":"hello"}',
						call_id: "type-1",
					},
				],
			},
		});
		expect(review).toHaveBeenCalledTimes(1);
		expect(document.querySelector("#review")?.hasAttribute("hidden")).toBe(
			false,
		);

		document
			.querySelector<typeof window.HTMLButtonElement.prototype>("#mute")!
			.click();
		expect(interruptAzure).toHaveBeenLastCalledWith(true);
		expect(mic.enabled).toBe(false);
		expect(document.querySelector("#review")?.hasAttribute("hidden")).toBe(
			true,
		);
		const sent = outgoing.length;
		action.resolve("Applied");
		await receive(speech);
		await receive(commit);
		expect(outgoing).toHaveLength(sent);
		expect(finish).not.toHaveBeenCalled();
	} finally {
		stop();
		await window.close();
		if (previousDocument)
			Object.defineProperty(globalThis, "document", previousDocument);
		else Reflect.deleteProperty(globalThis, "document");
	}
});
