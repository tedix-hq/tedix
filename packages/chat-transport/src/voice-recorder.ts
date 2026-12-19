import { VOICE_WAVE_SAMPLE_INTERVAL_MS } from "./voice-waveform";

export interface VoiceRecording {
	blob: Blob;
	fileName: string;
	mimeType: string;
}

export interface VoiceRecorderLike {
	start(): Promise<void>;
	stop(): Promise<VoiceRecording>;
	cancel(): void;
}

function preferredRecordingMimeType(): string | undefined {
	for (const mime of ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"]) {
		if (MediaRecorder.isTypeSupported(mime)) return mime;
	}
	return undefined;
}

export function createBrowserVoiceRecorder(
	onAudioLevel: (level: number) => void,
): VoiceRecorderLike {
	let stream: MediaStream | null = null;
	let recorder: MediaRecorder | null = null;
	let context: AudioContext | null = null;
	let animationFrame = 0;
	let cancelled = false;
	const chunks: Blob[] = [];
	const cleanup = () => {
		if (animationFrame) cancelAnimationFrame(animationFrame);
		animationFrame = 0;
		stream?.getTracks().forEach((track) => track.stop());
		stream = null;
		void context?.close();
		context = null;
		onAudioLevel(0);
	};
	return {
		async start() {
			cancelled = false;
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			const mimeType = preferredRecordingMimeType();
			recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
			recorder.ondataavailable = (event) => {
				if (event.data.size > 0) chunks.push(event.data);
			};
			context = new AudioContext();
			const analyser = context.createAnalyser();
			analyser.fftSize = 256;
			analyser.smoothingTimeConstant = 0.84;
			context.createMediaStreamSource(stream).connect(analyser);
			const samples = new Uint8Array(analyser.fftSize);
			let lastWaveSampleAt = Number.NEGATIVE_INFINITY;
			const measure = (frameTimestamp: number) => {
				analyser.getByteTimeDomainData(samples);
				if (
					frameTimestamp - lastWaveSampleAt >=
					VOICE_WAVE_SAMPLE_INTERVAL_MS
				) {
					let energy = 0;
					for (const sample of samples) {
						const centered = (sample - 128) / 128;
						energy += centered * centered;
					}
					lastWaveSampleAt = frameTimestamp;
					onAudioLevel(Math.sqrt(energy / samples.length));
				}
				animationFrame = requestAnimationFrame(measure);
			};
			measure(performance.now());
			recorder.start(250);
		},
		stop() {
			return new Promise<VoiceRecording>((resolve, reject) => {
				if (!recorder || recorder.state === "inactive") {
					cleanup();
					reject(new Error("No voice recording is active"));
					return;
				}
				recorder.onerror = () => {
					cleanup();
					reject(new Error("Voice recording failed"));
				};
				recorder.onstop = () => {
					const mimeType =
						recorder?.mimeType || chunks[0]?.type || "audio/webm";
					const extension = mimeType.startsWith("audio/mp4") ? "m4a" : "webm";
					const blob = new Blob(chunks, { type: mimeType });
					cleanup();
					if (!cancelled)
						resolve({ blob, fileName: `dictation.${extension}`, mimeType });
				};
				recorder.stop();
			});
		},
		cancel() {
			cancelled = true;
			if (recorder?.state !== "inactive") recorder?.stop();
			cleanup();
		},
	};
}
