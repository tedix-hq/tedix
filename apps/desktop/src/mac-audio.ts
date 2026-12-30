// One 1024-sample callback at 16 kHz. Leave three buffers after a plan
// arrives so a correction starting with the plan reaches the listener.
const FRAME_MS = 64;
const CORRECTION_MS = 450;

export function correctionWindow(
	now = () => performance.now(),
	wait = (ms: number) =>
		new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
	let last = -Infinity;
	let quietSince = Infinity;
	return {
		observe(level: number) {
			const at = now();
			// A native 20 ms block above 380/32767 RMS can straddle two
			// callbacks. Even half its energy gives a meter level above .04.
			if (!Number.isFinite(level) || level >= 0.04) quietSince = Infinity;
			else if (at - last > 1.5 * FRAME_MS || quietSince === Infinity)
				quietSince = at;
			last = at;
		},
		async beforeAction(current: () => boolean, pending: () => boolean) {
			const start = now();
			if (
				start - quietSince >= CORRECTION_MS &&
				start - last <= FRAME_MS &&
				!pending()
			) {
				await wait(3 * FRAME_MS);
				if (!current()) return;
				if (quietSince <= start && now() - last < FRAME_MS && !pending())
					return;
			}
			const remaining = CORRECTION_MS - (now() - start);
			if (remaining > 0) await wait(remaining);
		},
	};
}

// Feed a local whisper.cpp server mono 16 kHz PCM. No temporary recordings.
export function encodeSpeech(pcm: Float32Array) {
	const data = new Uint8Array(44 + pcm.length * 2),
		view = new DataView(data.buffer);
	const text = (at: number, s: string) =>
		data.set(new TextEncoder().encode(s), at);
	text(0, "RIFF");
	view.setUint32(4, data.length - 8, true);
	text(8, "WAVEfmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, 16000, true);
	view.setUint32(28, 32000, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	text(36, "data");
	view.setUint32(40, data.length - 44, true);
	pcm.forEach((v, i) =>
		view.setInt16(
			44 + 2 * i,
			Math.round(Math.max(-1, Math.min(1, v)) * 32767),
			true,
		),
	);
	return data;
}

export async function listenLocally(
	stream: MediaStream,
	paused: () => boolean,
	turn: (wav: Uint8Array) => Promise<void>,
	speechStarted: () => void,
	level: (value: number) => void,
	streamFrame: (frame: Uint8Array) => boolean,
) {
	const audio = new AudioContext({ sampleRate: 16000 });
	const source = audio.createMediaStreamSource(stream),
		processor = audio.createScriptProcessor(1024, 1, 1);
	let chunks: Float32Array[] = [],
		quiet = 0,
		voiced = 0;
	const reset = () => {
		chunks = [];
		quiet = voiced = 0;
	};
	processor.onaudioprocess = (event) => {
		if (paused()) {
			reset();
			return;
		}
		const chunk = event.inputBuffer.getChannelData(0).slice();
		let energy = 0;
		for (const sample of chunk) energy += sample * sample;
		const rms = Math.sqrt(energy / chunk.length);
		level(Math.min(1, rms * 10));
		if (streamFrame(encodeSpeech(chunk).subarray(44))) return;
		if (rms > 0.015) {
			if (!voiced) speechStarted();
			voiced++;
			quiet = 0;
		} else quiet++;
		chunks.push(chunk);
		if (!voiced && chunks.length > 4) chunks.shift();
		if (quiet < 8 && chunks.length < 310) return;
		if (voiced >= 3) {
			const samples = new Float32Array(chunks.length * chunk.length);
			chunks.forEach((part, i) => samples.set(part, i * chunk.length));
			void turn(encodeSpeech(samples));
		}
		reset();
	};
	source.connect(processor);
	processor.connect(audio.destination);
	await audio.resume();
	return () => {
		processor.onaudioprocess = null;
		source.disconnect();
		processor.disconnect();
		void audio.close();
	};
}
