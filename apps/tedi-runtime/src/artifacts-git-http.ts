import type { HttpClient } from "isomorphic-git";
import { TimeoutError } from "./with-timeout";

const ARTIFACTS_GIT_REQUEST_TIMEOUT_MS = 30_000;

export type ArtifactsAssertReady = () => Promise<void>;

/** Collect upload bytes before fencing the actual HTTP effect. Response bytes are original receipts. */
export function createArtifactsGitHttp(
	assertReady?: ArtifactsAssertReady,
): HttpClient {
	return {
		request: async ({
			url,
			method = "GET",
			headers = {},
			body,
			signal,
			fetchOptions = {},
		}) => {
			let upload: Uint8Array<ArrayBuffer> | undefined;
			if (body) {
				const parts: Uint8Array[] = [];
				let size = 0;
				for await (const part of body) {
					parts.push(part);
					size += part.byteLength;
				}
				upload = new Uint8Array(size);
				let offset = 0;
				for (const part of parts) {
					upload.set(part, offset);
					offset += part.byteLength;
				}
			}
			await assertReady?.();
			const timeout = AbortSignal.timeout(ARTIFACTS_GIT_REQUEST_TIMEOUT_MS);
			const callerSignal = signal ?? fetchOptions.signal;
			const requestSignal = callerSignal
				? AbortSignal.any([timeout, callerSignal])
				: timeout;
			const requestError = (error: unknown) =>
				timeout.aborted && requestSignal.reason === timeout.reason
					? new TimeoutError(
							"Artifacts Git request",
							ARTIFACTS_GIT_REQUEST_TIMEOUT_MS,
						)
					: error;

			let response: Response;
			try {
				response = await fetch(url, {
					...fetchOptions,
					method,
					headers,
					body: upload,
					signal: requestSignal,
				});
			} catch (error) {
				throw requestError(error);
			}
			async function* received() {
				if (!response.body) return;
				const reader = response.body.getReader();
				try {
					for (;;) {
						const next = await reader.read();
						if (next.done) return;
						yield next.value;
					}
				} catch (error) {
					throw requestError(error);
				} finally {
					reader.releaseLock();
				}
			}
			return {
				url: response.url,
				method,
				statusCode: response.status,
				statusMessage: response.statusText,
				headers: Object.fromEntries(response.headers),
				body: received(),
			};
		},
	};
}
