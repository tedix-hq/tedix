import { TelegramAdapter } from "@chat-adapter/telegram";

/**
 * The library puts the bot token in every request URL, and a failed fetch can
 * quote that URL. These two methods make all of its token-bearing requests, so
 * errors are cleaned here, before the library, the Agents fiber runner or the
 * Worker runtime can log them.
 */
export class TokenSafeTelegramAdapter extends TelegramAdapter {
	protected override async telegramFetch<TResult>(
		...args: Parameters<TelegramAdapter["telegramFetch"]>
	): Promise<TResult> {
		try {
			return await super.telegramFetch<TResult>(...args);
		} catch (error) {
			throw withoutBotToken(error, this.staticBotToken);
		}
	}

	protected override async downloadFile(
		fileId: string,
	): Promise<Buffer | ArrayBuffer> {
		try {
			return await super.downloadFile(fileId);
		} catch (error) {
			throw withoutBotToken(error, this.staticBotToken);
		}
	}
}

function withoutBotToken(error: unknown, token: string | undefined): Error {
	const clean = (text: string) => {
		// The URL pattern also covers a token the URL parser escaped or trimmed.
		const urls = text.replace(
			/\/bot\d+(?::|%3A)[^/\s"'<>)]*/gi,
			"/bot[redacted]",
		);
		return token ? urls.replaceAll(token, "[redacted]") : urls;
	};
	const copy = (source: Error): Error => {
		const safe = new Error(clean(source.message));
		safe.name = source.name;
		safe.stack = clean(source.stack ?? "");
		return safe;
	};
	if (!(error instanceof Error)) return new Error(clean(String(error)));
	// An aborted request surfaces as a DOMException, whose message is read-only.
	if (error instanceof DOMException) return copy(error);
	// Keep the library's own error object: it branches on the error class.
	error.message = clean(error.message);
	error.stack = clean(error.stack ?? "");
	const nested = error as { cause?: unknown; originalError?: unknown };
	for (const key of ["cause", "originalError"] as const)
		if (nested[key] instanceof Error) nested[key] = copy(nested[key]);
	return error;
}
