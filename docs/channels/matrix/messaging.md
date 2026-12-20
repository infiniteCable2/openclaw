---
summary: "Inbound restart recovery, streaming previews, voice-note transcription, and reactions"
read_when:
  - Turning on live reply previews in Matrix
  - Configuring Matrix ack reactions and custom emotes
title: "Matrix message behavior"
sidebarTitle: "Messaging"
---

How OpenClaw receives Matrix messages and delivers replies: restart recovery, streaming previews, inbound voice notes, and reactions.

## Inbound delivery across restarts

Matrix saves inbound messages to the shared SQLite ingress spool before advancing
its sync cursor. Messages remain queued until an agent turn adopts them; a
Gateway restart resumes any unadopted messages. Matrix event IDs prevent sync
replay from delivering the same event twice within the retained replay window.
Readable messages keep their sync timeline order within each room across restarts.
An encrypted message waiting for its keys does not block later messages. OpenClaw
keeps it for retry, including across restarts, and processes it when it can be
decrypted. That older message can therefore be processed after newer messages.
Existing accounts migrate their committed replay markers automatically and need
no configuration changes.

On a first login without a saved cursor, Matrix ignores pre-startup history for
the entire sync session, including rooms joined later. Those messages remain
excluded when cached sync is replayed.

## Final reply recovery

Final replies that send a new message use the durable delivery queue. After a
transient send failure, the Gateway can recover the reply without another
inbound message, including after a restart. Recovery reuses saved Matrix
transactions so a message accepted before its response was lost is not duplicated.
Finalizing an existing streaming preview keeps its existing delivery path.

## Streaming previews

Matrix reply streaming is opt-in. `streaming.mode` controls how OpenClaw delivers the in-flight assistant reply; `streaming.block.enabled` controls whether each completed block is kept as its own Matrix message.

```json5
{
  channels: {
    matrix: {
      streaming: { mode: "partial" },
    },
  },
}
```

To keep live answer previews but hide interim tool/progress lines:

```json5
{
  channels: {
    matrix: {
      streaming: {
        mode: "partial",
        preview: {
          toolProgress: false,
        },
      },
    },
  },
}
```

The full config accepts `{ mode, chunkMode, block, preview, progress }`:

```json5
{
  channels: {
    matrix: {
      streaming: {
        mode: "progress",
        progress: {
          label: "auto", // pick from configured or built-in labels (false to hide)
          labels: ["Thinking", "Writing", "Searching"], // candidates for label: "auto"
          maxLines: 8, // max rolling progress lines (default: 8)
          maxLineChars: 120, // max chars per line before truncation (default: 120)
          toolProgress: true, // rolling tool log in the progress draft (default: false)
        },
      },
    },
  },
}
```

- `progress.label`: custom label, `"auto"`/unset to pick a configured or built-in label, or `false` to hide it.
- `progress.labels`: candidates used only when `label` is `"auto"` or unset.
- `progress.maxLines`: max rolling progress lines kept in the draft; older lines are trimmed past this.
- `progress.maxLineChars`: max characters per compact progress line before truncation.
- `progress.toolProgress`: when `true`, live tool/progress activity, including tool failures, appears in the draft. The default `false` keeps the draft to its headline, commentary, plan milestones, and approval requests. Intermediate tool failures and nonzero command exits are hidden; terminal task errors still use normal error delivery.

| `streaming.mode`  | Behavior                                                                                                                                                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"off"` (default) | Wait for the full reply, send once.                                                                                                                                                                                                                                                          |
| `"partial"`       | Edit one normal text message in place as the model writes the current block. Stock clients may notify on the first preview, not the final edit.                                                                                                                                              |
| `"quiet"`         | Same as `"partial"` but the message is a non-notifying notice. Recipients are notified once a per-user push rule matches the finalized edit (see [Self-hosted push rules for quiet finalized previews](/channels/matrix/rich-messages#self-hosted-push-rules-for-quiet-finalized-previews)). |
| `"progress"`      | Sends individual compact progress lines using a progress draft.                                                                                                                                                                                                                              |

`streaming.block.enabled` (default `false`) is independent of `streaming.mode`:

| `streaming.mode`        | `block.enabled: true`                                               | `block.enabled: false` (default)                     |
| ----------------------- | ------------------------------------------------------------------- | ---------------------------------------------------- |
| `"partial"` / `"quiet"` | Live draft for the current block, completed blocks kept as messages | Live draft for the current block, finalized in place |
| `"off"`                 | One notifying Matrix message per finished block                     | One notifying Matrix message for the full reply      |

Notes:

- Previews and their edits suppress mention alerts, even when their text contains a display name, user ID, or `@room`. Final replies retain normal mention delivery.
- If a preview grows past Matrix's per-event size limit, OpenClaw stops preview streaming and falls back to final-only delivery.
- Media replies always send attachments normally. If a visible preview cannot be reused safely, OpenClaw keeps it until the complete replacement is confirmed and then redacts it. If replacement delivery fails, is partial, or produces no visible event, the preview remains visible.
- Tool-progress preview updates are on by default when preview streaming is active. Set `streaming.preview.toolProgress: false` to keep preview edits for answer text but leave tool progress on the normal delivery path.
- Preview edits cost extra Matrix API calls. Leave `streaming.mode: "off"` for the most conservative rate-limit profile.
- Legacy scalar/boolean `streaming` values and the flat `blockStreaming` / `chunkMode` keys are rewritten to this nested shape by `openclaw doctor --fix`.

## Durable commentary updates

To deliver an agent's short, model-authored commentary updates as separate Matrix messages before its final answer, opt in by agent ID:

```json5
{
  channels: {
    matrix: {
      commentaryAgentIds: ["assistant"],
      streaming: { mode: "off" },
    },
  },
}
```

This applies to incoming Matrix text messages routed to a listed agent, including explicitly configured rooms. A verified personal activity subscription also allows commentary on media requests to a listed agent. MatrixRTC calls are separate. The model must produce a public comment for one to appear. Commentary stays out of TTS.

### Personal assistant activity

A compatible device can subscribe to `io.openclaw.progress` after the encrypted assistant capability response advertises `progress: true`. The event type and timeline field use the same name with an internal `v: 1`. The client renews the 60-second subscription every 30 seconds. Each device subscribes separately. Activity replaces draft previews for eligible turns. Other chats keep their existing settings.

Live updates travel in encrypted to-device messages. They include fixed activity categories, states, timings and, when available, a numeric command exit code. Activity supports English and German actions, selected numeric and boolean fields with labels and units, and an optional public plan title. The summary omits shell commands, paths, output and reasoning. Earlier versioned event names are ignored. The client can still show the underlying messages. Model processing measures observed provider stream blocks. Waits and retries are separate. No reasoning content is included. A client can request the latest in-memory snapshot again by resubscribing. Finished snapshots expire after one minute. A restart discards all live state.

An accepted public comment ends a phase. The encrypted comment or first delivered answer can carry a compact summary of that phase. A voice or video reply followed by a text copy carries at most one summary. Other devices with access to the encrypted room history can read this summary. An interruption without a delivered message can leave no permanent record.

The originating verified device can request a private page of filtered evidence using `details` on its current subscription. The gateway checks the private audience, current agent route, original event, thread, turn, phase and step. Missing evidence leaves the outcome unknown. A credential warning identifies a possible sensitive field or a specific proxy refusal. A successful protected substitution alone is ordinary credential use. Private evidence is ephemeral and unavailable after expiry.

Set `agents.entries.<id>.activityNarratorModel` to a direct `ollama-cloud/<model>` reference to opt in to short activity titles for that agent. Configure the provider first. This narrator receives only fixed categories derived locally from public actions and a coarse weather hint when recognized. User messages, locations, commands, results, and plan text stay out of its input. The public plan takes precedence. The title has no model fallback and leaves the agent’s other utility tasks unchanged.

## Voice messages

Inbound Matrix voice notes are transcribed before the room mention gate, so a voice note saying the bot name can trigger the agent in a `requireMention: true` room, and the agent gets the transcript instead of only an audio attachment placeholder.

Matrix uses the shared audio media provider under `tools.media.audio`, such as OpenAI `gpt-4o-mini-transcribe`. See [Media tools overview](/tools/media-overview) for provider setup and limits.

- `m.audio` events and `m.file` events with an `audio/*` MIME type are eligible.
- In encrypted rooms, OpenClaw decrypts the attachment through the existing Matrix media path before transcription.
- The transcript is marked machine-generated and untrusted in the agent prompt.
- The attachment is marked as already transcribed so downstream media tools do not transcribe it again.
- Set `tools.media.audio.enabled: false` to disable audio transcription globally.

## Reactions

Matrix supports outbound reactions, inbound reaction notifications, and ack reactions.

Outbound reaction tooling is gated by `channels.matrix.actions.reactions`:

- `react` adds a reaction to a Matrix event.
- `reactions` lists the current reaction summary for a Matrix event.
- `emoji-list` discovers custom emoji from the current conversation's room packs and your personal pack.
- `emoji=""` removes the bot's own reactions on that event.
- `remove: true` removes only the specified emoji reaction from the bot.

`emoji-list` reads MSC2545 `im.ponies.room_emotes` packs from the authorized current room and `im.ponies.user_emotes` account data. It returns up to 100 sorted entries such as `{ "name": "party", "identifier": "party", "url": "mxc://example.org/party" }`; sticker-only entries are excluded. Pass `identifier` to `react`: it is the plain shortcode stored directly as the Matrix reaction's `m.relates_to.key`, not the `mxc://` media URL. Custom-reaction rendering depends on the Matrix client, so `url` is included separately for clients or agents that need the image.

**Resolution order** (first defined value wins):

| Setting                 | Order                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `ackReaction`           | per-account -> channel -> `messages.ackReaction` -> agent identity emoji fallback   |
| `ackReactionScope`      | per-account -> channel -> `messages.ackReactionScope` -> default `"group-mentions"` |
| `reactionNotifications` | per-account -> channel -> default `"own"`                                           |

`reactionNotifications: "own"` forwards added `m.reaction` events when they target bot-authored Matrix messages; `"off"` disables reaction system events. Reaction removals are not synthesized into system events - Matrix surfaces those as redactions, not as standalone `m.reaction` removals.
