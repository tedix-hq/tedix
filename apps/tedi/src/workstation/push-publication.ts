import {
	CLOUD_PUSH_REASON,
	RUNNER_ONLY_REMOTE_PATTERN,
	runnerHandoffStep,
} from "@tedix/api-contract/utils/cloud-push";

const BEGIN = "TEDIX_PUBLICATION_BEGIN";
const END = "TEDIX_PUBLICATION_END";
const REFUSED_BEGIN = "TEDIX_REFUSED_PUSH_BEGIN";
const REFUSED_END = "TEDIX_REFUSED_PUSH_END";
export const PUSH_GUARD_MARKER = "TEDIX_PUSH_GUARD=";
export function scopedArtifactsPublicationRemote(input: {
	preparation: "shell" | "repository";
	workItemId?: string | null;
	attemptId?: string | null;
	repository?: { host: string; path: string } | null;
}): string | null {
	const repository = input.repository;
	if (
		input.preparation !== "shell" ||
		!input.workItemId ||
		!input.attemptId ||
		!repository ||
		!/^[a-f0-9]{32}\.artifacts\.cloudflare\.net$/.test(repository.host) ||
		!/^\/git\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*\.git$/.test(
			repository.path,
		)
	)
		return null;
	return `https://${repository.host}${repository.path}`;
}
const protectedPattern =
	"^(\\.github/|\\.githooks/|scripts/work/|scripts/db-access-exceptions\\.json$|packages/db/src/(schema/)|packages/db/migrations/)|(^|/)(bun\\.lock|package\\.json|Dockerfile|wrangler\\.jsonc|cloudflare\\.config\\.ts|worker-configuration\\.d\\.ts)$";
const quote = (value: string) => `'${value.replace(/'/g, "'\"'\"'")}'`;

export interface PushPublicationObservation {
	remote: string;
	ref: string | null;
	sourceSha: string | null;
	observedSha: string | null;
	observedAt: string;
	pushExitCode: number;
	status:
		| "observed"
		| "different"
		| "unavailable"
		| "unchanged"
		| "dry_run"
		| "failed";
}
export interface PushPublicationProof {
	status:
		| "not_applicable"
		| "pushed"
		| "unchanged"
		| "dry_run"
		| "partial"
		| "failed"
		| "unknown";
	observations: PushPublicationObservation[];
	error?: string;
}

/**
 * The repository's own pre-push gates, run here for a push the organization
 * lets this computer make itself. Any miss returns non-zero and the caller
 * falls back to the runner hand-off: a ref other than main, a history that
 * does not extend the remote, a protected or gate-script path, a commit not
 * tied to this lease's Work Item, uncommitted changes, or a failing gate. The
 * Work Attempt itself is checked where the credential is issued, outside the
 * container.
 */
function directPushChecks(workItemId: string): string {
	return `direct_push_reason=unknown
direct_push_checks() {
  local git="$TEDIX_REAL_GIT" root ranges=() profile gate_args=()
  root="$("$git" rev-parse --show-toplevel)" || { direct_push_reason=no_checkout; return 1; }
  [ -z "$("$git" status --porcelain --untracked-files=no)" ] || { direct_push_reason=uncommitted_changes; return 1; }
  while read -r local_ref local_sha remote_ref remote_sha; do
    [ "$remote_ref" = refs/heads/main ] || { direct_push_reason=not_main; return 1; }
    case "$local_sha" in ''|0000000000000000000000000000000000000000) direct_push_reason=deletion; return 1 ;; esac
    case "$remote_sha" in ''|0000000000000000000000000000000000000000) direct_push_reason=unknown_base; return 1 ;; esac
    [ "$("$git" rev-parse --verify HEAD)" = "$local_sha" ] || { direct_push_reason=not_checked_out; return 1; }
    "$git" merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null || { direct_push_reason=main_moved; return 1; }
    "$git" diff --name-only -z --no-renames "$remote_sha" "$local_sha" > "$input.direct" || { direct_push_reason=unreadable_diff; return 1; }
    protected_pattern=${quote(`${protectedPattern}|^scripts/`)}
    while IFS= read -r -d '' changed_path; do
      if [[ "$changed_path" =~ $protected_pattern ]]; then direct_push_reason=protected_path; return 1; fi
    done < "$input.direct"
    commits="$("$git" rev-list "$remote_sha..$local_sha")" || { direct_push_reason=unreadable_history; return 1; }
    [ -n "$commits" ] || { direct_push_reason=nothing_to_push; return 1; }
    for sha in $commits; do
      trailers="$("$git" show -s --format=%B "$sha" | "$git" interpret-trailers --parse)" || { direct_push_reason=unreadable_commit; return 1; }
      [ "$(printf '%s\\n' "$trailers" | grep -ci '^Work-Item:')" = 1 ] || { direct_push_reason=work_item_trailer; return 1; }
      [ "$(printf '%s\\n' "$trailers" | grep -i '^Work-Item:' | sed 's/^[^:]*:[[:space:]]*//;s/[[:space:]]*$//')" = ${quote(workItemId)} ] || { direct_push_reason=other_work_item; return 1; }
    done
    ranges+=(--base "$remote_sha" --head "$local_sha")
  done < "$input"
  [ "\${#ranges[@]}" -gt 0 ] || { direct_push_reason=nothing_to_push; return 1; }
  command -v bun >/dev/null 2>&1 && [ -f "$root/scripts/ci/preflight-gates.mjs" ] || { direct_push_reason=checks_unavailable; return 1; }
  profile="$("$git" config --get tedix.pushGateProfile || true)"
  if [ -z "$profile" ] || [ "$profile" = fast ]; then gate_args+=(--local-fast); fi
  # The gates start Git themselves: drop this hook's Git location and its
  # temporary hook directory, as the repository's own pre-push hook does.
  (
    cd "$root" || exit 1
    unset GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CEILING_DIRECTORIES GIT_COMMON_DIR GIT_DIR GIT_INDEX_FILE GIT_NAMESPACE GIT_OBJECT_DIRECTORY GIT_PREFIX GIT_WORK_TREE
    unset "GIT_CONFIG_KEY_$TEDIX_PUSH_CONFIG_INDEX" "GIT_CONFIG_VALUE_$TEDIX_PUSH_CONFIG_INDEX"
    if [ "$TEDIX_PUSH_CONFIG_WAS_SET" = true ]; then export GIT_CONFIG_COUNT="$TEDIX_PUSH_CONFIG_INDEX"; else unset GIT_CONFIG_COUNT; fi
    bun "$root/scripts/ci/preflight-gates.mjs" \${gate_args[@]+"\${gate_args[@]}"} --remote-url "$1" "\${ranges[@]}" >&2
  ) || { direct_push_reason=checks_failed; return 1; }
}`;
}

/** Git owns the exact source/destination tuples. This hook observes those tuples
 * and chains the repository hook with byte-identical stdin. It is installed for
 * one process through Git environment configuration, never repository config. */
function observerHook(
	directory: string,
	bypass: boolean,
	protectedPathExemptRemote: string | null,
	directPushWorkItemId: string | null,
): string {
	return `#!/usr/bin/env bash
set -u
records="$TEDIX_PUSH_RECORDS"
input="$(mktemp "$records/input.XXXXXX")" || exit 76
cat > "$input" || exit 76
printf '%s\\n' "$2" > "$input.remote"
${directPushWorkItemId ? directPushChecks(directPushWorkItemId) : ""}
if [ "\${TEDIX_PUSH_DRY_RUN:-false}" = false ]; then
  pushed=()
  while read -r local_ref local_sha remote_ref remote_sha; do
    case "$local_sha" in ''|0000000000000000000000000000000000000000) continue ;; esac
    pushed+=("$local_sha")
  done < "$input"
  if [ "${directPushWorkItemId ? "true" : "false"}" = true ] && ${quote(`${directory}/runner-only`)} match "$TEDIX_REAL_GIT" "$2"; then
    if direct_push_checks "$2"; then
      printf 'The checks passed. Pushing from this computer.\\n' >&2
      exit 0
    fi
    printf 'This computer cannot push these commits itself (%s). A runner publishes them instead.\\n' "$direct_push_reason" >&2
  fi
  ${quote(`${directory}/runner-only`)} hook "$TEDIX_REAL_GIT" "$2" \${pushed[@]+"\${pushed[@]}"} || exit 64
fi
if [ "${bypass ? "true" : "false"}" != true ] && [ "$2" != ${quote(protectedPathExemptRemote ?? "")} ]; then
  while read -r local_ref local_sha remote_ref remote_sha; do
    case "$local_sha" in ''|0000000000000000000000000000000000000000) continue ;; esac
    base="$remote_sha"
    case "$base" in
      0000000000000000000000000000000000000000)
        base="$(git config --local --get tedix.preparedStartSha || git rev-parse --verify origin/main)" || { printf '${PUSH_GUARD_MARKER}unavailable_push_base\\n'; exit 69; } ;;
    esac
    git diff --name-only -z --no-renames "$base" "$local_sha" > "$input.paths" || { printf '${PUSH_GUARD_MARKER}unavailable_push_diff\\n'; exit 69; }
    protected_pattern=${quote(protectedPattern)}
    while IFS= read -r -d '' changed_path; do
      if [[ "$changed_path" =~ $protected_pattern ]]; then
        printf '${PUSH_GUARD_MARKER}protected_path\\n'; exit 68
      fi
    done < "$input.paths"
  done < "$input"
fi
if [ -n "$TEDIX_PUSH_ORIGINAL_HOOK" ]; then
  # Remove only the observer override before running repository gates. Otherwise
  # their nested fixture Git processes inherit this temporary hook directory.
  unset "GIT_CONFIG_KEY_$TEDIX_PUSH_CONFIG_INDEX" "GIT_CONFIG_VALUE_$TEDIX_PUSH_CONFIG_INDEX"
  if [ "$TEDIX_PUSH_CONFIG_WAS_SET" = true ]; then
    export GIT_CONFIG_COUNT="$TEDIX_PUSH_CONFIG_INDEX"
  else
    unset GIT_CONFIG_COUNT
  fi
  "$TEDIX_PUSH_ORIGINAL_HOOK" "$@" < "$input"
  exit $?
fi
`;
}

/**
 * Refuses a push to a repository only a verified runner can publish to. It
 * decides on the push URL Git resolves, before Git contacts the remote, and
 * bundles the refused commits outside the per-command directory so the caller
 * can hand them to a runner. The pre-push hook repeats the check on the exact
 * URL, for a remote this script could not resolve.
 */
function runnerOnlyScript(
	directory: string,
	workItemId: string | null | undefined,
	directPush: boolean,
): string {
	return `#!/usr/bin/env bash
pattern=${quote(RUNNER_ONLY_REMOTE_PATTERN)}
runner_only() { shopt -s nocasematch; [[ "$1" =~ $pattern ]]; }
refuse() {
  repository="$1"; shift
  case "$repository" in *://*@*) repository="\${repository%%://*}://\${repository##*@}" ;; esac
  encoded="$(printf '%s' "$repository" | base64 | tr -d '\\n')"
  for sha in "$@"; do
    base=""; commits=0; bytes=0
    # The prepared start or the main branch, whichever leaves fewer commits.
    for start in "$(run_git config --local --get tedix.preparedStartSha)" "$(run_git merge-base "$sha" refs/remotes/origin/main 2>/dev/null)"; do
      [ -n "$start" ] && run_git merge-base --is-ancestor "$start" "$sha" 2>/dev/null || continue
      count="$(run_git rev-list --count "$start..$sha")" || continue
      if [ -z "$base" ] || [ "$count" -lt "$commits" ]; then base="$start"; commits="$count"; fi
    done
    if [ -n "$base" ] && [ "$commits" -gt 0 ]; then
      ref="refs/tedix/refused-push/$sha"; file="/tmp/tedix-refused-push-$sha"
      if run_git update-ref "$ref" "$sha" && run_git bundle create "$file.bundle" "$base..$ref" >/dev/null 2>&1 && base64 < "$file.bundle" | tr -d '\\n' > "$file.base64"; then
        bytes="$(wc -c < "$file.base64" | tr -d ' ')"
      fi
      rm -f "$file.bundle"; run_git update-ref -d "$ref"
    fi
    printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$encoded" "$sha" "\${base:--}" "$commits" "$bytes" >> ${quote(`${directory}/refused`)}
    # The observer records what the pre-push hook refuses.
    [ "$mode" = hook ] || printf '%s\\t-\\t%s\\t-\\t%s\\t64\\tfailed\\n' "$encoded" "$sha" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> ${quote(`${directory}/observations`)}
  done
  printf '${PUSH_GUARD_MARKER}runner_required\\n%s\\n' ${quote(`${CLOUD_PUSH_REASON} The push was refused and your commit is kept. ${runnerHandoffStep(workItemId ?? undefined)}`)}
  exit 64
}
globals=()
run_git() { "$git_bin" "\${globals[@]}" "$@"; }
mode="$1"; git_bin="$2"; shift 2
if [ "$mode" = match ]; then runner_only "$1"; exit $?; fi
# The pre-push hook decides a push this computer may make itself.
if [ "$mode" = check ] && [ "${directPush ? "true" : "false"}" = true ]; then exit 0; fi
if [ "$mode" = hook ]; then
  runner_only "$1" || exit 0
  refuse "$@"
fi
while [ "$1" != push ]; do
  globals+=("$1")
  case "$1" in -C|-c|--git-dir|--work-tree|--namespace|--config-env) shift; globals+=("$1") ;; esac
  shift
done
shift
options=true; take=""; repository=""; dry_run=false; words=()
for arg in "$@"; do
  if [ -n "$take" ]; then
    if [ "$take" = repository ]; then repository="$arg"; fi
    take=""; continue
  fi
  if [ "$options" = true ]; then
    case "$arg" in
      --) options=false; continue ;;
      --repo=*) repository="\${arg#--repo=}"; continue ;;
      --repo) take=repository; continue ;;
      --receive-pack|--exec|--push-option|-o) take=value; continue ;;
      --dry-run|--dry-ru|--dry-r|--dry|--dr) dry_run=true; continue ;;
      --no-dry-run) dry_run=false; continue ;;
      --*) continue ;;
      -*)
        short="\${arg#-}"
        case "\${short%%o*}" in *n*) dry_run=true ;; esac
        case "$short" in *o) take=value ;; esac
        continue ;;
    esac
  fi
  words+=("$arg")
done
[ "$dry_run" = false ] || exit 0
if [ "\${#words[@]}" -gt 0 ]; then repository="\${words[0]}"; fi
if [ -z "$repository" ]; then
  branch="$(run_git symbolic-ref --quiet --short HEAD)"
  repository="$(run_git config --get "branch.$branch.pushRemote" || run_git config --get remote.pushDefault || run_git config --get "branch.$branch.remote" || printf origin)"
fi
matched=""
while IFS= read -r url; do
  if runner_only "$url"; then matched="$url"; break; fi
done <<< "$(run_git remote get-url --push --all "$repository" 2>/dev/null || run_git ls-remote --get-url "$repository" 2>/dev/null)"
[ -n "$matched" ] || exit 0
shas=()
for refspec in "\${words[@]:1}"; do
  source="\${refspec#+}"; source="\${source%%:*}"
  sha="$([ -n "$source" ] && run_git rev-parse --verify --quiet "$source^{commit}")" || continue
  shas+=("$sha")
done
if [ "\${#shas[@]}" -eq 0 ]; then shas=("$(run_git rev-parse --verify HEAD)") || exit 64; fi
refuse "$matched" "\${shas[@]}"
`;
}

function observerScript(directory: string): string {
	return `#!/usr/bin/env bash
set -o pipefail
publication_dir=${quote(directory)}
git_bin="$1"; shift
globals=()
while [ "$#" -gt 0 ] && [ "$1" != push ]; do
  globals+=("$1")
  case "$1" in -C|-c|--git-dir|--work-tree|--namespace|--config-env) shift; globals+=("$1") ;; esac
  shift
done
[ "$#" -gt 0 ] || exit 76
shift
invocation="$(mktemp -d "$publication_dir/push.XXXXXX")" || exit 76
records="$invocation/records"; mkdir "$records" || exit 76
if [ "$("$git_bin" "\${globals[@]}" config --local --get tedix.workstationCheckout)" = true ]; then
  root="$("$git_bin" "\${globals[@]}" rev-parse --show-toplevel)" || exit 76
  hook="$root/.githooks/pre-push"
  [ -x "$hook" ] || { printf '${PUSH_GUARD_MARKER}canonical_hook_unavailable\\n'; exit 76; }
else
  hook="$("$git_bin" "\${globals[@]}" rev-parse --path-format=absolute --git-path hooks/pre-push)" || exit 76
  if [ ! -x "$hook" ]; then hook=""; fi
fi
mkdir "$invocation/hooks" || exit 76
cp "$publication_dir/pre-push" "$invocation/hooks/pre-push" || exit 76
export TEDIX_PUSH_RECORDS="$records" TEDIX_PUSH_ORIGINAL_HOOK="$hook"
export TEDIX_PUSH_CONFIG_INDEX="\${GIT_CONFIG_COUNT:-0}" TEDIX_PUSH_CONFIG_WAS_SET=false
if [ "\${GIT_CONFIG_COUNT+x}" = x ]; then export TEDIX_PUSH_CONFIG_WAS_SET=true; fi
case "$TEDIX_PUSH_CONFIG_INDEX" in ''|*[!0-9]*) exit 76 ;; esac
export "GIT_CONFIG_KEY_$TEDIX_PUSH_CONFIG_INDEX=core.hooksPath" "GIT_CONFIG_VALUE_$TEDIX_PUSH_CONFIG_INDEX=$invocation/hooks"
export GIT_CONFIG_COUNT=$((TEDIX_PUSH_CONFIG_INDEX + 1))
# CLI -c and inherited GIT_CONFIG_PARAMETERS take precedence over env-count.
# A conflicting override must refuse before push, never bypass the observer.
[ "$("$git_bin" "\${globals[@]}" config --get core.hooksPath)" = "$invocation/hooks" ] || { printf '${PUSH_GUARD_MARKER}conflicting_hook_override\\n'; exit 76; }
dry_run=false; options=true; skip_value=false
for arg in "$@"; do
  if [ "$skip_value" = true ]; then skip_value=false; continue; fi
  # Refspecs can appear after the option separator.
  case "$arg" in
    +*|:*) printf '${PUSH_GUARD_MARKER}forbidden_refspec=%s\\n' "$arg"; exit 64 ;;
  esac
  if [ "$options" = false ]; then continue; fi
  case "$arg" in
    --) options=false ;;
    --f|--fo|--for|--forc|--force|--force-*|--m|--mi|--mir|--mirr|--mirro|--mirror|--d|--de|--del|--dele|--delet|--delete|--p|--pr|--pru|--prun|--prune|--n|--no|--no-|--no-v|--no-ve|--no-ver|--no-veri|--no-verif|--no-verify) printf '${PUSH_GUARD_MARKER}forbidden_option=%s\\n' "$arg"; exit 64 ;;
    --repo|--receive-pack|--exec|--push-option|-o) skip_value=true ;;
    --dry-run|--dry-ru|--dry-r|--dry|--dr) dry_run=true ;;
    --no-dry-run) dry_run=false ;;
    --*) ;;
    -*)
      short="\${arg#-}"; short="\${short%%o*}"
      case "$short" in *f*|*d*) printf '${PUSH_GUARD_MARKER}forbidden_option=%s\\n' "$arg"; exit 64 ;; esac
      case "$short" in *n*) dry_run=true ;; esac
      ;;
  esac
done
export TEDIX_PUSH_DRY_RUN="$dry_run"
"$git_bin" "\${globals[@]}" push --porcelain "$@" > "$invocation/stdout"
push_status=$?
cat "$invocation/stdout"
# Each remote invokes pre-push separately, including an up-to-date push.
found=false
for input in "$records"/input.*; do
  case "$input" in *.remote|*.paths) continue ;; esac
  [ -f "$input" ] || continue
  found=true
  remote="$(cat "$input.remote")"
  # Do not copy URL credentials, query strings or fragments into receipts.
  display="$remote"
  case "$display" in *://*) prefix="\${display%%://*}"; rest="\${display#*://}"; display="$prefix://\${rest##*@}" ;; esac
  display="\${display%%\\?*}"; display="\${display%%#*}"
  encoded="$(printf '%s' "$display" | base64 | tr -d '\\n')"
  observed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if [ ! -s "$input" ]; then
    status=failed
    if [ "$push_status" -eq 0 ]; then status=unchanged; fi
    if [ "$dry_run" = true ]; then status=dry_run; fi
    printf '%s\\t-\\t-\\t-\\t%s\\t%s\\t%s\\n' "$encoded" "$observed_at" "$push_status" "$status" >> "$publication_dir/observations"
  fi
  while read -r local_ref local_sha remote_ref remote_sha; do
    status=unavailable; actual=-
    if [ "$dry_run" = true ]; then
      status=dry_run
    else
      observed="$("$git_bin" "\${globals[@]}" ls-remote --refs --exit-code "$remote" "$remote_ref" 2>/dev/null)"
      read_status=$?
      if [ "$read_status" -eq 0 ]; then
        actual="$(printf '%s\\n' "$observed" | awk -v ref="$remote_ref" '$2 == ref { print $1 }')"
        if [ "$actual" = "$local_sha" ]; then status=observed; else status=different; fi
      elif [ "$read_status" -eq 2 ]; then
        status=different
      fi
    fi
    printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$encoded" "$remote_ref" "$local_sha" "$actual" "$observed_at" "$push_status" "$status" >> "$publication_dir/observations"
  done < "$input"
done
if [ "$found" = false ]; then
  printf -- '-\\t-\\t-\\t-\\t%s\\t%s\\tunavailable\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$push_status" >> "$publication_dir/observations"
fi
exit "$push_status"
`;
}

/**
 * A push must be visible in the submitted command before the workstation will
 * permit the real Git process to publish. This deliberately broad check can
 * classify quoted text as a push; the in-container wrapper then observes that
 * no Git push occurred. The declared Bun push script is observed the same way;
 * other runtime-expanded commands fail closed instead of interpreting scripts.
 */
export function commandMayPush(command: string): boolean {
	const literal = command.replace(/[\\'"`]/g, "");
	return (
		/\bgit\b[\s\S]*\bpush\b/i.test(literal) ||
		/\bbun\s+run\s+push(?:\s|$|[;&|])/i.test(literal)
	);
}

function gitWrapperScript(directory: string, allowPush: boolean): string {
	return `#!/usr/bin/env bash
set -u
git_bin="${"${TEDIX_REAL_GIT:-/usr/bin/git}"}"
args=("$@")
index=0
while [ "$index" -lt "$#" ]; do
  arg="${"${args[$index]}"}"
  if [ "$arg" = push ]; then
    ${quote(`${directory}/runner-only`)} check "$git_bin" "$@" || exit 64
    [ "${allowPush ? "true" : "false"}" = true ] || { printf '${PUSH_GUARD_MARKER}undeclared_push\\nThe push must be visible in the command submitted to the computer. Declare git push or bun run push directly in that command.\\n'; exit 64; }
    exec ${quote(`${directory}/observe`)} "$git_bin" "$@"
  fi
  case "$arg" in
    -C|-c|--git-dir|--work-tree|--namespace|--config-env) index=$((index + 2)); continue ;;
    --git-dir=*|--work-tree=*|--namespace=*|--config-env=*|-C?*|-c?*|-p|--paginate|-P|--no-pager|--bare|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks|--no-lazy-fetch|--no-advice) index=$((index + 1)); continue ;;
    -v|--version|-h|--help|--exec-path|--html-path|--man-path|--info-path|--list-cmds=*)
      [ "$((index + 1))" -ne "$#" ] || exec "$git_bin" "$@"
      ;;
    -*) ;;
    *) exec "$git_bin" "$@" ;;
  esac
  printf '${PUSH_GUARD_MARKER}unknown_global_option\\n'
  exit 64
done
exec "$git_bin" "$@"
`;
}

/** The outer shell emits the complete observation block after
 * user output, even when a user command ends with exit/exec or masks a failed
 * push with `; true`. Full stdout retains it for detached receipt readback. */
export async function workstationCommandWithPushPublication(
	command: string,
	options: {
		allowPush?: boolean;
		bypassReason?: string | null;
		/** Trusted, profile-scoped Artifacts Git URL; never supplied by the command. */
		protectedPathExemptRemote?: string | null;
		/** Named in the runner handoff a refused push prints. */
		workItemId?: string | null;
		/**
		 * The organization lets this computer push checked commits to a
		 * runner-only repository. Decided by the caller from stored records,
		 * never by the command. Needs `workItemId`.
		 */
		directPush?: boolean;
	} = {},
): Promise<string> {
	const directory = `/tmp/tedix-publication-${crypto.randomUUID()}`;
	const observer = `${directory}/observe`;
	const gitWrapper = `${directory}/git`;
	const allowPush = options.allowPush ?? commandMayPush(command);
	const bypass = options.bypassReason?.trim();
	const directPushWorkItemId =
		options.directPush && options.workItemId ? options.workItemId : null;
	return [
		"export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=Never GIT_ASKPASS=/bin/false GH_PROMPT_DISABLED=1 GIT_HTTP_LOW_SPEED_LIMIT=1 GIT_HTTP_LOW_SPEED_TIME=30",
		`mkdir -m 700 ${quote(directory)} || exit 76`,
		`trap ${quote(`rm -rf ${quote(directory)}`)} EXIT`,
		// Encoding prevents quoting growth through the existing nested job/session shells.
		`printf %s ${quote(btoa(observerScript(directory)))} | base64 -d > ${quote(observer)} || exit 76`,
		`printf %s ${quote(btoa(gitWrapperScript(directory, allowPush)))} | base64 -d > ${quote(gitWrapper)} || exit 76`,
		`printf %s ${quote(btoa(observerHook(directory, Boolean(bypass), options.protectedPathExemptRemote ?? null, directPushWorkItemId)))} | base64 -d > ${quote(`${directory}/pre-push`)} || exit 76`,
		`printf %s ${quote(btoa(runnerOnlyScript(directory, options.workItemId, directPushWorkItemId !== null)))} | base64 -d > ${quote(`${directory}/runner-only`)} || exit 76`,
		`chmod 700 ${quote(`${directory}/runner-only`)} ${quote(observer)} ${quote(gitWrapper)} ${quote(`${directory}/pre-push`)} || exit 76`,
		`touch ${quote(`${directory}/observations`)}`,
		`export TEDIX_REAL_GIT="$(command -v git)" PATH=${quote(directory)}:"$PATH"`,
		...(bypass
			? [
					`printf 'TEDIX_PUSH_GUARD_BYPASS=%s\\n' ${quote(bypass.slice(0, 200))}`,
				]
			: []),
		`bash -c ${quote(command)}`,
		"tedix_command_status=$?",
		`if [ -s ${quote(`${directory}/refused`)} ]; then printf '\\n${REFUSED_BEGIN}\\n'; cat ${quote(`${directory}/refused`)}; printf '${REFUSED_END}\\n'; fi`,
		`printf '\\n${BEGIN}\\n'`,
		`cat ${quote(`${directory}/observations`)}`,
		`printf '${END}\\n'`,
		'exit "$tedix_command_status"',
	].join("\n");
}

export interface RefusedPushCommit {
	repository: string;
	sha: string;
	/** The commit the bundle starts from, or null when none could be found. */
	baseSha: string | null;
	commits: number;
	/** Length of the saved bundle text; 0 when nothing was saved. */
	bundleLength: number;
}

/** Where a refused push leaves its commits, as a base64 Git bundle. */
export function refusedPushBundlePath(sha: string): string {
	return `/tmp/tedix-refused-push-${sha}.base64`;
}

/** The commits of each push refused because only a runner may publish them. */
export function refusedPushCommits(
	stdout: string | undefined,
): RefusedPushCommit[] {
	const start = stdout?.lastIndexOf(`\n${REFUSED_BEGIN}\n`) ?? -1;
	if (!stdout || start < 0) return [];
	const block = stdout.slice(start + REFUSED_BEGIN.length + 2);
	const end = block.indexOf(`${REFUSED_END}\n`);
	if (end < 0) return [];
	const commits = new Map<string, RefusedPushCommit>();
	for (const line of block.slice(0, end).split("\n")) {
		const match =
			/^([A-Za-z0-9+/=]+)\t([a-f0-9]{40})\t([a-f0-9]{40}|-)\t(\d+)\t(\d+)$/.exec(
				line,
			);
		if (!match) continue;
		commits.set(match[2]!, {
			repository: atob(match[1]!),
			sha: match[2]!,
			baseSha: match[3] === "-" ? null : match[3]!,
			commits: Number(match[4]),
			bundleLength: Number(match[5]),
		});
	}
	return [...commits.values()];
}

/** Absence/truncation is unknown, never an empty successful publication. */
export function pushPublicationProof(
	stdout: string | undefined,
): PushPublicationProof {
	const unknown = (error: string): PushPublicationProof => ({
		status: "unknown",
		observations: [],
		error,
	});
	if (!stdout) return unknown("Publication observation is unavailable");
	const start = stdout.lastIndexOf(`\n${BEGIN}\n`);
	if (start < 0)
		return unknown("Publication observation is unavailable or truncated");
	const block = stdout.slice(start + BEGIN.length + 2);
	const end = block.indexOf(`${END}\n`);
	if (end < 0) return unknown("Publication observation is incomplete");
	const lines = block.slice(0, end).trim().split("\n").filter(Boolean);
	if (!lines.length) return { status: "not_applicable", observations: [] };
	const observations: PushPublicationObservation[] = [];
	for (const line of lines) {
		const [
			remote,
			ref,
			sourceSha,
			observedSha,
			observedAt,
			exit,
			status,
			extra,
		] = line.split("\t");
		if (
			extra !== undefined ||
			!remote ||
			!observedAt ||
			!Number.isFinite(Date.parse(observedAt)) ||
			!/^\d+$/.test(exit ?? "") ||
			![
				"observed",
				"different",
				"unavailable",
				"unchanged",
				"dry_run",
				"failed",
			].includes(status ?? "")
		)
			return unknown("Malformed publication observation");
		if (
			![sourceSha, observedSha].every(
				(value) =>
					value === "-" || /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value ?? ""),
			)
		)
			return unknown("Malformed publication commit identity");
		if (
			status === "observed" &&
			(sourceSha === "-" ||
				sourceSha !== observedSha ||
				!ref?.startsWith("refs/"))
		)
			return unknown("Contradictory publication observation");
		try {
			observations.push({
				remote:
					remote === "-"
						? "unknown"
						: new TextDecoder().decode(
								Uint8Array.from(atob(remote), (char) => char.charCodeAt(0)),
							),
				ref: ref === "-" ? null : ref!,
				sourceSha: sourceSha === "-" ? null : sourceSha!,
				observedSha: observedSha === "-" ? null : observedSha!,
				observedAt,
				pushExitCode: Number(exit),
				status: status as PushPublicationObservation["status"],
			});
		} catch {
			return unknown("Malformed publication remote identity");
		}
	}
	const observed = observations.some((entry) => entry.status === "observed");
	const failed = observations.some(
		(entry) =>
			entry.pushExitCode !== 0 ||
			entry.status === "failed" ||
			entry.status === "different",
	);
	const unavailable = observations.some(
		(entry) => entry.status === "unavailable",
	);
	const status = failed
		? observed
			? "partial"
			: "failed"
		: unavailable
			? observed
				? "partial"
				: "unknown"
			: observed
				? "pushed"
				: observations.every((entry) => entry.status === "dry_run")
					? "dry_run"
					: "unchanged";
	return {
		status,
		observations,
		...(["failed", "partial", "unknown"].includes(status)
			? {
					error:
						"Publication was not fully verified; inspect each destination observation before retrying",
				}
			: {}),
	};
}
