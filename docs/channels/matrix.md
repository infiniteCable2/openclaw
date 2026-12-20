---
summary: "Matrix support status, setup, and configuration examples"
read_when:
  - Setting up Matrix in OpenClaw
  - Configuring Matrix E2EE and verification
title: "Matrix"
---

Matrix is a downloadable channel plugin (`@openclaw/matrix`) built on the official `matrix-js-sdk`. It supports DMs, rooms, threads, media, reactions, polls, location, and E2EE.

Node remains the recommended runtime. Matrix also accepts the [opt-in Bun runtime](/install/bun); E2EE requires the Matrix SDK's native crypto bindings to be available for your platform.

Matrix account and token-hash stores follow the effective `database.families.state.engine`
(or `database.engine` when inherited). PostgreSQL gives each root its own local
anchor and remote namespace, including its serialized crypto state. Stop the
Gateway and use [database port](/gateway/postgresql#migrate-an-existing-installation)
to move existing roots; changing config alone does not migrate them. Keep the
Matrix plugin installed so backup, restore, updates, and Doctor can discover its
retained roots, including disabled accounts.

`openclaw matrix verify status`, `verify bootstrap`, and `verify device` route
through the local Gateway when it is running. Update an older Gateway if it does
not support this routing; failed requests are never replayed locally.

Other `openclaw matrix` commands require the local Gateway to be stopped,
including device diagnostics: preparing the account can update its crypto state.
Stop the Gateway through its service owner, run the command, then restart it.
Commands refuse before loading account state when a Gateway owns the state
directory. Offline ownership lasts through crypto persistence and client shutdown.

After an interrupted encrypted session, `openclaw matrix doctor inspect` reports
accounts that need explicit snapshot recovery. This recovery subtree remains available
when a pending plugin migration withholds other Matrix commands. After explicit
recovery, finish pending migrations with `openclaw update repair` or
`openclaw doctor --fix` before restarting the Gateway. Clean sessions retain their crypto
guard files; do not delete them. See [encrypted-state recovery](/channels/matrix/encryption)
before accepting a snapshot rollback.

<CardGroup cols={3}>
  <Card title="Setup" icon="download" href="/channels/matrix/setup">
    Install the plugin and connect a homeserver account.
  </Card>
  <Card title="Encryption" icon="lock" href="/channels/matrix/encryption">
    Enable E2EE and verify the gateway device.
  </Card>
  <Card title="Matrix migration" icon="arrows-rotate" href="/channels/matrix-migration">
    Encrypted-state recovery limits and the upgrade flow.
  </Card>
</CardGroup>

## What each page covers

- [Matrix setup](/channels/matrix/setup) — install the plugin, point it at a homeserver, choose auth, and control invites and allowlists.
- [Matrix access control](/channels/matrix/access-control) — DM and room policy, allowlists, bot-to-bot traffic, context visibility, and command authorization.
- [Matrix message behavior](/channels/matrix/messaging) — streaming previews, inbound voice-note transcription, and reactions.
- [Matrix rich messages and approvals](/channels/matrix/rich-messages) — structured reply controls, approval event metadata, and exec approval prompts.
- [Matrix encryption and verification](/channels/matrix/encryption) — E2EE setup, device verification, cross-signing repair, room-key backup, and crypto-store layout.
- [Matrix threads and sessions](/channels/matrix/threads-and-sessions) — session routing, reply threading, ACP conversation bindings, and room history context.
- [Matrix accounts and homeservers](/channels/matrix/accounts-and-homeservers) — multi-account layout, private/LAN homeservers, proxies, profiles, direct-room repair, and target resolution.

## Where each section moved

Every section heading from the previous single-page version keeps its anchor here, so an existing link such as `/channels/matrix#streaming-previews` still resolves. Each entry points at the page that now holds the content.

- <a id="install" />[Install](/channels/matrix/setup#install)
- <a id="setup" />[Setup](/channels/matrix/setup#setup)
- <a id="interactive-setup" />[Interactive setup](/channels/matrix/setup#interactive-setup)
- <a id="minimal-config" />[Minimal config](/channels/matrix/setup#minimal-config)
- <a id="auto-join" />[Auto-join](/channels/matrix/setup#auto-join)
- <a id="group-join-introductions" />[Group join introductions](/channels/matrix/setup#group-join-introductions)
- <a id="allowlist-target-formats" />[Allowlist target formats](/channels/matrix/setup#allowlist-target-formats)
- <a id="account-id-normalization" />[Account ID normalization](/channels/matrix/setup#account-id-normalization)
- <a id="cached-credentials" />[Cached credentials](/channels/matrix/setup#cached-credentials)
- <a id="environment-variables" />[Environment variables](/channels/matrix/setup#environment-variables)
- <a id="configuration-example" />[Configuration example](/channels/matrix/setup#configuration-example)
- <a id="streaming-previews" />[Streaming previews](/channels/matrix/messaging#streaming-previews)
- <a id="voice-messages" />[Voice messages](/channels/matrix/messaging#voice-messages)
- <a id="reply-controls-and-presentations" />[Reply controls and presentations](/channels/matrix/rich-messages#reply-controls-and-presentations)
- <a id="approval-metadata" />[Approval metadata](/channels/matrix/rich-messages#approval-metadata)
- <a id="self-hosted-push-rules-for-quiet-finalized-previews" />[Self-hosted push rules for quiet finalized previews](/channels/matrix/rich-messages#self-hosted-push-rules-for-quiet-finalized-previews)
- <a id="bot-to-bot-rooms" />[Bot-to-bot rooms](/channels/matrix/access-control#bot-to-bot-rooms)
- <a id="encryption-and-verification" />[Encryption and verification](/channels/matrix/encryption#encryption-and-verification)
- <a id="enable-encryption" />[Enable encryption](/channels/matrix/encryption#enable-encryption)
- <a id="status-and-trust-signals" />[Status and trust signals](/channels/matrix/encryption#status-and-trust-signals)
- <a id="verify-this-device-with-a-recovery-key" />[Verify this device with a recovery key](/channels/matrix/encryption#verify-this-device-with-a-recovery-key)
- <a id="bootstrap-or-repair-cross-signing" />[Bootstrap or repair cross-signing](/channels/matrix/encryption#bootstrap-or-repair-cross-signing)
- <a id="room-key-backup" />[Room-key backup](/channels/matrix/encryption#room-key-backup)
- <a id="listing%2C-requesting%2C-and-responding-to-verifications" />[Listing, requesting, and responding to verifications](/channels/matrix/encryption#listing%2C-requesting%2C-and-responding-to-verifications)
- <a id="multi-account-notes" />[Multi-account notes](/channels/matrix/encryption#multi-account-notes)
- <a id="profile-management" />[Profile management](/channels/matrix/accounts-and-homeservers#profile-management)
- <a id="threads" />[Threads](/channels/matrix/threads-and-sessions#threads)
- <a id="session-routing-(sessionscope)" />[Session routing (`sessionScope`)](</channels/matrix/threads-and-sessions#session-routing-(sessionscope)>)
- <a id="reply-threading-(threadreplies)" />[Reply threading (`threadReplies`)](</channels/matrix/threads-and-sessions#reply-threading-(threadreplies)>)
- <a id="thread-inheritance-and-slash-commands" />[Thread inheritance and slash commands](/channels/matrix/threads-and-sessions#thread-inheritance-and-slash-commands)
- <a id="acp-conversation-bindings" />[ACP conversation bindings](/channels/matrix/threads-and-sessions#acp-conversation-bindings)
- <a id="thread-binding-config" />[Thread binding config](/channels/matrix/threads-and-sessions#thread-binding-config)
- <a id="reactions" />[Reactions](/channels/matrix/messaging#reactions)
- <a id="history-context" />[History context](/channels/matrix/threads-and-sessions#history-context)
- <a id="context-visibility" />[Context visibility](/channels/matrix/access-control#context-visibility)
- <a id="dm-and-room-policy" />[DM and room policy](/channels/matrix/access-control#dm-and-room-policy)
- <a id="direct-room-repair" />[Direct room repair](/channels/matrix/accounts-and-homeservers#direct-room-repair)
- <a id="exec-approvals" />[Exec approvals](/channels/matrix/rich-messages#exec-approvals)
- <a id="slash-commands" />[Slash commands](/channels/matrix/access-control#slash-commands)
- <a id="multi-account" />[Multi-account](/channels/matrix/accounts-and-homeservers#multi-account)
- <a id="private%2Flan-homeservers" />[Private/LAN homeservers](/channels/matrix/accounts-and-homeservers#private%2Flan-homeservers)
- <a id="proxying-matrix-traffic" />[Proxying Matrix traffic](/channels/matrix/accounts-and-homeservers#proxying-matrix-traffic)
- <a id="target-resolution" />[Target resolution](/channels/matrix/accounts-and-homeservers#target-resolution)
- <a id="listing-requesting-and-responding-to-verifications" />[Listing, requesting, and responding to verifications](/channels/matrix/encryption#listing-requesting-and-responding-to-verifications)
- <a id="session-routing-sessionscope" />[Session routing (`sessionScope`)](/channels/matrix/threads-and-sessions#session-routing-sessionscope)
- <a id="reply-threading-threadreplies" />[Reply threading (`threadReplies`)](/channels/matrix/threads-and-sessions#reply-threading-threadreplies)
- <a id="private/lan-homeservers" />[Private/LAN homeservers](/channels/matrix/accounts-and-homeservers#private/lan-homeservers)
- <a id="startup-behavior" />[Startup behavior](/channels/matrix/encryption#startup-behavior)
- <a id="verification-notices" />[Verification notices](/channels/matrix/encryption#verification-notices)
- <a id="deleted-or-invalid-matrix-device" />[Deleted or invalid Matrix device](/channels/matrix/encryption#deleted-or-invalid-matrix-device)
- <a id="device-hygiene" />[Device hygiene](/channels/matrix/encryption#device-hygiene)
- <a id="crypto-store" />[Crypto store](/channels/matrix/encryption#crypto-store)

## Configuration reference

Allowlist-style user fields (`groupAllowFrom`, `dm.allowFrom`, `groups.<room>.users`) accept full Matrix user IDs (safest). Non-ID entries are ignored by default. If `dangerouslyAllowNameMatching: true` is set, exact Matrix directory display-name matches are resolved at startup and whenever the allowlist changes while the monitor is running; unresolvable entries are ignored at runtime.

Room allowlist keys (`groups`, legacy `rooms`) should be room IDs or aliases. Plain room-name keys are ignored by default; `dangerouslyAllowNameMatching: true` restores best-effort lookup against joined room names.

### Account and connection

- `enabled`: enable or disable the channel.
- `name`: optional display label for the account.
- `defaultAccount`: preferred account ID when multiple Matrix accounts are configured.
- `accounts`: named per-account overrides. Top-level `channels.matrix` values are inherited as defaults.
- `homeserver`: homeserver URL, for example `https://matrix.example.org`.
- `network.dangerouslyAllowPrivateNetwork`: allow this account to connect to `localhost`, LAN/Tailscale IPs, or internal hostnames.
- `proxy`: optional HTTP(S) proxy URL for Matrix traffic. Per-account override supported.
- `userId`: full Matrix user ID (`@bot:example.org`).
- `accessToken`: access token for token-based auth. Plaintext and SecretRef values supported across env/file/exec/store providers ([Secrets Management](/gateway/secrets)).
- `password`: password for password-based login. Plaintext and SecretRef values supported.
- `deviceId`: explicit Matrix device ID.
- `deviceName`: device display name used at password-login time.
- `avatarUrl`: stored self-avatar URL for profile sync and `profile set` updates.
- `initialSyncLimit`: maximum number of events fetched during startup sync.

### Encryption

- `encryption`: enable E2EE. Default: `false`.
- `startupVerification`: `"if-unverified"` (default when E2EE is on) or `"off"`. Auto-requests self-verification on startup when this device is unverified.
- `startupVerificationCooldownHours`: cooldown before the next automatic startup request. Default: `24`.
- `rtc`: optional fail-closed MatrixRTC audio-call configuration. It requires a pinned `authServiceUrl`, an absolute `mediaBridgeCommand`, a registered `transcriptionProvider`, provider settings, and exact `{ roomId, userId, agentId }` admissions. Default: disabled.
  An admission can opt a verified Matrix device into native Node pairing with
  `nodeDevices: [{ deviceId: "MATRIXDEVICE" }]`. After pairing, add the public
  OpenClaw `nodeId` to that same entry to allow device commands during the
  device's active Assistant Voice session. Commands that require a call use
  the exact Matrix device, native Node, agent and active session. Enable
  `allowCrossChannelAccess` for an explicitly shared Node to keep a separate
  encrypted link open outside calls. Private cross-channel turns can read device
  status, explicitly enabled location and sensor data, and assigned go-e charger
  data over that link. Commands that require the current Assistant Voice
  session keep their existing admission and command grants.
  The optional `inventory: { name: "Example Phone", kind: "phone" }` on a pinned
  entry sets the physical device label and category in private device inventory.
  The paired device ID and transport name remain independent of that label.
  While the phone is offline or its tool catalog is loading, the private
  inventory can report approved features under `waitingActions`. The list
  describes the pairing. Live Android grants and the current turn determine
  which tools appear under `actions` and can run.
  An admission can also list `inputDevices` with `deviceId`, an `input-`-prefixed `id`, `name`,
  and `kind` for Matrix clients that only identify an input source. The
  configured inventory entry appears in eligible private conversations with
  an empty action list. The verified source is per-turn context and grants no
  commands.
  This requires a client that supports the encrypted Matrix Node carrier.

### Access and policy

`openclaw config validate` warns about missing `dm.allowFrom` entries, including account overrides and inherited defaults. For `dm.policy: "open"`, add `"*"` to the indicated nested allowlist or run `openclaw doctor --fix`; for `"allowlist"`, add the intended Matrix user IDs.

- `groupPolicy`: `"open"`, `"allowlist"`, or `"disabled"`. Default: `"allowlist"`.
- `groupAllowFrom`: allowlist of user IDs for room traffic.
- `mentionPatterns`: scoped regex patterns for room mentions. Object with `{ mode: "allow"|"deny", allowIn: [roomId, ...], denyIn: [roomId, ...] }`. Controls whether configured `agents.entries.*.groupChat.mentionPatterns` apply per-room.
  Formatted `matrix.to` mentions must still visibly name the bot. Malformed or repetitive HTML is scanned in linear time and does not bypass mention requirements.
- `dm.enabled`: when `false`, ignore all DMs. Default: `true`.
- `dm.policy`: `"pairing"` (default), `"allowlist"`, `"open"`, or `"disabled"`. Applies after the bot has joined and classified the room as a DM; it does not affect invite handling.
- `dm.allowFrom`: allowlist of user IDs for DM traffic.
- `dm.sessionScope`: `"per-user"` (default) or `"per-room"`.
- `dm.threadReplies`: DM-only override for reply threading (`"off"`, `"inbound"`, `"always"`).
- `allowBots`: accept messages from other configured Matrix bot accounts (`true` or `"mentions"`).
- `allowlistOnly`: when `true`, forces all active DM policies (except `"disabled"`) and `"open"` group policies to `"allowlist"`. Does not change `"disabled"` policies.
- `dangerouslyAllowNameMatching`: when `true`, allows Matrix display-name directory lookup for user allowlist entries and joined-room name lookup for room allowlist keys. Prefer full `@user:server` IDs and room IDs or aliases.
- `autoJoin`: `"always"`, `"allowlist"`, or `"off"`. Default: `"off"`. Applies to every Matrix invite, including DM-style invites.
- `autoJoinAllowlist`: rooms/aliases allowed when `autoJoin` is `"allowlist"`. Only room IDs, aliases, or `*` can match; the runtime warns about and ignores other entries (for example a user ID, which belongs in `dm.allowFrom`). Alias entries resolve against the homeserver, not against state claimed by the invited room.
- `contextVisibility`: supplemental context visibility (`"all"` default, `"allowlist"`, `"allowlist_quote"`).

### Reply behavior

- `joinIntro`: introduce when the bot joins an allowed group room. Default: `true`. Per-account override: `accounts.<accountId>.joinIntro`.
- `replyToMode`: `"off"` (default), `"first"`, `"all"`, or `"batched"`.
- `threadReplies`: `"off"`, `"inbound"` (default), or `"always"`.
- `threadBindings`: per-channel overrides for thread-bound session routing and lifecycle.
- `streaming`: nested object `{ mode, chunkMode, block: { enabled, coalesce }, preview: { toolProgress }, progress: { label, labels, maxLines, maxLineChars, toolProgress } }`. `mode` is `"off"` (default), `"partial"`, `"quiet"`, or `"progress"`. Legacy scalar/boolean spellings migrate via `openclaw doctor --fix`.
- `streaming.block.enabled`: when `true`, completed assistant blocks are kept as separate progress messages. Default: `false`.
- `commentaryAgentIds`: optional agent IDs prompted to give brief, user-facing progress updates whose completed model commentary is sent as separate, durable messages for incoming Matrix text turns routed to them, including explicitly configured rooms. This works with `streaming.mode: "off"` and does not enable partial-text streaming. It does not apply to voice notes, files, or calls. If the agent also sends progress through the `message` tool, both messages can appear. The model may still omit an update; this is not a guaranteed tool-status message.
- `markdown`: optional Markdown rendering config for outbound text.
- `responsePrefix`: optional string prepended to outbound replies.
- `textChunkLimit`: outbound chunk size in characters when `streaming.chunkMode: "length"`. Default: `4000`.
- `streaming.chunkMode`: `"length"` (default, splits by character count) or `"newline"` (splits at line boundaries).
- `historyLimit`: number of recent room messages included as `InboundHistory` when a room message triggers the agent. Falls back to `messages.groupChat.historyLimit`; effective default `0` (disabled).
- `mediaMaxMb`: media size cap in MB for outbound sends and inbound processing. Default: `20`.

### Reaction settings

- `ackReaction`: ack reaction override for this channel/account.
- `ackReactionScope`: scope override (`"group-mentions"` default, `"group-all"`, `"direct"`, `"all"`, `"none"`, `"off"`).
- `reactionNotifications`: inbound reaction notification mode (`"own"` default, `"off"`).

### Tooling and per-room overrides

- `actions`: per-action tool gating (`messages`, `reactions`, `pins`, `profile`, `memberInfo`, `channelInfo`, `verification`).
- `groups`: per-room policy map. Session identity uses the stable room ID after resolution. (`rooms` is a legacy alias.)
  Room tool and mention policies use room IDs resolved from configured keys; inbound display names never select another room's policy.
  - `groups.<room>.account`: restrict one inherited room entry to a specific account.
  - `groups.<room>.enabled`: per-room toggle. When `false`, the room is ignored as if it were not in the map.
  - `groups.<room>.requireMention`: per-room override of the channel-level mention requirement.
  - `groups.<room>.allowBots`: per-room override of the channel-level setting (`true` or `"mentions"`).
  - `groups.<room>.botLoopProtection`: per-room override for bot-to-bot loop protection budget.
  - `groups.<room>.users`: per-room sender allowlist.
  - `groups.<room>.tools`: per-room tool allow/deny overrides.
  - `groups.<room>.autoReply`: per-room mention-gating override. `true` disables mention requirements for that room; `false` forces them back on.
  - `groups.<room>.skills`: per-room skill filter.
  - `groups.<room>.systemPrompt`: per-room system prompt snippet.

### Exec approval settings

- `execApprovals.enabled`: deliver exec approvals through Matrix-native prompts.
- `execApprovals.approvers`: Matrix user IDs allowed to approve. Falls back to `dm.allowFrom`.
- `execApprovals.target`: `"dm"` (default), `"channel"`, or `"both"`.
- `execApprovals.agentFilter` / `execApprovals.sessionFilter`: optional agent/session allowlists for delivery.

## Personal video-note replies

A Matrix client can mark an `m.video` message, or a video item in an ordered gallery,
with the experimental object-valued field `io.github.infinitecable2.video_note`.
Ordinary video attachments keep the configured attachment behavior.

In a verified private direct conversation, the gateway extracts the marked video's
first audio track for the configured `tools.media.audio.preferredModel`. Speech from
that track enters the same turn at the position of its video item. Frame processing
continues on the original video. A video without an audio track contributes its
visual content alone.

To answer video notes with a spoken avatar in a private direct conversation, set
`videoNoteReply: "avatar"` on the exact Matrix account and sender entry in
`talk.speech.agentProfiles.<agent>.sourceOverrides`. Configure the local video
service under the same profile's `videoOutput`. The gateway sends the completed
video note first and the full reply text afterwards. The current avatar renderer
accepts up to 60 seconds of mono PCM at 24 kHz. If synthesis or rendering fails,
the gateway delivers the standard reply.

## MatrixRTC audio calls

MatrixRTC call handling is an explicit opt-in. It uses the shared OpenClaw meeting audio engine for streaming transcription, agent turns, and queued speech output, while a separately installed native media bridge handles LiveKit audio and per-participant MatrixRTC encryption keys.

The Matrix Assistant room picker can confirm a configured encrypted direct
chat before launching a call or pairing a Node. The room state
`io.openclaw.assistant.capability.v1` supplies the Gateway's Matrix device ID
for routing. The picker confirms the matched room only after a fresh encrypted,
verified to-device reply. Its optional `agent_id` identifies the routed agent
when the sender also has DM access to that agent in the confirmed room.
Clients can scope this ID to the account, verified Gateway device and room.
The running call has its own admission checks.

Assistant Voice clients that offer `talk_events: true` in the version 1 `io.openclaw.conversation` membership receive the native Talk session ID with the ready response. OpenClaw sends activity and input outcomes as encrypted `io.openclaw.conversation.talk` events to the admitted caller device, scoped to the current room and call request. The SDK queues this optional display information independently of audio. Clients without the offer continue using the existing readiness behavior.

```json5
{
  channels: {
    matrix: {
      rtc: {
        enabled: true,
        authServiceUrl: "https://rtc.example.org",
        mediaBridgeCommand: "/usr/local/libexec/openclaw/matrix-rtc-media",
        transcriptionProvider: "local-media",
        providers: {
          "local-media": {
            baseUrl: "http://127.0.0.1:8010/v1",
            language: "de",
          },
        },
        toolPolicy: "safe-read-only",
        responseStreaming: "sentence",
        agentProfiles: {
          "primary-agent": {
            agentThinkingLevel: "off",
            speakCommentary: true,
            greeting: {
              enabled: true,
              prompt: "Kurze Begrüßung persönlich und tageszeitgemäß.",
              timeZone: "Europe/Berlin",
            },
          },
          "future-agent-a": {
            greeting: {
              enabled: true,
              prompt: "Kurze Begrüßung persönlich und tageszeitgemäß.",
              timeZone: "Europe/Berlin",
            },
          },
          "future-agent-b": {
            greeting: {
              enabled: true,
              prompt: "Kurze Begrüßung persönlich und tageszeitgemäß.",
              timeZone: "Europe/Berlin",
            },
          },
        },
        waitingAudio: {
          path: "/var/lib/openclaw/audio/waiting.wav",
          startDelayMs: 1200,
          resumeDelayMs: 800,
          volume: 0.14,
        },
        admissions: [
          {
            roomId: "!exact-direct-room:example.org",
            userId: "@exact-caller:example.org",
            agentId: "primary-agent",
          },
        ],
      },
    },
  },
}
```

Each admission is fail-closed and requires all of the following:

- the exact configured two-user DM and caller identity;
- the same agent selected by normal Matrix routing;
- exactly one active MatrixRTC membership for that caller;
- per-member media encryption; and
- both homeserver discovery and the caller membership pointing at the pinned authorization-service URL.

The bridge executable must be an absolute, regular, non-symlink path and must not be group- or world-writable. Credentials and media keys are passed through a private mode-`0600` local control socket, not command-line arguments or environment variables. `toolPolicy` defaults to `"safe-read-only"`; choose `"owner"` only for an admission bound to an owner-controlled identity and room. Router, firewall, TURN, DNS, TLS, and LiveKit reachability remain deployment concerns and are not changed by this option.

`agentProfiles.<agentId>.agentThinkingLevel` optionally overrides the selected agent's thinking level for
MatrixRTC consultations only, including turns that use tools. It does not change
Matrix text, voice notes, or the agent's default. If omitted, calls inherit the
agent default. `"off"` may reduce model latency, but tool reliability and the
actual latency benefit depend on the selected model and should be tested.
The profile does not authorize a call; an exact admission is still required.

Set `responseStreaming: "sentence"` to synthesize complete speakable sentences as the
agent produces them. Playback remains ordered and preparation is bounded to one sentence
ahead, so a caller interruption can cancel both audible and prepared output without a large
stale queue.

`agentProfiles.<agentId>.speakCommentary: true` lets MatrixRTC speak completed model-authored commentary
before tool work. It also prompts the agent to give brief, user-facing updates before and between
meaningful stages of longer work. It requires `responseStreaming: "sentence"` and is off by default.
Commentary remains separate from the final answer; hidden reasoning and errors are
never spoken. The model may still omit an update. Neither setting
changes Matrix text messages or other voice channels.

An optional `agentProfiles.<agentId>.greeting` can enable an agent-authored opening line:

```json5
greeting: {
  enabled: true,
  prompt: "Kurze Begrüßung persönlich und tageszeitgemäß.",
  timeZone: "Europe/Berlin",
  timeoutMs: 30000,
  onFailure: "reject",
}
```

The admitted caller identity and current local time are supplied as facts; the agent can
use its existing persona and memory, but greeting generation has no tools. The same call
session is used for later conversation. The model response and TTS audio are both prepared
before joining the call. Playback starts only after the bridge reports that the caller's
audio track is subscribed, then waits 150 ms; caller speech can cancel the pending or
playing greeting. If preparation fails, `"reject"` (default) refuses the call;
`"continue"` explicitly joins without a greeting. This opt-in requires a media bridge that emits
`remote_audio_ready`; if the caller's audio track never becomes ready, the call ends rather
than silently skipping the greeting. Older bridges continue to work when greetings are disabled.
Profiles for other agents may be configured ahead of time; they do not grant call
admission. Each caller still needs a separate exact entry under `admissions`.

`waitingAudio` is optional. When configured, OpenClaw starts looping the trusted local WAV
after `startDelayMs` while an agent turn is still waiting for speech output. It stops and clears
the loop on caller speech, cancellation, or immediately before each TTS segment's first frame.
While the agent is still working, it resumes after `resumeDelayMs` of estimated TTS playout
silence (default `800` ms), rather than flickering in tiny gaps. A paused output gate keeps
the loop off until queued speech has had time to drain. The file
must be an absolute, regular, non-symlink, non-group/world-writable mono PCM16 WAV (8-48 kHz,
at most 8 MiB). `volume` ranges from `0` to `1` and defaults to `0.14`; `startDelayMs` defaults
to `1200`. Keep the file in an OpenClaw-owned data path rather than referencing another
application's runtime tree.

### Conversation readiness and captions

An admitted MatrixRTC caller can negotiate conversation presentation by publishing
this application-specific membership data:

```json
{
  "io.openclaw.conversation": {
    "version": 1,
    "purpose": "assistant-voice",
    "request_id": "5266d814-83aa-4aec-ae4e-916e24cc49bf",
    "captions": true
  }
}
```

The Matrix SDK places it inside `application` for `m.rtc.member` and at the
top level for legacy `m.call.member`. `request_id` is an opaque string of 1–128
ASCII letters, digits, underscores, or hyphens. Generate a new UUID for each new
call and retain it across membership renewals. Changing the purpose or request
during a call ends that call; an invalid explicit marker is rejected.

Use `purpose: "call"` for ordinary calls, retaining their opening greeting, or
`purpose: "assistant-voice"` for assistant presentation without that greeting.
Both retain the same Matrix admission, agent, person,
tool policy, and conversation routing as ordinary calls. The marker grants no
permissions. Calls without it retain their existing behavior.

OpenClaw echoes the marker in its own membership with `state: "preparing"`, then
`state: "ready"` after the speech session is ready and startup succeeds. It also
includes `caller: { user_id, device_id, member_id }`, using the admitted Matrix SDK
membership identity. Clients must match the expected OpenClaw member, their
request ID, and caller identity before enabling capture or signaling readiness.
Legacy `member_id` can be the SDK-derived `user:device` value; it is not necessarily
the client's transient join UUID. A connected media transport alone is not
readiness. Membership departure ends the connection; a single input error does
not necessarily end the speech session. Existing application fields are preserved.

Conversation captions use encrypted to-device events of type
`io.openclaw.conversation.caption`, sent only to the admitted caller's device.
The client must offer optional `captions: true`; OpenClaw acknowledges support
with `captions: true` in its `ready` marker. Missing or false offers are acknowledged
as `captions: false`. The offer may change during the same call; membership updates
renegotiate captions without starting an agent turn or changing audio. Text is sent
only while offered and acknowledged. Removing the offer stops further captions.
Segments that start before acknowledgement, including an early greeting, are not
replayed as text; audio never waits for caption negotiation.
The payload is `{ version: 1, room_id, request_id, seq, role, text }`, with
`role: "user" | "assistant"` and a monotonically increasing per-call `seq`.
User captions contain final non-echo transcription. Assistant captions describe
each speech segment when its server audio handoff starts, not proof of client
playout or completion. They are not Matrix room messages. The SDK queues encrypted
delivery; clients must discard other request IDs and duplicate sequence numbers.
Caption failures are logged without content and do not stop audio.

## Personal operator over encrypted to-device messages

A compatible Android client can review approvals and answer agent questions through its
verified Matrix device. The operator uses a separate Ed25519 key and a personal Gateway
pairing. Removing the operator credential leaves the phone's node pairing independent.

1. Verify the Matrix device and compare the operator public key and fingerprint on the
   phone. Add its `deviceId`, pinned `curve25519` key, and `operatorId` fingerprint to
   `channels.matrix.rtc.admissions[].operatorDevices` for the encrypted direct room and sender.
2. On the trusted Gateway, link both identities to the same personal profile with
   `users.linkChannelIdentity`. Use the Matrix account and sender for the first identity
   and channel `gateway`, account `paired-device`, and the operator fingerprint for the second.
3. Run `openclaw devices matrix-operator-code <publicKey> <fingerprint>` on the Gateway
   host. Enter the returned bootstrap token privately on the phone before its
   `expiresAtMs`. Approve the pending personal pairing from an existing authorized client.
4. Reconnect with the signed bootstrap credential. The native hello returns the device
   token, effective scopes, and an empty method list. Reconnect with that device token.
   The signed-in hello advertises the methods available to the mobile client.

The encrypted to-device event type is `io.openclaw.operator`. Version 1 uses the node
carrier's ordered envelopes, separate link UUID and heartbeat. On `connect.challenge`,
require `matrixOperatorV1: true`, sign the native v3 device-auth payload with the nonce,
and connect using protocol 4, client `openclaw-android`, mode `ui`, platform `android`,
role `operator`, and capability `matrix.operator.v1`. The initial scopes are
`operator.approvals`, `operator.questions`, and `operator.read`. A valid first
connect awaiting approval returns `error.code = NOT_PAIRED`.

Use the three native approval lists for exec, plugin, and system-agent requests.
Read or decide an item with `approval.get` and `approval.resolve`. For questions, use
`question.list`, `question.get`, and `question.resolve`. The Gateway supplies reviewer
attribution. On a lost response, read the item again before offering another decision.
An encrypted prompt may carry `com.openclaw.question` with
`{"version":1,"type":"question.request","id":"example-question"}`.
Submit answers on the authenticated operator link. A native approval result references
its original event with `m.relates_to.rel_type = m.reference`. A signed-in compatible
operator establishes a format preference for its private room. The phone can close
the link and sleep. Each new native request requires the original pairing generation,
personal identity bindings, pinned verified device and exclusive encrypted audience.
An uncertain or expanded audience gets one compatible card. Restarting the Matrix
account clears this in-memory preference until the next personal connection.

The read surface includes `health`, `channels.status`, `cron.status`, `node.list`,
and `node.describe` when advertised. The optional node field `wakeable` reports a
current verified wake route. Inventory reads leave the node asleep. To request pairing
management, call `device.scopes.requestUpgrade` with all current scopes plus
`operator.pairing`, then `device.scopes.waitUpgrade` with its `requestId`. A separate
authorized operator approves the request. Reconnect with the returned credential.
Rotation can retire the old link before the response reaches the phone. If the result
is missing, verify the approved grant on the trusted host and run
`openclaw devices matrix-operator-code <publicKey> <fingerprint> --recover-pairing`.
Sign a new bootstrap connect with the scopes returned by the command, store the
device token from its hello, and reconnect. Recovery requires the same public key and
an active operator-only pairing with exactly the previously approved four scopes.
Pairing lists, decisions and token revocation retain their native visibility and scope
checks. Additional administration can use the optional HTTPS `controlUiUrl` from the
authenticated hello and requires a separate browser login.

The personal history uses `approval.history` with the native `limit` (1–100)
and `cursor`. Use `agents.list` for the allowed roster and `models.list` with
`view: "configured"`, `preparedOnly: true`, and optionally `agentId` or
`sessionKey`. Query `skills.status` with an accessible `sessionKey`.
Use `cron.list` with `compact: true` and optionally `lastRunStatus: "error"`
to inspect automation failures. Native role and session filters apply.
With pairing rights, `device.pair.rename` and `device.pair.remove` support
the current personal operator device, subject to native ownership checks.
Use the separately authenticated Control UI for instance-wide provider usage,
administration of other device identities, and removal of the distinct node pairing.

Each carrier envelope fits in 12 KiB and request IDs fit in 128 UTF-8 bytes.
Native responses up to 10 KiB fit in one frame. When the challenge offers
`matrixOperatorResponsePartsV1`, the client may request `matrix.operator.responseParts.v1`.
Check the signed-in hello's `features.capabilities` for confirmation. Larger responses
up to 256 KiB then arrive as `matrix.operator.responsePart` events with
`{id,index,count,data}`. Indices start at zero. Each of at most 43 parts contains up to
6144 raw bytes encoded as base64url. Reassemble the ordered bytes before decoding UTF-8,
check the original response ID and discard incomplete responses on disconnect. The
carrier preserves native list parameters. A result above the negotiated limit returns
`UNAVAILABLE` without replaying the operation.

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Security](/gateway/security) - access model and hardening
