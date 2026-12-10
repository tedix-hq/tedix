import { expect, it } from "vite-plus/test";
import { assertDocsFilePath } from "./authoring-policy";
import {
	assertArtifactsRepositoryUrl,
	assertBranch,
	assertContentRoot,
	assertRepositoryUrl,
	gitProviderAuthorization,
} from "./source";

it("rejects traversal, shell input, embedded credentials, private hosts and wrong providers", () => {
	expect(() => assertContentRoot("../secrets")).toThrow();
	expect(() => assertBranch("main; curl bad")).toThrow();
	expect(() =>
		assertRepositoryUrl("generic", "https://token@example.com/private.git"),
	).toThrow();
	expect(() =>
		assertRepositoryUrl("generic", "https://127.0.0.1/repo.git"),
	).toThrow();
	expect(() =>
		assertRepositoryUrl("github", "https://gitlab.com/acme/docs.git"),
	).toThrow();
	expect(
		assertRepositoryUrl("github", "https://github.com/acme/docs.git"),
	).toBe("https://github.com/acme/docs.git");
});

it("binds an Artifacts remote to the selected repository", () => {
	const remote =
		"https://00000000000000000000000000000000.artifacts.cloudflare.net/git/example-account/tedix-public-docs.git";
	expect(assertArtifactsRepositoryUrl(remote, "tedix-public-docs")).toBe(
		remote,
	);
	expect(() =>
		assertArtifactsRepositoryUrl(remote, "another-repository"),
	).toThrow();
});

it.each([
	"../private/secrets.md",
	"/absolute.md",
	"guide/../private.md",
	"image.png",
	"",
])(
	"keeps docs file reads and writes inside the Markdown surface: %s",
	(path) => {
		expect(() => assertDocsFilePath(path)).toThrow();
	},
);

it("converts a governed bearer token to the provider's Git smart-HTTP auth", () => {
	expect(gitProviderAuthorization("github", "Bearer tenant-token")).toBe(
		`Basic ${btoa("x-access-token:tenant-token")}`,
	);
	expect(gitProviderAuthorization("gitlab", "Bearer tenant-token")).toBe(
		`Basic ${btoa("oauth2:tenant-token")}`,
	);
	expect(gitProviderAuthorization("generic", "Bearer tenant-token")).toBe(
		"Bearer tenant-token",
	);
});
