// Forward a test guest's microphone frames to the host's built speech helper.
// No file paths or commands are accepted over the socket.
import { createServer } from "node:net";
import { join } from "node:path";
import { macSpeech } from "../src/mac-listener";

const speech = macSpeech(join(import.meta.dirname, ".."));
if ((await speech.languages(["en-US"]))["en-US"] !== "ready")
	throw Error("Build the speech helper and enable English recognition first");

createServer((socket) => {
	const listener = speech.listen(["en-US"], (event) => {
		if (event.type === "closed") socket.end();
		else socket.write(JSON.stringify(event) + "\n");
	});
	socket.setTimeout(15000, () => socket.destroy());
	socket.on("data", (chunk) => listener.write(chunk));
	socket.on("error", () => socket.destroy());
	socket.once("close", () => listener.close());
}).listen(18082, "127.0.0.1");
