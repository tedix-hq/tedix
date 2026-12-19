import {
	PortableTediGitReadAccessOutputSchema,
	PortableTediImportBeginOutputSchema,
	PortableTediSnapshotSectionSchema,
	PortableTediSnapshotPageOutputSchema,
	type PortableTediManifest,
} from "@tedix/api-contract/schemas/portable-tedi";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import type { TedixHomeClient } from "./home-client";

export type Section =
	(typeof PortableTediSnapshotSectionSchema.options)[number];
export type GitAccess = ReturnType<
	typeof PortableTediGitReadAccessOutputSchema.parse
>;
type ImportAccess = ReturnType<
	typeof PortableTediImportBeginOutputSchema.parse
>;

function portableGatewayValue(raw: unknown): unknown {
	const normalized = normalizeCodeResult(raw);
	if (normalized.truncated) {
		throw new Error(truncationErrorMessage(normalized));
	}
	const value = normalized.value;
	if (isRecord(value) && value.ok === false) {
		const detail = value.error;
		const message =
			typeof detail === "string"
				? detail
				: isRecord(detail) && typeof detail.message === "string"
					? detail.message
					: "Portable tedi gateway call failed";
		throw new Error(message);
	}
	return value;
}

/** Retry Code Mode rate-limit replies, honoring retryAfter, up to four attempts. */
async function runGatewayCode(
	client: TedixHomeClient,
	code: string,
): Promise<unknown> {
	for (let attempt = 0; attempt < 4; attempt++) {
		try {
			return await client.runCode(code);
		} catch (error) {
			const message = String(error);
			if (
				attempt === 3 ||
				!/Rate limit exceeded|Too many requests/i.test(message)
			) {
				throw error;
			}
			const retryAfter = /"retryAfter":(\d+)/.exec(message);
			const seconds = retryAfter ? Number(retryAfter[1]) : 60;
			await Bun.sleep(Math.min(120, Math.max(1, seconds)) * 1000);
		}
	}
	throw new Error("Portable gateway retry exhausted");
}

const PORTABLE_REQUEST_TIMEOUT_MS = 120_000;

/** Bound one signed HTTP request, including its body, so a stalled server fails plainly. */
async function withRequestTimeout<T>(
	label: string,
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	try {
		return await run(AbortSignal.timeout(timeoutMs));
	} catch (error) {
		if (error instanceof Error && error.name === "TimeoutError") {
			throw new Error(
				`${label} timed out after ${Math.ceil(timeoutMs / 1000)}s; retry when Tedix responds`,
			);
		}
		throw error;
	}
}

export interface PortableTediSource {
	gitAccess(tediId: string): Promise<GitAccess>;
	readPage(input: {
		access: GitAccess;
		tediId: string;
		section: Section;
		afterId?: string;
	}): Promise<{ text: string; nextAfterId: string | null; rowCount: number }>;
}

export interface PortableTediDestination {
	begin(
		manifest: PortableTediManifest,
		destinationSlug: string,
	): Promise<ImportAccess>;
	upload(input: {
		access: ImportAccess;
		section: Section | "skillLinks";
		rows: unknown[];
	}): Promise<void>;
	verify(input: {
		tediId: string;
		manifest: PortableTediManifest;
	}): Promise<void>;
}

export function gatewayPortableTediDestination(
	client: TedixHomeClient,
	{ requestTimeoutMs = PORTABLE_REQUEST_TIMEOUT_MS } = {},
): PortableTediDestination {
	const readback = gatewayPortableTediSource(client, { requestTimeoutMs });
	return {
		async begin(manifest, destinationSlug) {
			const value = portableGatewayValue(
				await runGatewayCode(
					client,
					`async () => await tedis.begin_portable_tedi_import(${JSON.stringify({ manifest, destinationSlug })})`,
				),
			);
			if (!isRecord(value))
				throw new Error("Invalid portable import access result");
			const payload = { ...value };
			delete payload.completionEvidence;
			return PortableTediImportBeginOutputSchema.parse(payload);
		},
		async upload({ access, section, rows }) {
			const base = new URL(access.snapshot.url);
			if (
				base.pathname !== `/portable/tedis/${access.tediId}/import` ||
				base.username ||
				base.password ||
				base.search ||
				base.hash
			) {
				throw new Error("Portable import URL does not match the destination");
			}
			const url = new URL(`${base.pathname}/${section}`, base.origin);
			const receipt = await withRequestTimeout(
				`Portable import ${section}`,
				requestTimeoutMs,
				async (signal) => {
					const response = await fetch(url, {
						method: "POST",
						headers: {
							Authorization: `Bearer ${access.snapshot.token}`,
							"X-Tedix-Portable-Manifest": access.manifestSha256,
							"Content-Type": "application/json",
						},
						body: JSON.stringify({ section, rows }),
						redirect: "error",
						signal,
					});
					if (!response.ok) {
						throw new Error(
							`Portable import ${section} HTTP ${response.status}`,
						);
					}
					try {
						return (await response.json()) as unknown;
					} catch {
						throw new Error(
							`Portable import ${section} receipt is not JSON (HTTP ${response.status}, ${response.headers.get("content-type") ?? "no content type"})`,
						);
					}
				},
			);
			if (!isRecord(receipt) || receipt.acceptedRows !== rows.length) {
				throw new Error(`Portable import ${section} receipt mismatch`);
			}
		},
		async verify({ tediId, manifest }) {
			const access = await readback.gitAccess(tediId);
			if (
				access.identity.name !== manifest.identity.name ||
				access.identity.avatar !== manifest.identity.avatar ||
				JSON.stringify(access.identity.installedSkills) !==
					JSON.stringify(manifest.identity.installedSkills) ||
				access.identity.installedPlugins.length !== 0 ||
				access.bindings.apps.length !== 0
			) {
				throw new Error("Portable destination identity or grants mismatch");
			}
			for (const section of PortableTediSnapshotSectionSchema.options) {
				let afterId: string | undefined;
				let observed = 0;
				for (let pageIndex = 0; pageIndex < 10_000; pageIndex++) {
					const page = await readback.readPage({
						access,
						tediId,
						section,
						afterId,
					});
					observed += page.rowCount;
					if (!page.nextAfterId) break;
					if (page.nextAfterId === afterId || pageIndex === 9_999) {
						throw new Error(
							`Portable destination ${section} cursor did not advance`,
						);
					}
					afterId = page.nextAfterId;
				}
				if (observed !== manifest.files[section].count) {
					throw new Error(`Portable destination ${section} count mismatch`);
				}
			}
		},
	};
}

/** Code Mode authorizes the transfer; bounded bulk pages use its signed URL. */
export function gatewayPortableTediSource(
	client: TedixHomeClient,
	{ requestTimeoutMs = PORTABLE_REQUEST_TIMEOUT_MS } = {},
): PortableTediSource {
	return {
		async gitAccess(tediId) {
			const value = portableGatewayValue(
				await runGatewayCode(
					client,
					`async () => await tedis.issue_portable_git_read_access({tediId:${JSON.stringify(tediId)}})`,
				),
			);
			if (!isRecord(value))
				throw new Error("Invalid portable Git access result");
			// Code Mode attaches its receipt to tool results; it is not bundle data.
			const payload = { ...value };
			delete payload.completionEvidence;
			return PortableTediGitReadAccessOutputSchema.parse(payload);
		},
		async readPage({ access, tediId, section, afterId }) {
			const base = new URL(access.snapshot.url);
			if (
				base.pathname !== `/portable/tedis/${tediId}/snapshot` ||
				base.username ||
				base.password ||
				base.search ||
				base.hash
			) {
				throw new Error("Portable snapshot URL does not match the tedi");
			}
			const url = new URL(`${base.pathname}/${section}`, base.origin);
			url.searchParams.set("limit", "500");
			if (afterId) url.searchParams.set("afterId", afterId);
			const page = PortableTediSnapshotPageOutputSchema.parse(
				await withRequestTimeout(
					`Portable snapshot ${section}`,
					requestTimeoutMs,
					async (signal) => {
						const response = await fetch(url, {
							headers: { Authorization: `Bearer ${access.snapshot.token}` },
							redirect: "error",
							signal,
						});
						if (!response.ok) {
							throw new Error(
								`Portable snapshot ${section} HTTP ${response.status}`,
							);
						}
						return response.json();
					},
				),
			);
			if (page.section !== section) {
				throw new Error(`Portable snapshot ${section} response mismatch`);
			}
			return {
				text: page.rows.map((row) => JSON.stringify(row)).join("\n"),
				nextAfterId: page.nextAfterId,
				rowCount: page.rows.length,
			};
		},
	};
}
