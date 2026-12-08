# Tedi Workstation Runtime

This Worker owns the native Cloudflare Sandbox processes and filesystem for
leased tedi Linux workstations. It uses the pinned Sandbox v1 SDK and
matching image. Tini keeps the container alive. Each container start installs
the ephemeral Cloudflare HTTPS interception CA into the system trust bundle,
because native exec processes do not inherit an entrypoint's environment.

The Durable Object records a logical execution intent before dispatch, then
persists its native process ID before returning success. Unknown launch outcomes
are never replayed. After nine idle minutes, the Durable Object saves a native
image-bound filesystem snapshot and destroys the container. The next access on
the exact same lease fence restores that snapshot. When the image changes, the
runtime starts a fresh container on the new image and streams the old checkout
and package cache from the saved snapshot. A failed transfer keeps the snapshot
available for retry until it expires. Portable repository checkpoints and
retained artifacts remain available for recovery after snapshot expiry. The
Agent runtime keeps tedi cognition and lightweight Computer scratch storage
separately.

| Path                                                | Purpose                                      |
| --------------------------------------------------- | -------------------------------------------- |
| `/home/tedi`                                        | Container home                               |
| `/workspace`                                        | Native container disk                        |
| `/home/tedi/workstation`                            | Symlink to `/workspace`; default command cwd |
| `/home/tedi/workstation/repos`                      | Repository checkouts                         |
| `/home/tedi/workstation/cache/package-managers/bun` | Shared Bun download cache                    |

`apps/tedi` uses the external `TEDI_WORKSTATION_RUNTIME_SANDBOX` namespace for
scoped computer tools. It owns lease authority, egress, repository preparation,
publication policy and preservation-aware cleanup. Native processes provide
status, output, timeout and cancellation; native file streams carry bytes.
There is no workstation computerd backend or stable SDK transport selection.

After opening Computer, a tedi can call `start_computer_preview` with a server
command and port, then share the returned `browserUrl`. The link requires an
active owner or admin sign-in in the Computer's organization. It streams from
the declared port while the server is running and its lease is active.
Preview pages support HTML and relative assets. Scripts, forms, and WebSockets
are disabled on the shared preview host. Installations must route their
cookie-isolated `UNTRUSTED_CONTENT_ORIGIN` through the artifact gateway or the
API Worker before links can open.

An idle workstation saves a native container snapshot and resumes from it,
so installed dependencies survive without a separate backup. `/health`
reports the exact deployed Git SHA. Worker and image versions must advance
together: guarded deployments request immediate container rollout with zero
active grace after current work has been preserved and drained.

An installation's Worker script and container application names are deployed
state, not free-form labels. Private release configuration owns those names.
Cloudflare binds a Durable Object namespace to one
container application; deploying a different application name for the same
workstation Durable Object namespace fails with
`DURABLE_OBJECT_ALREADY_HAS_APPLICATION`.

For an existing installation, preserve its Durable Object migration history.
Renaming `TediWorkstationSandbox` to `TediWorkstationRuntimeSandbox` requires
`renamed_classes`, not a fresh `new_sqlite_classes` entry for the existing
namespace. Never delete classes this Worker did not export.
