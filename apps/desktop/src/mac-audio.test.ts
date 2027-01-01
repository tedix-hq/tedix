import { afterEach, expect, test } from "bun:test";
import { listenLocally, voiceGate } from "./mac-audio";

const realAudio = globalThis.AudioContext;
afterEach(() => {
	globalThis.AudioContext = realAudio;
});

/**
 * One 64 ms callback: hiss of one RMS, plus a voice of another. The hiss is
 * seeded random signs and the voice a tone, so they add in power.
 */
function callbacks() {
	let seed = 7;
	const sign = () =>
		(seed = (seed * 48271) % 2147483647) / 2147483647 < 0.5 ? -1 : 1;
	return (hiss: number, voice = 0) =>
		Float32Array.from(
			{ length: 1024 },
			(_, i) =>
				sign() * hiss + Math.SQRT2 * voice * Math.sin((2 * Math.PI * i) / 64),
		);
}

/** The real listener on a pretend microphone. Times are callback numbers. */
async function listener() {
	const processor = {
		onaudioprocess: null as null | ((event: unknown) => void),
		connect() {},
		disconnect() {},
	};
	globalThis.AudioContext = class {
		destination = {};
		createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
		createScriptProcessor = () => processor;
		resume = async () => {};
		close = async () => {};
	} as unknown as typeof AudioContext;
	const heard = { onsets: [] as number[], ends: [] as number[] };
	let at = 0;
	await listenLocally(
		{} as MediaStream,
		() => false,
		async () => void heard.ends.push(at),
		() => heard.onsets.push(at),
		() => {},
		() => false,
	);
	return {
		heard,
		play(count: number, sound: () => Float32Array) {
			for (let i = 0; i < count; i++) {
				at++;
				const data = sound();
				processor.onaudioprocess!({
					inputBuffer: { getChannelData: () => data },
				});
			}
		},
	};
}

test("a sentence in a quiet room starts and ends at the fixed threshold", async () => {
	const sound = callbacks();
	const mic = await listener();
	mic.play(60, () => sound(0.002));
	mic.play(10, () => sound(0.002, 0.08));
	mic.play(20, () => sound(0.002));
	expect(mic.heard).toEqual({ onsets: [61], ends: [78] });
	const gate = voiceGate();
	for (let i = 0; i < 60; i++) gate(0.002);
	expect([gate(0.014), gate(0.016)]).toEqual([false, true]);
});

test("steady noise stops counting as speech, and a sentence over it ends", async () => {
	const sound = callbacks();
	const mic = await listener();
	// A fan at twice the fixed threshold is heard once, until the room is known.
	mic.play(160, () => sound(0.03));
	expect(mic.heard.onsets).toEqual([1]);
	expect(mic.heard.ends).toHaveLength(1);
	expect(mic.heard.ends[0]).toBeLessThan(60);
	mic.heard.onsets.length = mic.heard.ends.length = 0;
	// With the fixed threshold this sentence would end only at the 20 s limit.
	mic.play(10, () => sound(0.03, 0.15));
	mic.play(20, () => sound(0.03));
	expect(mic.heard).toEqual({ onsets: [161], ends: [178] });
});

test("in noise a quiet voice is missed, and a raised one is still heard", () => {
	const gate = voiceGate();
	for (let i = 0; i < 60; i++) gate(0.03);
	expect([gate(0.08), gate(0.1)]).toEqual([false, true]);
	// Loud noise cannot push the threshold out of a voice's reach.
	for (let i = 0; i < 60; i++) gate(0.06);
	expect(gate(0.13)).toBe(true);
});
