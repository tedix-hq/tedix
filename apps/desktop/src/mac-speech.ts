import { spawn } from "node:child_process";

// A recording goes to one destination only.
export async function recognizeSpeech(
	wav: unknown,
	signal: AbortSignal,
	transcribe?: (data: FormData, signal: AbortSignal) => Promise<Response>,
) {
	if (
		!(wav instanceof Uint8Array) ||
		wav.length < 44 ||
		wav.length > 1_000_000 ||
		Buffer.from(wav.subarray(0, 4)).toString() !== "RIFF"
	)
		throw Error("Invalid recording");
	const data = new FormData();
	data.set(
		"file",
		new Blob([new Uint8Array(wav)], { type: "audio/wav" }),
		"speech.wav",
	);
	data.set("response_format", "json");
	const response = transcribe
		? await transcribe(
				data,
				AbortSignal.any([signal, AbortSignal.timeout(30000)]),
			)
		: await fetch("http://127.0.0.1:8081/inference", {
				method: "POST",
				body: data,
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
			});
	if (!response.ok) throw Error("Speech service unavailable");
	const result = (await response.json()) as { text?: unknown };
	return typeof result.text === "string"
		? result.text.trim().slice(0, 2000)
		: "";
}
export function speakLocally(text: string, signal: AbortSignal) {
	return new Promise<void>((resolve, reject) => {
		const speech = spawn("/usr/bin/say", [], {
			signal,
			stdio: ["pipe", "ignore", "ignore"],
		});
		speech.stdin.on("error", reject);
		speech.once("error", reject);
		speech.once("close", () => resolve());
		speech.stdin.end(text.replaceAll("[[", " ").slice(0, 500));
	});
}
