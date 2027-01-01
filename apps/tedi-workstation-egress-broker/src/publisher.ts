import { WorkerEntrypoint } from "cloudflare:workers";
import { isRunnerOnlyRepository } from "@tedix/api-contract/utils/cloud-push";
import type { BrokerEnv } from "./broker-response";
import { installationTokenForRepository } from "./github-app";
import { recordGitHubAudit } from "./github-authority";

export interface PublishMainInput {
	organizationId: string;
	tediId: string;
	workItemId: string;
	attemptId: string;
	installationId: number;
	repositoryId: number;
	repository: string;
	/** The main commit the checked change sits on. */
	expected: string;
	/** The checked commit. */
	next: string;
	/** Base64 Git pack holding what `next` adds. */
	pack: string;
}

export type PublishMainResult = "published" | "moved" | "refused";

const SHA = /^[a-f0-9]{40}$/;
const ZERO = "0".repeat(40);
const REF = "refs/heads/main";

function packetLine(text: string): string {
	return (
		(new TextEncoder().encode(text).length + 4).toString(16).padStart(4, "0") +
		text
	);
}

/**
 * One fast-forward of main, sent by this Worker with its own token. No
 * container takes part, so none ever holds write access.
 */
export async function publishMain(
	env: BrokerEnv,
	input: PublishMainInput,
	fetchImpl: typeof fetch = fetch,
): Promise<PublishMainResult> {
	if (
		!isRunnerOnlyRepository(input.repository) ||
		!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(input.repository) ||
		![input.expected, input.next].every(
			(sha) => SHA.test(sha) && sha !== ZERO,
		) ||
		input.expected === input.next
	)
		return "refused";
	const { value } = await installationTokenForRepository(env, {
		contents: "write",
		installationId: input.installationId,
		repositoryId: input.repositoryId,
		repository: input.repository,
	});
	const remote = `https://github.com/${input.repository}.git`;
	const headers = {
		Authorization: `Basic ${btoa(`x-access-token:${value.token}`)}`,
		"User-Agent": "tedix-workstation-egress-broker",
	};
	const readMain = async () => {
		const advertised = await fetchImpl(
			`${remote}/info/refs?service=git-receive-pack`,
			{ headers, redirect: "manual" },
		);
		return advertised.ok
			? new RegExp(`([a-f0-9]{40}) ${REF}[\\0\\n]`).exec(
					await advertised.text(),
				)?.[1]
			: undefined;
	};
	const current = await readMain();
	if (!current) return "refused";
	// An earlier try of this same push already landed.
	if (current === input.next) return "published";
	if (current !== input.expected) return "moved";
	const command = new TextEncoder().encode(
		`${packetLine(`${input.expected} ${input.next} ${REF}\0 report-status\n`)}0000`,
	);
	const pack = Uint8Array.from(atob(input.pack), (char) => char.charCodeAt(0));
	const body = new Uint8Array(command.length + pack.length);
	body.set(command);
	body.set(pack, command.length);
	const audit = (outcome: string) =>
		recordGitHubAudit(
			env,
			{
				attemptId: input.attemptId,
				installationId: input.installationId,
				intent: "push",
				leaseId: "cloud-publisher",
				organizationId: input.organizationId,
				repository: input.repository,
				repositoryId: input.repositoryId,
				requestId: crypto.randomUUID(),
				routeId: "cloud-publisher",
				tediId: input.tediId,
				workItemId: input.workItemId,
				workstationId: "cloud-publisher",
			},
			"github.app.cloud_publication",
			{ outcome, before: input.expected, after: input.next },
		);
	// Recorded before the write, so a push is never made without a trace.
	await audit("requested");
	let report = "";
	try {
		const response = await fetchImpl(`${remote}/git-receive-pack`, {
			method: "POST",
			headers: {
				...headers,
				"Content-Type": "application/x-git-receive-pack-request",
				Accept: "application/x-git-receive-pack-result",
			},
			body,
			redirect: "manual",
		});
		if (response.ok) report = await response.text();
	} catch {
		// A lost reply says nothing; main itself is read below.
	}
	const published =
		(report.includes("unpack ok") && report.includes(`ok ${REF}\n`)) ||
		(!report && (await readMain()) === input.next);
	await audit(published ? "succeeded" : "rejected").catch(() => undefined);
	if (published) return "published";
	// A refused ref update may only mean main moved; the next round reads it again.
	return report.includes(`ng ${REF}`) ? "moved" : "refused";
}

/** Bound only by the publisher. RPC, so no proxied request can reach it. */
export class PublisherEntrypoint extends WorkerEntrypoint<BrokerEnv> {
	publishMain(input: PublishMainInput): Promise<PublishMainResult> {
		if (this.env.GITHUB_APP_ENABLED !== "true")
			return Promise.resolve("refused");
		return publishMain(this.env, input);
	}
}
