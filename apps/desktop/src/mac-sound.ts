/** The microphone with what this Mac plays, as one voice for a live session. */
export function withSound(microphone: MediaStream) {
	const audio = new AudioContext({ sampleRate: 24_000 });
	const both = audio.createMediaStreamDestination();
	audio.createMediaStreamSource(microphone).connect(both);
	let next = 0;
	const queued = new Set<AudioBufferSourceNode>();
	/** Stops the Mac's sound that has not been heard yet. The microphone stays. */
	function cut() {
		for (const source of queued) {
			source.stop();
			source.disconnect();
		}
		queued.clear();
		next = 0;
	}
	return {
		stream: both.stream,
		/** 16-bit mono at 24 kHz. Parts follow each other without a gap. */
		play(part: Uint8Array) {
			const waves = new Int16Array(part.slice().buffer);
			// A burst is dropped, not piled up: at most half a second waits.
			if (!waves.length || next > audio.currentTime + 0.5) return;
			const buffer = audio.createBuffer(1, waves.length, 24_000);
			const data = buffer.getChannelData(0);
			for (let i = 0; i < waves.length; i++) data[i] = waves[i]! / 32_768;
			const source = audio.createBufferSource();
			source.buffer = buffer;
			source.connect(both);
			queued.add(source);
			source.onended = () => {
				queued.delete(source);
				source.disconnect();
			};
			// A part that comes late starts a new row, a little ahead of time.
			if (next < audio.currentTime) next = audio.currentTime + 0.06;
			source.start(next);
			next += buffer.duration;
		},
		cut,
		close: () => void audio.close(),
	};
}
