import "./zod-jitless";
import {
	inspectChatExport,
	type ChatExportRequest,
	type ChatExportResponse,
} from "./chat-export-reader";

self.onmessage = async ({ data }: MessageEvent<ChatExportRequest>) => {
	let response: ChatExportResponse;
	try {
		response = await inspectChatExport(data);
	} catch (error) {
		response = {
			error:
				error instanceof Error
					? error.message
					: "The export could not be read. Try choosing the conversations JSON file again.",
		};
	}
	self.postMessage(response);
};
