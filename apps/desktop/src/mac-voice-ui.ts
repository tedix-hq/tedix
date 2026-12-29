import { type AzureVoiceBridge, startAzureVoice } from "./mac-voice-azure-ui";

declare const macVoice: AzureVoiceBridge & {
	mode: () => Promise<"azure" | "openai">;
	windows: () => Promise<Array<{ id: string; name: string }>>;
	share: (id: string) => Promise<boolean>;
	connect: (sdp: string) => Promise<{ sdp?: string; error?: string }>;
	cancelActions: () => Promise<number>;
	finder: (action: string, revision: number) => Promise<string>;
	end: () => Promise<void>;
	stop: () => void;
};

const picker = document.querySelector<HTMLSelectElement>("#window")!;
const start = document.querySelector<HTMLButtonElement>("#start")!;
const revise = document.querySelector<HTMLButtonElement>("#revise")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;
const reply = document.querySelector<HTMLAudioElement>("#reply")!;
let connection: RTCPeerConnection | undefined;
let events: RTCDataChannel | undefined;
let stopped = false;
let azure = false;
let stopAzure: (() => void) | undefined;
let revision = 0;
let advancing = Promise.resolve();
const streams: MediaStream[] = [];
const delegations = new Map<string, { revision: number; offset: number }>();
const calls = new Set<string>();

function send(event: object) {
	if (events?.readyState === "open") events.send(JSON.stringify(event));
}

function finish(message?: string) {
	stopped = true;
	stopAzure?.();
	for (const stream of streams)
		for (const track of stream.getTracks()) track.stop();
	if (!azure) send({ type: "session.close" });
	connection?.close();
	reply.srcObject = null;
	revise.disabled = true;
	start.disabled = true;
	picker.disabled = true;
	if (message) {
		status.textContent = message;
		void macVoice.end().catch(() => {});
	} else macVoice.stop();
}

function interrupt() {
	advancing = advancing.then(async () => {
		revision = await macVoice.cancelActions();
	});
	return advancing;
}

type LiveEvent = {
	type: string;
	offset_ms?: number;
	start_ms?: number;
	delegation?: { id: string };
	delegation_id?: string;
	event?: {
		type: string;
		item?: { type: string; name: string; call_id: string; arguments: string };
	};
};

async function receive(event: LiveEvent) {
	if (stopped) return;
	if (event.type === "error") {
		finish(
			"OpenAI reported a voice session error. Reopen Talk to your Mac to try again.",
		);
		return;
	}
	if (event.type === "session.started") {
		status.textContent =
			"Listening and sharing. Speak to give or revise a request.";
		revise.disabled = false;
	}
	if (event.type === "session.delegation.created" && event.delegation?.id) {
		const id = event.delegation.id;
		if (delegations.has(id)) return;
		const offset = event.offset_ms ?? Infinity;
		delegations.set(id, { revision: -1, offset });
		await advancing;
		delegations.set(id, { revision, offset });
	}
	if (
		event.type === "session.input_transcript.delta" &&
		event.start_ms !== undefined &&
		[...delegations.values()].some(
			(task) => task.revision === revision && event.start_ms! > task.offset,
		)
	)
		void interrupt();

	const item = event.event?.item;
	const task = event.delegation_id && delegations.get(event.delegation_id);
	if (
		event.type !== "response.event" ||
		event.event?.type !== "response.output_item.done" ||
		item?.type !== "function_call" ||
		!item.call_id ||
		calls.has(item.call_id)
	)
		return;
	calls.add(item.call_id);
	await advancing;
	let result = "This action was unavailable or interrupted.";
	if (
		task &&
		task.revision === revision &&
		!stopped &&
		item.name === "use_finder"
	) {
		try {
			const { action } = JSON.parse(item.arguments) as { action?: unknown };
			if (typeof action === "string")
				result = await macVoice.finder(action, task.revision);
		} catch {
			result = "The Finder action could not be completed.";
		}
	}
	if (stopped) return;
	status.textContent = result;
	send({
		type: "response.item.create",
		item: {
			type: "function_call_output",
			call_id: item.call_id,
			output: result,
		},
	});
	send({ type: "response.create" });
}

function waitForIce(peer: RTCPeerConnection) {
	if (peer.iceGatheringState === "complete") return Promise.resolve();
	return new Promise<void>((resolve) => {
		const done = () => {
			clearTimeout(timeout);
			peer.removeEventListener("icegatheringstatechange", changed);
			resolve();
		};
		const changed = () => {
			if (peer.iceGatheringState === "complete") done();
		};
		const timeout = setTimeout(done, 2_500);
		peer.addEventListener("icegatheringstatechange", changed);
	});
}

async function share() {
	status.textContent = azure
		? "Connecting microphone and display…"
		: "Connecting microphone and window…";
	start.disabled = true;
	picker.disabled = true;
	try {
		if (!(await macVoice.share(picker.value)))
			throw new Error(azure ? "Choose a display." : "Choose an open window.");
		const screen = await navigator.mediaDevices.getDisplayMedia({
			video: { frameRate: { max: 10 } },
			audio: false,
		});
		streams.push(screen);
		if (stopped) return screen.getTracks().forEach((track) => track.stop());
		const microphone = await navigator.mediaDevices.getUserMedia({
			audio: { echoCancellation: true },
			video: false,
		});
		streams.push(microphone);
		if (stopped) return microphone.getTracks().forEach((track) => track.stop());
		for (const stream of streams)
			for (const track of stream.getTracks())
				track.addEventListener("ended", () =>
					finish("Sharing ended. Reopen Talk to your Mac to start again."),
				);
		const peer = new RTCPeerConnection();
		connection = peer;
		peer.addEventListener("track", ({ track }) => {
			reply.srcObject = new MediaStream([track]);
		});
		peer.addEventListener("connectionstatechange", () => {
			if (peer.connectionState === "failed")
				finish("The voice connection ended. Reopen the window to try again.");
		});
		const mic = microphone.getAudioTracks()[0]!;
		peer.addTransceiver(mic, {
			direction: "sendrecv",
			streams: [microphone],
		});
		events = peer.createDataChannel("oai-events");
		if (azure) {
			stopAzure = startAzureVoice({
				bridge: macVoice,
				events,
				maxMessageSize: () => peer.sctp?.maxMessageSize || 64_000,
				display: screen,
				mic,
				reply,
				status,
				interruptButton: revise,
				finish,
			});
		} else {
			const video = peer.addTransceiver(screen.getVideoTracks()[0]!, {
				direction: "sendonly",
				streams: [screen],
			});
			const h264 = RTCRtpSender.getCapabilities("video")?.codecs.filter(
				(codec) => codec.mimeType.toLowerCase() === "video/h264",
			);
			if (h264?.length) video.setCodecPreferences(h264);
			events.addEventListener("message", ({ data }) => {
				if (typeof data !== "string") return;
				void Promise.resolve()
					.then(() => receive(JSON.parse(data) as LiveEvent))
					.catch(() => finish("The voice session ended unexpectedly."));
			});
		}
		await peer.setLocalDescription(await peer.createOffer());
		await waitForIce(peer);
		const result = await macVoice.connect(peer.localDescription?.sdp ?? "");
		if (!result.sdp)
			throw new Error(result.error ?? "Could not start the voice connection.");
		if (stopped) return;
		await peer.setRemoteDescription({ type: "answer", sdp: result.sdp });
		if (!azure)
			setTimeout(() => {
				if (!stopped && revise.disabled)
					finish("OpenAI did not start the voice session.");
			}, 15_000);
	} catch (error) {
		if (!stopped)
			finish(
				error instanceof Error ? error.message : "Could not start sharing.",
			);
	}
}

document.querySelector("#stop")!.addEventListener("click", () => finish());
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") finish();
});
revise.addEventListener("click", () => {
	if (azure) return;
	void interrupt().then(() => {
		status.textContent = "Actions interrupted. Say what you want to do next.";
	});
});
start.addEventListener("click", () => {
	void share();
});
void macVoice
	.mode()
	.then((mode) => {
		azure = mode === "azure";
		if (azure) {
			document.querySelector("#intro")!.textContent =
				"Share your microphone and one display with Azure. One display image is sent when you finish speaking. Each Mac action needs your local approval.";
			document.querySelector("label[for=window]")!.textContent =
				"Display to share";
			document.querySelector<HTMLButtonElement>("#mute")!.hidden = false;
			status.textContent = "Finding displays…";
		}
		return macVoice.windows();
	})
	.then((windows) => {
		for (const window of windows)
			picker.add(new Option(window.name, window.id));
		picker.disabled = start.disabled = !windows.length;
		status.textContent = windows.length
			? `Choose a ${azure ? "display" : "window"}, then start sharing.`
			: "Allow Screen & System Audio Recording in macOS System Settings, then reopen Talk to your Mac.";
	})
	.catch((error: unknown) =>
		finish(
			error instanceof Error
				? error.message
				: "Tedix could not list what you can share.",
		),
	);
