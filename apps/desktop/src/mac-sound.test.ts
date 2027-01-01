import { afterEach, expect, test } from "bun:test";
import { withSound } from "./mac-sound";

const realAudio = globalThis.AudioContext;
afterEach(() => {
	globalThis.AudioContext = realAudio;
});

/** The mix on a pretend clock, with every scheduled part of the Mac's sound. */
function mix() {
	const parts: { from: number; to: number; stopped: boolean }[] = [];
	const microphone = { connected: false };
	const clock = { currentTime: 0 };
	globalThis.AudioContext = class {
		get currentTime() {
			return clock.currentTime;
		}
		createMediaStreamDestination = () => ({ stream: {} });
		createMediaStreamSource = () => ({
			connect: () => (microphone.connected = true),
			disconnect: () => (microphone.connected = false),
		});
		createBuffer = (_: number, length: number, rate: number) => ({
			duration: length / rate,
			getChannelData: () => new Float32Array(length),
		});
		createBufferSource = () => {
			const part = { from: 0, to: 0, stopped: false };
			const source = {
				buffer: { duration: 0 },
				connect() {},
				disconnect() {},
				start(at: number) {
					Object.assign(part, { from: at, to: at + source.buffer.duration });
					parts.push(part);
				},
				stop: () => (part.stopped = true),
			};
			return source;
		};
		close = async () => {};
	} as unknown as typeof AudioContext;
	const sound = withSound({} as MediaStream);
	/** 100 ms of 16-bit mono at 24 kHz. */
	const play = () => sound.play(new Uint8Array(4_800));
	return { sound, play, parts, clock, microphone };
}

test("a burst never overlaps and waits half a second at most", () => {
	const { play, parts, clock } = mix();
	for (let i = 0; i < 12; i++) play();
	for (let i = 1; i < parts.length; i++)
		expect(parts[i]!.from).toBeGreaterThanOrEqual(parts[i - 1]!.to - 1e-9);
	expect(parts.at(-1)!.from).toBeLessThanOrEqual(0.5);
	// Playing goes on once the queue has run down.
	clock.currentTime = 1;
	play();
	expect(parts.at(-1)!.from).toBeCloseTo(1.06);
});

test("cut stops the queued Mac sound, keeps the microphone and starts anew", () => {
	const { sound, play, parts, clock, microphone } = mix();
	for (let i = 0; i < 6; i++) play();
	clock.currentTime = 0.1;
	sound.cut();
	expect(parts.every((part) => part.stopped)).toBe(true);
	expect(microphone.connected).toBe(true);
	play();
	expect(parts.at(-1)!).toMatchObject({ stopped: false });
	expect(parts.at(-1)!.from).toBeCloseTo(0.16);
});
