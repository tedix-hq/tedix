/**
 * Seeds the sample company (apps/os/dev/demo-pack) into the local core store
 * for `bun run-local --demo`: projects, Activity events, a saved Today digest and
 * Decisions cards with their decided history. Dates are relative to now. Responses are
 * immutable, so seeding only inserts missing rows; run-local rebuilds the demo
 * state directory when it is older than a week. Nothing here reads a tenant, and the demo API runs
 * with sending switched off (TEDIX_DEMO_SENDING_OFF).
 */
import { createHash } from "node:crypto";
import { runLocalPostgresSql } from "@tedix/db/test/local-postgres";
import {
	demoDecisionEnvelope,
	demoPackCards,
	demoPackFeed,
	demoFeedPolicy,
	demoTodayConfig,
	demoPackPresentations,
	demoPackWorkspaces,
	groupOf,
	uid,
} from "../apps/os/dev/demo-pack";
import opportunityCardsApp from "../apps/os/dev/demo-pack/opportunity-cards-app.json";
import opportunityCardsManifest from "../apps/os/dev/demo-pack/opportunity-cards-manifest.json";
import redditEventsApp from "../apps/os/dev/demo-pack/reddit-events-app.json";
import { replyCollectionStarter } from "../apps/os/scripts/build-reply-collection-starter";
import cards from "../apps/os/dev/demo-pack/cards.json";
import memoryFacts from "../apps/os/dev/demo-pack/memory-facts.json";
import blueprint from "../apps/os/dev/demo-pack/work-blueprint.json";
import {
	APP_WORKSPACE,
	OPPORTUNITIES_SHEET,
	ORG,
	REPLY_COLLECTION_APP,
	REPLY_COLLECTION_SHARE,
	REPLY_COLLECTION_SHEET,
	REVENUE_OPS,
	WORKSPACE,
} from "./local-demo-pack-ids";
import {
	LOCAL_CORE_DATABASE_URL_ENV,
	localCoreDatabaseUrl,
} from "./lib/local-core-postgres";
import { LOCAL_OS_URL } from "./lib/local-ports";

const USER = "00000000-0000-4000-8000-000000000002";
const TEDI = "00000000-0000-4000-8000-000000000004";
const PROJECT_KEYS = ["REDDIT", "FINANCE", "ONCALL"];
const DAY_MS = 86_400_000;

const q = (value: unknown): string =>
	value === null || value === undefined
		? "NULL"
		: typeof value === "number"
			? String(value)
			: `'${String(value).replaceAll("'", "''")}'`;
const json = (value: unknown): string => q(JSON.stringify(value));

export function demoPackSeedSql(nowMs: number = Date.now()): string {
	const at = (ms: number) => new Date(ms).toISOString();
	const now = at(nowMs);
	const sql: string[] = [
		`INSERT INTO os_workspaces (id, organization_id, name, description, status, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(REVENUE_OPS)}, ${q(ORG)}, 'Revenue Ops', 'A sample workspace to try Tedix with.', 'active', 'user', 'local-demo-owner', '2026-08-10T00:00:00.000Z', '2026-08-10T00:00:00.000Z') ON CONFLICT DO NOTHING;`,
		`UPDATE organizations SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('decisionLearning', ${json({ enabled: false, focusFeed: demoFeedPolicy, timezone: "Europe/Berlin" })}::jsonb) WHERE id = ${q(ORG)} AND metadata->'decisionLearning' IS NULL;`,
	];
	demoPackWorkspaces.forEach((space, i) => {
		sql.push(
			`INSERT INTO projects (id, org_id, key, name, description, status, lead_tedi_id, created_at, updated_at) VALUES (${q(uid(118, i + 1))}, ${q(ORG)}, ${q(PROJECT_KEYS[i])}, ${q(space.name)}, ${q(space.description)}, 'active', ${q(TEDI)}, ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		);
	});
	sql.push(
		`INSERT INTO os_workspaces (id, organization_id, name, description, status, visibility, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(WORKSPACE)}, ${q(ORG)}, 'Work', 'Activity and Decisions for the sample company.', 'active', 'org', 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
	);
	const appId = uid(49, 14);
	const appRevision = uid(50, 14);
	const eventApp = uid(49, 20);
	// Revision 1 had no page and a slot name the API refuses. Data seeded with
	// it moves to this one below.
	const eventRevision = uid(50, 21);
	const eventSlot = "reddit_feed";
	const connection = uid(71, 1);
	const connectionResource = uid(70, 3);
	const pollSkill = uid(72, 1);
	const eventType = "post.discovered";
	const pollResult = {
		events: cards
			.filter((card) => card.category === "Reddit")
			.slice(0, 8)
			.map((card, index) => ({
				id: `demo-post-${index + 1}`,
				type: eventType,
				data: { title: card.title, summary: card.story },
			})),
	};
	const appFiles = JSON.stringify(opportunityCardsApp);
	const appHash = createHash("sha256").update(appFiles).digest("hex");
	const codeLength = Object.values(opportunityCardsApp).reduce(
		(sum, source) => sum + source.length,
		0,
	);
	const eventCode = JSON.stringify(redditEventsApp);
	const eventCodeLength = Object.values(redditEventsApp).reduce(
		(sum, source) => sum + source.length,
		0,
	);
	const eventHash = createHash("sha256").update(eventCode).digest("hex");
	const replyRevision = uid(50, 24);
	const { files: replyFiles, manifest: replyCollection } =
		replyCollectionStarter().gadgets[0]!;
	const replyCode = JSON.stringify(replyFiles);
	const replyLength = Object.values(replyFiles ?? {}).reduce(
		(sum, source) => sum + source.length,
		0,
	);
	const replyHash = createHash("sha256").update(replyCode).digest("hex");
	const replyManifest = {
		...replyCollection,
		config: {
			...replyCollection.config,
			settings: {
				...(replyCollection.config?.settings as Record<string, unknown>),
				sampleRecipients: [
					"north@team.example",
					"river@team.example",
					"stone@team.example",
					"cloud@team.example",
					"fern@guest.example",
					"birch@guest.example",
					"moss@guest.example",
					"clover@guest.example",
				],
				shareUrl: `${LOCAL_OS_URL}/s/${REPLY_COLLECTION_SHARE}`,
			},
		},
	};
	const eventManifest = {
		entry: "tedix:runtime/v1",
		resourceGrants: [{ slot: eventSlot, operations: ["connections.call"] }],
		description: "Shows new Reddit posts as the feed delivers them.",
		// Local Tedix runs no schedules, so the feed itself delivers nothing.
		config: {
			version: 1,
			settings: { samplePosts: pollResult.events.map(({ data }) => data) },
		},
	};
	sql.push(
		`INSERT INTO os_workspaces (id, organization_id, name, description, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(APP_WORKSPACE)}, ${q(ORG)}, ${q(demoPackWorkspaces[0]!.name)}, ${q(demoPackWorkspaces[0]!.description)}, 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadgets (id, organization_id, workspace_id, name, current_revision_id, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(appId)}, ${q(ORG)}, ${q(APP_WORKSPACE)}, 'Opportunity cards', ${q(appRevision)}, 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id, created_at) VALUES (${q(appRevision)}, ${q(ORG)}, ${q(appId)}, 1, ${json(opportunityCardsManifest)}, 'user', 'local-demo-owner', ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_code_blobs (organization_id, sha256, files, code_length, created_at) VALUES (${q(ORG)}, ${q(appHash)}, ${q(appFiles)}, ${q(codeLength)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_code (revision_id, organization_id, gadget_id, files, code_length, files_sha256, created_at) VALUES (${q(appRevision)}, ${q(ORG)}, ${q(appId)}, '', ${q(codeLength)}, ${q(appHash)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadgets (id, organization_id, workspace_id, name, current_revision_id, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(eventApp)}, ${q(ORG)}, ${q(APP_WORKSPACE)}, 'Reddit events', ${q(eventRevision)}, 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id, created_at) VALUES (${q(eventRevision)}, ${q(ORG)}, ${q(eventApp)}, 2, ${json(eventManifest)}, 'user', 'local-demo-owner', ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_code_blobs (organization_id, sha256, files, code_length, created_at) VALUES (${q(ORG)}, ${q(eventHash)}, ${q(eventCode)}, ${q(eventCodeLength)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_code (revision_id, organization_id, gadget_id, files, code_length, files_sha256, created_at) VALUES (${q(eventRevision)}, ${q(ORG)}, ${q(eventApp)}, '', ${q(eventCodeLength)}, ${q(eventHash)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`UPDATE os_gadgets SET current_revision_id = ${q(eventRevision)} WHERE id = ${q(eventApp)} AND current_revision_id = ${q(uid(50, 20))};`,
		`INSERT INTO os_gadgets (id, organization_id, workspace_id, name, current_revision_id, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(REPLY_COLLECTION_APP)}, ${q(ORG)}, ${q(APP_WORKSPACE)}, 'Collect replies', ${q(replyRevision)}, 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id, created_at) VALUES (${q(replyRevision)}, ${q(ORG)}, ${q(REPLY_COLLECTION_APP)}, 2, ${json(replyManifest)}, 'user', 'local-demo-owner', ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_code_blobs (organization_id, sha256, files, code_length, created_at) VALUES (${q(ORG)}, ${q(replyHash)}, ${q(replyCode)}, ${q(replyLength)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_gadget_code (revision_id, organization_id, gadget_id, files, code_length, files_sha256, created_at) VALUES (${q(replyRevision)}, ${q(ORG)}, ${q(REPLY_COLLECTION_APP)}, '', ${q(replyLength)}, ${q(replyHash)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`UPDATE os_gadgets SET current_revision_id = ${q(replyRevision)} WHERE id = ${q(REPLY_COLLECTION_APP)} AND current_revision_id = ${q(uid(50, 23))};`,
		`INSERT INTO os_workspace_resources (id, organization_id, workspace_id, slot, provider_id, connection_scope, resource_type, provider_resource_id, name, created_by_kind, created_by_id, updated_at) VALUES (${q(uid(70, 23))}, ${q(ORG)}, ${q(APP_WORKSPACE)}, 'replies', 'tedix', 'tenant', 'output', ${q(REPLY_COLLECTION_SHEET)}, 'Collection replies', 'user', 'local-demo-owner', ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_share_links (id, organization_id, resource_type, resource_id, public_id, token_hash, role, standalone, created_by_kind, created_by_id, created_at) VALUES (${q(uid(75, 23))}, ${q(ORG)}, 'gadget', ${q(REPLY_COLLECTION_APP)}, ${q(REPLY_COLLECTION_SHARE)}, ${q(createHash("sha256").update(crypto.randomUUID()).digest("hex"))}, 'use', true, 'user', 'local-demo-owner', ${q(now)}) ON CONFLICT DO NOTHING;`,
		// The credential-free demo replays a recorded Reddit poll through the same skill result path.
		`INSERT INTO connection_instances (id, owner_user_id, organization_id, provider_id, label, token_ids, created_at, updated_at) VALUES (${q(connection)}, 'local-demo-owner', ${q(ORG)}, 'reddit', 'Reddit demo feed', '[]', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_workspace_resources (id, organization_id, workspace_id, slot, provider_id, connection_scope, connection_instance_id, resource_type, provider_resource_id, name, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(connectionResource)}, ${q(ORG)}, ${q(APP_WORKSPACE)}, ${q(eventSlot)}, 'reddit', 'tenant', ${q(connection)}, 'feed', 'demo', 'Reddit demo feed', 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO skill_entries (id, organization_id, tedi_id, title, content) VALUES (${q(pollSkill)}, ${q(ORG)}, ${q(TEDI)}, 'Reddit demo poll', 'Recorded Reddit opportunities for the local demo.') ON CONFLICT DO NOTHING;`,
		`INSERT INTO skill_runs (id, organization_id, skill_id, skill_revision, tedi_id, workflow_instance_id, runtime_environment, status, result, completed_at) VALUES (${q(uid(73, 1))}, ${q(ORG)}, ${q(pollSkill)}, 1, ${q(TEDI)}, 'local-demo-reddit-poll', 'development', 'completed', ${json(pollResult)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_connection_subscriptions (id, organization_id, gadget_id, connection_instance_id, connection_resource_id, event_type, poll_skill_id, poll_cursor_at) VALUES (${q(uid(74, 1))}, ${q(ORG)}, ${q(eventApp)}, ${q(connection)}, ${q(connectionResource)}, ${q(eventType)}, ${q(pollSkill)}, ${q(at(nowMs - DAY_MS))}) ON CONFLICT DO NOTHING;`,
		`UPDATE os_workspace_resources SET slot = ${q(eventSlot)} WHERE id = ${q(connectionResource)} AND slot = 'reddit-feed';`,
		// The Opportunities sheet's slot, and the sample tedi so its Agents view has a row.
		`INSERT INTO os_workspace_resources (id, organization_id, workspace_id, slot, provider_id, connection_scope, resource_type, provider_resource_id, name, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(uid(70, 1))}, ${q(ORG)}, ${q(APP_WORKSPACE)}, 'opportunities', 'tedix', 'tenant', 'output', ${q(OPPORTUNITIES_SHEET)}, 'Opportunities sheet', 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
		`INSERT INTO os_workspace_resources (id, organization_id, workspace_id, provider_id, connection_scope, resource_type, provider_resource_id, name, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(uid(70, 2))}, ${q(ORG)}, ${q(APP_WORKSPACE)}, 'tedix', 'tenant', 'tedi', ${q(TEDI)}, 'Local Tedi', 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
	);
	blueprint.gadgets.forEach((gadget, i) => {
		const id = uid(49, 10 + i);
		const revision = uid(50, 10 + i);
		sql.push(
			`INSERT INTO os_gadgets (id, organization_id, workspace_id, name, status, current_revision_id, created_by_kind, created_by_id, created_at, updated_at) VALUES (${q(id)}, ${q(ORG)}, ${q(WORKSPACE)}, ${q(gadget.name)}, 'active', ${q(revision)}, 'user', 'local-demo-owner', ${q(now)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
			`INSERT INTO os_gadget_revisions (id, organization_id, gadget_id, revision, manifest, created_by_kind, created_by_id, created_at) VALUES (${q(revision)}, ${q(ORG)}, ${q(id)}, 1, ${json(gadget.manifest.navigation.work === "feed" ? { ...gadget.manifest, config: { ...gadget.manifest.config, today: demoTodayConfig(TEDI, USER) } } : gadget.manifest)}, 'user', 'local-demo-owner', ${q(now)}) ON CONFLICT DO NOTHING;`,
		);
	});
	for (const [i, event] of demoPackFeed(nowMs).entries()) {
		const group =
			event.agent === "Reconciler" ? 1 : event.agent === "On-call" ? 2 : 0;
		sql.push(
			`INSERT INTO work_items (id, org_id, project_id, title, description, disposition, created_at, completed_at, admission_spec_revision, metadata) VALUES (${q(uid(172, i + 1))}, ${q(ORG)}, ${q(uid(118, group + 1))}, ${q(event.title)}, ${q(event.detail)}, 'completed', ${q(event.createdAt)}, ${q(event.createdAt)}, 'sample-pack-v1', ${json({ sampleData: true })}) ON CONFLICT DO NOTHING;`,
			`INSERT INTO work_events (id, org_id, work_item_id, event_type, actor_type, actor_id, payload, occurred_at) VALUES (${q(uid(171, i + 1))}, ${q(ORG)}, ${q(uid(172, i + 1))}, 'work.completed', 'tedi', ${q(TEDI)}, ${json({ summary: event.body, sampleData: true })}, ${q(event.createdAt)}) ON CONFLICT DO NOTHING;`,
		);
	}
	for (const { card, requestedAt } of demoPackCards(nowMs)) {
		const group = groupOf(card);
		const lesson = memoryFacts[group === 0 ? 1 : group === 1 ? 5 : 6]![1]!;
		const decision = demoDecisionEnvelope(card, group, {
			id: `fact-${group}`,
			text: lesson,
		});
		const resolved = card.status === "decided";
		const resolvedAt = at(Date.parse(requestedAt) + 40 * 60_000);
		const fence = uid(166, Number.parseInt(card.id.slice(-12), 16));
		sql.push(
			`INSERT INTO work_interactions (id, org_id, project_id, kind, status, subject, prompt, creator_type, creator_id, target_type, target_id, resolution_fence, created_at, resolved_at, version, metadata) VALUES (${q(card.id)}, ${q(ORG)}, ${q(uid(118, group + 1))}, 'question', 'open', ${q(card.title)}, ${q(`${card.evidence}\n\n${card.story}`)}, 'tedi', ${q(TEDI)}, 'user', ${q(USER)}, NULL, ${q(requestedAt)}, NULL, 1, ${json({ decisionDeck: decision, cardContent: card.story, sampleData: true, sourceLabel: card.evidence })}) ON CONFLICT DO NOTHING;`,
			`INSERT INTO work_interaction_attention (org_id, interaction_id, kind, need, asks, decided_at) VALUES (${q(ORG)}, ${q(card.id)}, 'needs_you', ${q(card.title)}, 0.9, ${q(requestedAt)}) ON CONFLICT DO NOTHING;`,
		);
		const presentation = demoPackPresentations[card.id];
		if (presentation)
			sql.push(
				`INSERT INTO work_interaction_card_presentations (org_id, interaction_id, person_id, request_version, presentation, updated_at) VALUES (${q(ORG)}, ${q(card.id)}, ${q(USER)}, 1, ${json(presentation)}, ${q(now)}) ON CONFLICT DO NOTHING;`,
			);
		if (resolved)
			sql.push(
				`INSERT INTO work_interaction_responses (id, org_id, interaction_id, resolved_request_version, resolution_fence, responder_type, responder_id, body, response_kind, resolves_request, metadata, responded_at) SELECT ${q(uid(168, Number.parseInt(card.id.slice(-12), 16)))}, ${q(ORG)}, ${q(card.id)}, 2, ${q(fence)}, 'user', ${q(USER)}, ${q(card.decision ?? "Useful")}, 'answer', TRUE, ${json({ sampleData: true })}, ${q(resolvedAt)} WHERE NOT EXISTS (SELECT 1 FROM work_interaction_responses WHERE interaction_id = ${q(card.id)});`,
			);
	}
	return `${sql.join("\n")}\n`;
}

if (import.meta.main) {
	const url = localCoreDatabaseUrl();
	if (!url)
		throw new Error(`Local seeding needs ${LOCAL_CORE_DATABASE_URL_ENV}`);
	await runLocalPostgresSql(url, demoPackSeedSql());
}
