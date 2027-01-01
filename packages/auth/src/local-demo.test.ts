import { describe, expect, test } from "vite-plus/test";
import {
	LOCAL_DEMO_PROJECT_ID,
	LOCAL_DEMO_TOKEN,
	resolveLocalDemoUser,
} from "./local-demo";

describe("local demo identity", () => {
	test("sample teammates can answer questions and read handover items only in the offline loopback demo", () => {
		const demo = {
			environment: "development",
			projectId: LOCAL_DEMO_PROJECT_ID,
			token: "local-demo-alex",
			url: "http://localhost/rpc/workInteractions/listInbox",
			enabled: true,
			sendingOff: true,
		};
		expect(resolveLocalDemoUser(demo)).toMatchObject({
			sub: "local-demo-alex",
			roles: ["member"],
		});
		expect(
			resolveLocalDemoUser({
				...demo,
				url: "http://localhost/rpc/osWorkspaces/outputs/get",
			}),
		).toMatchObject({ sub: "local-demo-alex", roles: ["member"] });
		for (const override of [
			{ environment: "production" },
			{ projectId: "other" },
			{ enabled: false },
			{ sendingOff: false },
			{ token: "local-demo-stranger" },
			{
				url: "https://api.example.com/rpc/workInteractions/respond",
				hostname: "localhost",
			},
			{ url: "http://localhost/rpc/workInteractions/create" },
			{ url: "http://localhost/rpc/members/removeMember" },
		])
			expect(resolveLocalDemoUser({ ...demo, ...override })).toBeNull();
	});
	test("accepts the exact demo token only on an isolated loopback runtime", () => {
		expect(
			resolveLocalDemoUser({
				environment: "development",
				projectId: LOCAL_DEMO_PROJECT_ID,
				token: LOCAL_DEMO_TOKEN,
				url: "http://localhost:8787/rpc/organizations/getMyOrganization",
			}),
		).toMatchObject({ sub: "local-demo-owner", roles: ["owner"] });
		expect(
			resolveLocalDemoUser({
				environment: "development",
				projectId: LOCAL_DEMO_PROJECT_ID,
				token: LOCAL_DEMO_TOKEN,
				url: "http://internal-worker/rpc",
				hostname: "localhost",
			}),
		).toMatchObject({ sub: "local-demo-owner" });
		expect(
			resolveLocalDemoUser({
				environment: "development",
				projectId: LOCAL_DEMO_PROJECT_ID,
				token: LOCAL_DEMO_TOKEN,
				url: "http://internal-worker/rpc",
				enabled: true,
			}),
		).toMatchObject({ sub: "local-demo-owner" });

		for (const rejected of [
			{
				environment: "production",
				projectId: LOCAL_DEMO_PROJECT_ID,
				token: LOCAL_DEMO_TOKEN,
				url: "http://localhost:8787/rpc",
			},
			{
				environment: "development",
				projectId: "P-production",
				token: LOCAL_DEMO_TOKEN,
				url: "http://localhost:8787/rpc",
			},
			{
				environment: "development",
				projectId: LOCAL_DEMO_PROJECT_ID,
				token: LOCAL_DEMO_TOKEN,
				url: "https://api.example.com/rpc",
			},
			{
				environment: "development",
				projectId: LOCAL_DEMO_PROJECT_ID,
				token: "not-the-demo-token",
				url: "http://127.0.0.1:8787/rpc",
			},
		]) {
			expect(resolveLocalDemoUser(rejected)).toBeNull();
		}
	});
});
