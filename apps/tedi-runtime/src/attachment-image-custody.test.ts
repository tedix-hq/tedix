import assert from "node:assert/strict";
import type { ResidencyProvider } from "@tedix/api-contract/schemas/data-residency";
import { encodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { attachmentImageModelRef } from "./attachment-image-route";
import type { AzureChatEnv } from "./llm";
import { privateInferenceOriginGuard } from "./runtime-inference-origin";
import { resolveTurnImageParts } from "@tedix/voice/stt";
import { describeTurnImages } from "./image-description";
import { runtimeFacetTurns } from "./runtime-facet-turns";

const pixel =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4S8AAAAASUVORK5CYII=";
const screenshot = [
	{
		type: "image" as const,
		fileName: "Screenshot.png",
		mimeType: "image/png",
		content: `data:image/png;base64,${pixel}`,
	},
];
const vision = modelCatalogEntry("openai/vision-fixture", { payer: "tenant" });
const textOnly = modelCatalogEntry("openai/text-fixture", {
	imageInput: "unsupported",
	payer: "tenant",
});
const euAzure = modelCatalogEntry("azure-openai/eu-vision-fixture");
const catalog = modelCatalogConfig([vision, textOnly, euAzure]);
type Host = ThisParameterType<typeof runtimeFacetTurns.resolveAttachmentTurn>;
// No platform Azure chat deployment: the tedi's own model decides.
function host(
	admitted: boolean,
	modelRef: string,
	extra: Record<string, unknown> = {},
): Host {
	return {
		env: {},
		state: { orgId: "org-1", tediId: "tedi-1" },
		runtimeAdmission: () => (admitted ? {} : null),
		ensureModelPolicy: async () => {},
		modelOverrideForSurface: () => ({ modelRef }),
		attachmentImageFacts: async () => ({ catalog, residency: null }),
		tediAigMetadata: () => {
			throw new Error("no model request expected");
		},
		...extra,
	} as unknown as Host;
}

// A tedi holding image custody on a vision-capable tenant model shows the
// screenshot to that model.
const admitted = await runtimeFacetTurns.resolveAttachmentTurn.call(
	host(true, vision.ref),
	"fix the loading ui",
	screenshot,
);
assert.equal(admitted.images.length, 1);

// A text-only model gets the attachment note and no image request is made.
for (const custody of [true, false]) {
	const textTurn = await runtimeFacetTurns.resolveAttachmentTurn.call(
		host(custody, textOnly.ref),
		"fix the loading ui",
		screenshot,
	);
	assert.deepEqual(textTurn.images, []);
	assert.match(textTurn.content, /fix the loading ui/);
	assert.match(textTurn.content, /Attachments received/);
	assert.match(textTurn.content, /Screenshot\.png/);
}

// EU residency admits images only on an EU provider that lists image input
// for that deployment.
const euMember = (modalities: Array<"text" | "image">) =>
	({
		memberKey: "eu-azure",
		revision: 1,
		execution: {
			provider: "azure-openai",
			requestModel: euAzure.modelId,
			autoRouting: null,
		},
		modalities,
		jurisdiction: "eu",
		credentialRef: "EU_AZURE_KEY",
		evidenceRef: "evidence",
		expiresAt: "2099-01-01T00:00:00.000Z",
		enabled: true,
	}) as unknown as ResidencyProvider;
const euRef = (modelRef: string, modalities: Array<"text" | "image">) =>
	attachmentImageModelRef({
		env: {} as AzureChatEnv,
		modelRef,
		facts: {
			catalog,
			residency: { mode: "eu", providers: [euMember(modalities)] },
		},
		now: Date.now(),
	});
assert.equal(euRef(euAzure.ref, ["text", "image"]), euAzure.ref);
assert.equal(euRef(euAzure.ref, ["text"]), null);
assert.equal(euRef(vision.ref, ["text", "image"]), null);

// Without custody the image is described by the tedi's own tenant model: the
// request is admitted on the organization's own-key route, as an image
// request, billed to the turn's run.
const admissions: Array<Record<string, unknown>> = [];
const described = await runtimeFacetTurns.resolveAttachmentTurn.call(
	host(false, vision.ref, {
		env: {
			AI_GATEWAY_ACCOUNT_ID: "account",
			AI_GATEWAY_LLM_ID: "gateway",
			CF_AI_GATEWAY_TOKEN: "gateway-token",
			SECRETS_MASTER_KEY: "fixture-signing-secret",
			TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
			API_SERVICE: {
				fetch: async (request: Request) => {
					admissions.push(JSON.parse(await request.text()));
					return Response.json({ json: { allowed: false, code: "x" } });
				},
			},
		},
		observerBeforeDispatch: () => fixtureOriginGuard("org-1"),
		tediAigMetadata: (source: string, turn: { runId: string }) => ({
			orgId: "org-1",
			tediId: "tedi-1",
			source,
			attribution: encodeAiGatewayAttribution({
				runId: turn.runId,
				workItemId: "system:chat",
			}),
		}),
	}),
	"fix the loading ui",
	screenshot,
	{ runId: "run-1", sessionKey: "session-1" },
);
assert.equal(admissions.length, 1);
const admission = JSON.stringify(admissions[0]);
assert.match(admission, /"provider":"openai"/);
assert.match(admission, /"requestModel":"vision-fixture"/);
assert.match(admission, /"residencyModality":"image"/);
assert.match(admission, /"runId":"run-1"/);
assert.doesNotMatch(admission, /azure/);
// A refused description still names the image.
assert.deepEqual(described.images, []);
assert.match(described.content, /Screenshot\.png/);

// The vision request carries the image itself and its answer becomes text.
const [image] = resolveTurnImageParts(screenshot).images;
let sent: string[] = [];
const description = await describeTurnImages([image!], async ({ images }) => {
	sent = images;
	return JSON.stringify({
		images: [{ description: "A spinner overlaps the card titles." }],
	});
});
assert.equal(sent.length, 1);
assert.match(sent[0]!, /^data:image\/png;base64,/);
assert.match(description, /Screenshot\.png/);
assert.match(description, /spinner overlaps the card titles/);

// A malformed answer falls back to the file-name note.
const fellBack = await describeTurnImages([image!], async () => "not json");
assert.match(fellBack, /Attachments received/);
assert.match(fellBack, /Screenshot\.png/);

function fixtureOriginGuard(orgId: string) {
	const owner = { orgId, tediId: "tedi-1", objectId: "a".repeat(64) };
	return privateInferenceOriginGuard(
		{
			kind: "unselected_native",
			root: {
				owner,
				objectName: "fixture-root",
				className: "AgentTediDO",
				path: [],
				generation: 0,
			},
			selected: {
				owner,
				className: "AgentTediDO",
				identityName: "fixture-root",
				facetName: null,
				path: [],
				generation: 0,
			},
			configurationHash: "b".repeat(64),
		},
		() => {},
	);
}
