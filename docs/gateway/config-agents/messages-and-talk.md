---
summary: "messages.* delivery, prefixes, ack reactions, queueing, TTS, and talk.* defaults"
read_when:
  - Tuning reply prefixes, ack reactions, or the message queue
  - Configuring text-to-speech output
  - Setting Talk mode defaults
title: "Configuration — messages and talk"
---

`messages.*` delivery behaviour, text-to-speech, and the `talk.*` defaults for Talk mode.

## Messages

```json5
{
  messages: {
    responsePrefix: "🦞", // or "auto"
    ackReaction: "👀",
    ackReactionScope: "group-mentions", // group-mentions | group-all | direct | all | off | none
    queue: {
      mode: "steer", // steer (default) | followup | collect | interrupt
      allowCollaborativeSteering: true, // default; set false to separate participants’ turns
      cap: 20,
      drop: "summarize", // old | new | summarize (default)
      byChannel: {
        whatsapp: "followup",
        telegram: "followup",
      },
    },
    inbound: {
      debounceMs: 2000, // 0 disables ordinary burst batching
      byChannel: {
        whatsapp: 5000,
        slack: 1500,
      },
    },
  },
}
```

### Response prefix

Per-channel/account overrides: `channels.<channel>.responsePrefix`, `channels.<channel>.accounts.<id>.responsePrefix`.

Resolution (most specific wins): account → channel → global. `""` disables and stops cascade. `"auto"` derives `[{identity.name}]`.

**Template variables:**

| Variable          | Description            | Example                     |
| ----------------- | ---------------------- | --------------------------- |
| `{model}`         | Short model name       | `claude-opus-4-6`           |
| `{modelFull}`     | Full model identifier  | `anthropic/claude-opus-4-6` |
| `{provider}`      | Provider name          | `anthropic`                 |
| `{thinkingLevel}` | Current thinking level | `high`, `low`, `off`        |
| `{identity.name}` | Agent identity name    | (same as `"auto"`)          |

Variables are case-insensitive. `{think}` is an alias for `{thinkingLevel}`.

### Ack reaction

- Defaults to active agent's `identity.emoji`, otherwise `"👀"`. Set `""` to disable.
- Per-channel overrides are supported by Discord, Matrix, Slack, and Telegram: `channels.<channel>.ackReaction`, `channels.<channel>.accounts.<id>.ackReaction`. For other channels that support acknowledgment reactions, use `messages.ackReaction` instead.
- Resolution order: account → channel → `messages.ackReaction` → identity fallback.
- WhatsApp is the exception to both rules above. It takes the emoji and scope from `messages.ackReaction` and `messages.ackReactionScope` only, and sends no acknowledgment at all when `messages.ackReaction` is unset, so the identity fallback never applies there. Setting `channels.whatsapp.reactionLevel` (or the per-account form) to `"off"` still suppresses every automatic reaction, acknowledgments included. See [WhatsApp acknowledgment reactions](/channels/whatsapp#acknowledgment-reactions).
- Scope: `group-mentions` (default), `group-all`, `direct`, `all`, or `off`/`none` (disables ack reactions entirely).
- `group-mentions` acks group messages that mention the agent, including in groups with `requireMention: false`. Use `group-all` to ack every group message.
- `messages.statusReactions.enabled`: enables lifecycle status reactions on Slack, Discord, Signal, Telegram, and WhatsApp.
  On Discord, unset keeps status reactions enabled when ack reactions are active.
  On Slack, Signal, Telegram, and WhatsApp, set it explicitly to `true` to enable lifecycle status reactions.
  Slack uses its native assistant thread status and rotating loading messages for progress by default, while keeping the configured ack reaction static.

### Queue

- `mode`: queue strategy for inbound messages that arrive while a session run is active. Default: `"steer"`.
  - `steer`: inject the new prompt into the active run.
  - `followup`: run the new prompt after the active run finishes.
  - `collect`: batch compatible messages and run them together later. Messages with separate durable ingress admission (including Discord and Telegram) stay in separate followup turns; compatible Gateway `chat.send` inputs can still combine. See [Queue modes](/concepts/queue#queue-modes).
  - `interrupt`: abort the active run before starting the newest prompt.
- `collaborativeSteeringFallback`: `"queue"` (default) queues another person’s blocked steer as their own turn, without a status notice. `"reject"` preserves strict refusal and requires a fresh `/followup` request. Neither value grants access or enables collaborative steering.
- `allowCollaborativeSteering`: defaults to `true`. An explicit `false` with quiet fallback queues another person’s input quietly for a new turn under the submitter’s identity and current policy. When set to `true`, admitted human input in the same conversation may steer under the active turn's original identity and prepared permissions, even when the message author has fewer permissions. Ordinary guidance from the same requester in the same conversation retains the running turn’s prepared permissions without replacing its capabilities or tool bindings. Queue modes, current access, live execution authority, execution-setting checks, and explicit cross-session `sessions_send(mode="steer")` authorization remain authoritative. See [Steering scope](/concepts/queue-steering#scope).
- The queue uses a built-in 500ms debounce for steer, followup, and collect batching.
- `cap`: maximum queued messages before the drop policy applies. Default: `20`.
- `drop`: strategy when the cap is exceeded. `"summarize"` (default) runs the oldest entries together as one combined turn that keeps every message whole; `"old"` drops oldest entries; `"new"` rejects the newest item.
- `byChannel`: per-channel `mode` overrides keyed by provider id.
- `debounceMsByChannel`: per-channel debounce overrides in milliseconds, keyed by provider id.

Collaborative steering defaults to `true` at runtime without writing a separate queue override during configuration creation, reads, or Doctor repair. Explicit `true` and `false`, including included values and values persisted by earlier versions, are preserved. Set it to `false` to keep participants’ executions separate. See [config repairs](/gateway/doctor/config-migrations).

Use `messages.inbound.debounceMs` for the global pre-queue debounce window.

### Inbound debounce

Batches rapid text-only messages from the same sender into a single agent turn after a quiet window. Media/attachments flush immediately. Control commands bypass debouncing.

- `messages.inbound.byChannel.<channel>` overrides `messages.inbound.debounceMs`.
- With neither set, Telegram uses `300` milliseconds; other channels have no generic debounce delay.
- `0` disables ordinary burst batching. Telegram still automatically assembles near-limit long-paste fragments, allowing up to `1500` milliseconds for continuations.

Batching is a bounded timing heuristic, not a guarantee that every part of a long message becomes one turn. See [Inbound debouncing](/concepts/messages#inbound-debouncing) and [Telegram inbound text batching](/channels/telegram/messaging#inbound-text-batching).

### Other message keys

- `channels.whatsapp.responsePrefix`: outbound WhatsApp reply prefix. Doctor moves the retired inbound `messagePrefix` value here only when this current value is unset.
- `messages.visibleReplies`: controls visible source replies across direct, group, and channel conversations (`"message_tool"` requires `message(action=send)` for visible output; `"automatic"` posts normal replies as before).
- `messages.usageTemplate` / `messages.responseUsage`: custom `/usage` footer template and default per-reply usage mode (`off | tokens | full`, plus legacy `on` alias for `tokens`).
- `messages.groupChat.mentionPatterns` / `historyLimit`: group-message mention triggers and history window sizing.

### TTS (text-to-speech)

```json5
{
  tts: {
    auto: "off", // off (default) | always | inbound | tagged
    mode: "final", // final | all
    provider: "elevenlabs",
    summaryModel: "openai/gpt-5.4-mini",
    modelOverrides: { enabled: true },
    maxTextLength: 4000,
    timeoutMs: 30000,
    providers: {
      elevenlabs: {
        apiKey: "example-elevenlabs-api-key",
        baseUrl: "https://api.elevenlabs.io",
        speakerVoiceId: "voice_id",
        modelId: "eleven_multilingual_v2",
        seed: 42,
        applyTextNormalization: "auto",
        languageCode: "en",
        voiceSettings: {
          stability: 0.5,
          similarityBoost: 0.75,
          style: 0.0,
          useSpeakerBoost: true,
          speed: 1.0,
        },
      },
      microsoft: {
        speakerVoice: "en-US-MichelleNeural",
        lang: "en-US",
        outputFormat: "audio-24khz-48kbitrate-mono-mp3",
      },
      openai: {
        apiKey: "example-openai-api-key",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4o-mini-tts",
        speakerVoice: "coral",
      },
    },
  },
}
```

The global preferences path is machine state (default
`~/.openclaw/settings/tts.json`; override with `OPENCLAW_TTS_PREFS`). Advanced
multi-agent setups can set `agents.entries.<id>.tts.prefsPath` for distinct
per-agent preference stores.

- `auto` controls the default auto-TTS mode: `off`, `always`, `inbound`, or `tagged`. `/tts on|off` can override local prefs, and `/tts status` shows the effective state.
- `summaryModel` overrides `agents.defaults.model.primary` for auto-summary.
- `modelOverrides` is enabled by default (`enabled !== false`); `modelOverrides.allowProvider` is opt-in.
- API keys fall back to `ELEVENLABS_API_KEY`/`XI_API_KEY` and `OPENAI_API_KEY`.
- Bundled speech providers are plugin-owned. If `plugins.allow` is set, include each TTS provider plugin you want to use, for example `microsoft` for Edge TTS. The legacy `edge` provider id is accepted as an alias for `microsoft`.
- `providers.openai.baseUrl` overrides the OpenAI TTS endpoint. Resolution order is config, then `OPENAI_TTS_BASE_URL`, then `https://api.openai.com/v1`.
- When `providers.openai.baseUrl` points to a non-OpenAI endpoint, OpenClaw treats it as an OpenAI-compatible TTS server and relaxes model/voice validation.

---

## Talk

Defaults for Talk mode (macOS/iOS/Android and the browser Control UI).

```json5
{
  talk: {
    agentId: "ops",
    provider: "elevenlabs",
    providers: {
      elevenlabs: {
        speakerVoiceId: "elevenlabs_voice_id",
        voiceAliases: {
          Clawd: "EXAVITQu4vr4xnSDxMaL",
          Roger: "CwhRBWXzGAHq8TQ4Fs17",
        },
        modelId: "eleven_multilingual_v2",
        outputFormat: "mp3_44100_128",
        apiKey: "elevenlabs_api_key",
      },
      mlx: {
        modelId: "mlx-community/Soprano-80M-bf16",
      },
      system: {},
    },
    consultThinkingLevel: "low",
    consultFastMode: true,
    speechLocale: "ru-RU",
    silenceTimeoutMs: 1500,
    interruptOnSpeech: true,
    realtime: {
      provider: "openai",
      providers: {
        openai: {
          model: "gpt-realtime-2.1",
          speakerVoice: "cedar",
        },
      },
      instructions: "Speak warmly and keep answers brief.",
      mode: "realtime", // realtime | stt-tts | transcription
      transport: "webrtc", // webrtc | provider-websocket | gateway-relay | managed-room
      vadThreshold: 0.5,
      silenceDurationMs: 500,
      prefixPaddingMs: 300,
      reasoningEffort: "medium",
      brain: "agent-consult", // agent-consult | direct-tools | none
    },
  },
}
```

- `talk.provider` must match a key in `talk.providers` when multiple Talk providers are configured.
- `talk.agentId` owns Talk sessions created without an explicit agent-scoped session key. Session-scoped Talk calls continue to use the agent encoded in that key. Doctor may create a minimal `talk` block containing only this owner for an existing multi-agent config.
- Legacy flat Talk keys (`talk.voiceId`, `talk.voiceAliases`, `talk.modelId`, `talk.outputFormat`, `talk.apiKey`) are compatibility-only. Run `openclaw doctor --fix` to rewrite persisted config into `talk.providers.<provider>`.
- Voice IDs fall back to `ELEVENLABS_VOICE_ID` or `SAG_VOICE_ID` (macOS Talk client behavior).
- `providers.*.apiKey` accepts plaintext strings or SecretRef objects.
- `ELEVENLABS_API_KEY` fallback applies only when no Talk API key is configured.
- `providers.*.voiceAliases` lets Talk directives use friendly names.
- `providers.mlx.modelId` selects the Hugging Face repo used by the macOS local MLX helper. If omitted, macOS uses `mlx-community/Soprano-80M-bf16`.
- macOS MLX playback runs through the bundled `openclaw-mlx-tts` helper when present, or an executable on `PATH`; `OPENCLAW_MLX_TTS_BIN` overrides the helper path for development.
- `consultThinkingLevel` controls the thinking level for the full OpenClaw agent run behind Control UI Talk realtime `openclaw_agent_consult` calls. Leave unset to preserve normal session/model behavior.
- `consultFastMode` sets a one-shot fast-mode override for Control UI Talk realtime consults without changing the session's normal fast-mode setting.
- `speechLocale` sets the BCP 47 locale id used by Android, iOS, and macOS Talk speech recognition and by the iOS system-voice fallback. Android also uses its language component to guide realtime input transcription. Leave unset to use the device default.
- `silenceTimeoutMs` controls how long Talk mode waits after user silence before it sends the transcript. Unset keeps the platform default pause window (`700 ms on macOS and Android, 900 ms on iOS`).
- `realtime.instructions` appends provider-facing system instructions to OpenClaw's built-in realtime prompt, so voice style can be configured without losing default `openclaw_agent_consult` guidance.
- `realtime.vadThreshold` sets the provider voice-activity threshold from `0` (most sensitive) to `1` (least sensitive). Unset keeps the provider default.
- `realtime.silenceDurationMs` sets the positive whole-number silence window before the provider commits a realtime user turn. Unset keeps the provider default.
- `realtime.prefixPaddingMs` sets the non-negative whole-number amount of audio retained before detected speech begins. Unset keeps the provider default.
- `realtime.reasoningEffort` sets the provider-specific reasoning level for realtime sessions. Unset keeps the provider default.
- `realtime.consultRouting`: `"provider-direct"` (default) preserves direct provider replies when the realtime provider produces a final user transcript without `openclaw_agent_consult`. `"force-agent-consult"` routes the finalized request through OpenClaw instead.

### Server-processed speech profiles

`talk.speech.agentProfiles.<agentId>` configures server-processed STT/TTS Talk
sessions after native admission has selected an agent. It does not select or
authorize an agent, grant tools, or change routing. Profiles match the exact
admitted agent ID; there is no alias, ambient-owner, or other-agent profile fallback.
These server-owned policies are not returned by `talk.config`. Session creation
reports the effective media contract without allowing clients to override policy.

```json5
{
  talk: {
    speech: {
      agentProfiles: {
        reader: {
          responseStreaming: "sentence",
          speakCommentary: true,
          echoSuppressionTailSeconds: 3,
          inputEndMode: "server",
          sourceOverrides: [
            {
              source: {
                channelId: "gateway",
                accountId: "paired-device",
                senderId: "example-signed-device-id",
              },
              echoSuppressionTailSeconds: 0,
              inputEndMode: "client",
            },
          ],
          agentOverrides: {
            channels: {
              matrix: {
                providers: {
                  "ollama-anthropic": { thinking: "off" },
                  ollama: { thinking: "off" },
                  openai: { thinking: "low", fastMode: true },
                },
              },
            },
          },
          waitingAudio: {
            filePath: "/tmp/waiting.wav",
            startDelayMs: 0,
            resumeDelayMs: 800,
            volume: 0.2,
          },
          greeting: {
            enabled: true,
            prompt: "Give a short personal greeting appropriate to the time of day.",
            timeZone: "UTC",
            timeoutMs: 30000,
            onFailure: "reject",
          },
        },
      },
    },
  },
}
```

- `responseStreaming`: `"sentence"` (default) synthesizes incremental speech;
  `"off"` waits for the final response.
- `speakCommentary`: allows brief spoken progress statements; default `false`.
  Enabling it requires explicitly setting `responseStreaming: "sentence"`.
  This is model commentary, not reasoning visibility.
- `echoSuppressionTailSeconds`: Gateway STT/TTS relay input suppression after estimated
  output playback on nonisolated transports, in seconds; default `3`. Accepts
  non-negative fractional seconds up to `2147483.647` (the native timer range).
  Zero removes only this additional tail; estimated PCM playback remains protected.
  This does not enable barge-in or change isolated/full-duplex media policy.
- `inputEndMode`: Gateway STT/TTS relay input completion. `"server"` (default)
  retains acoustic endpoint detection; `"client"` lets the capture client end
  each input explicitly. Client mode requires the `input-end` device capability
  and a transcription provider advertising `supportsClientInputEnd`; unsupported
  combinations reject session startup without falling back. Every PCM chunk and
  end marker must carry the same `captureId`. Pauses and bounded partial STT work
  cannot finalize an input or start a model request before its explicit end.
  The create result reports `audio.inputEndMode` and `audio.supportsInputEnd`.
  Continuous Matrix speech retains its default server behavior.
- `sourceOverrides`: override the tail and/or input-end mode for an exact native-verified
  `channelId` / `accountId` / `senderId` identity. Each triplet must be unique.
  Gateway paired-device admission supplies `gateway` / `paired-device` / the
  signed device ID. These fields cannot be claimed through `talk.session.create`.
  Missing or unmatched identities, including ordinary browser sessions, retain
  the agent base setting. No display-name, device-family, or wildcard matching
  is performed. This policy never grants access or replaces source revocation checks.
- `waitingAudio`: optional Gateway-readable PCM16 mono WAV. `startDelayMs` is
  required and non-negative; `resumeDelayMs` defaults to `800` when omitted.
  `volume` is a required amplitude multiplier from `0` to `1`. Music plays only
  while work is pending and speech is not playing.
- `greeting.enabled`: opt-in opening speech generated by the admitted agent,
  with no tools. Its text and TTS audio are prepared before session readiness;
  playback waits for the remote audio-ready acknowledgement and supports interruption.
- `greeting.prompt`: optional brief greeting instruction. The default requests
  a short personal time-aware greeting. `timeZone` defaults to the Gateway's
  local time zone; `timeoutMs` defaults to `30000`.
- `greeting.onFailure`: `"reject"` (default) refuses session readiness when
  preparation fails; `"continue"` admits it without a greeting only after
  acquired greeting resources have been released successfully. Cleanup failure
  remains a failed admission, with its pending resources retained for cleanup.
- `expression.channels.<channel>.targets`: explicit speech-expression opt-in for
  this exact agent and channel. Allowed synthesis targets are `"audio-file"`,
  `"voice-note"`, and `"telephony"`; an empty or absent list disables expressions.
  The targets describe provider output requirements, not input-media classification:
  a channel may synthesize an audio file and transcode it into a voice note later.
  Select that channel's actual target. This neither changes the inbound voice-note
  policy nor authorizes ordinary audio attachments to be treated as conversations.
  Structured sends additionally require the selected provider/model's advertised
  capabilities. Automatic live replies/commentary/greetings stay plain until
  their native producer supplies speech-expression facts.

`agentOverrides.channels.<channelId>.providers.<providerId>` optionally sets
`thinking` and/or boolean `fastMode` for this agent's **live conversation** on
that exact channel and actual selected model provider. For example, `matrix`
means Matrix calls, not Matrix text messages or uploaded voice notes;
`voiceassistant` and `talk` name the assistant and native Talk ingress respectively.
Provider IDs are configured model-provider IDs, not TTS/STT provider IDs or API
names. A custom provider such as `ollama-anthropic` needs its own entry.

The run owner resolves these settings after model/provider selection. They
override generic consult controls for that run only, including greetings and
tool-backed turns. Chat/session defaults and other agents/channels/providers
are not changed. Missing entries use normal native run settings; there are no
wildcard, provider-alias, or cross-agent profile fallbacks. Provider capability
mapping remains authoritative: `off` requests disabled thinking but cannot
create support for a mode the actual model does not implement. Reasoning
visibility and spoken commentary are separate settings.

For reasoning-capable models on the Anthropic-compatible API, `off` uses the
native `thinking: { type: "disabled" }` payload. The native Ollama API uses
`think: false`, including when a model has a configured thinking default;
existing model-specific minimum-effort rules still apply. No Ollama-specific
fields are injected into Anthropic or OpenAI requests. Boolean `fastMode`
uses the selected provider's normal native handling, not a universal speed guarantee.

Missing profiles retain normal sentence speech delivery without commentary,
waiting music, or greeting. Existing `talk.consultThinkingLevel` and
`talk.consultFastMode` remain native consult controls where no matching
provider-bound live-speech setting is authored.
