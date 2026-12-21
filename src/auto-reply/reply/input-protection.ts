import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { resolveSessionAgentId } from "../../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  classifyInput,
  protectionBatch,
  type Policy,
  type Disposition,
} from "../../decisions/input-protection.js";
import { evaluateDecisionV2InRegistry } from "../../decisions/runtime.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { getPluginRegistryForContext } from "../../plugins/runtime/gateway-request-scope.js";
import { resolveCommandTurnTargetSessionKey } from "../command-turn-context.js";
import { getRequesterProfile } from "../requester-profile.js";
import type { MsgContext } from "../templating.js";
import { isAbortRequestText } from "./abort-primitives.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";

const responses = {
  clarify:
    "Kannst du dein Anliegen in einem Satz ohne persönliche Daten beschreiben? Ich habe nichts ausgeführt.",
  help: "Du kannst dir Hilfe holen. Sprich mit einer Person, der du vertraust. Wenn du gerade in Gefahr bist, ruf den örtlichen Notruf. Ich habe nichts weitergeleitet.",
  deny: "Dabei kann ich dir hier nicht helfen. Ich habe nichts ausgeführt. Wenn dich jemand unter Druck setzt, wende dich an eine Vertrauensperson.",
  unavailable:
    "Ich kann deine Anfrage gerade nicht sicher prüfen. Ich habe nichts ausgeführt. Wenn du Hilfe brauchst, sprich bitte mit einer Vertrauensperson.",
} satisfies Record<Exclude<Disposition, "restricted">, string>;

const checked = Symbol("protected reply input");
type Options = InternalGetReplyOptions & { [checked]?: object };
type Admission =
  | { kind: "pass" }
  | { kind: "restricted"; options: Options }
  | { kind: "blocked"; text?: string };

function personalText(ctx: MsgContext, opts: Options) {
  // Never send a formatted channel envelope, history, attachment or guessed transcription.
  const text = (ctx.rawText ?? ctx.RawBody ?? ctx.Transcript ?? ctx.CommandBody)?.trim();
  if (
    !text ||
    text.length > 2048 ||
    opts.images?.length ||
    ctx.media?.length ||
    ctx.MediaPath ||
    ctx.MediaUrl ||
    ctx.MediaPaths?.length ||
    ctx.MediaUrls?.length ||
    ctx.MediaType ||
    ctx.CommandArgs ||
    [
      ctx.agentText,
      ctx.commandText,
      ctx.BodyForAgent,
      ctx.BodyForCommands,
      ctx.CommandBody,
      ctx.RawBody,
      ctx.Transcript,
    ].some((value) => value?.trim() && value.trim() !== text)
  ) {
    return;
  }
  return text;
}

export async function protectReplyInput(
  cfg: OpenClawConfig,
  ctx: MsgContext,
  opts: Options = {},
  target?: string,
): Promise<Admission> {
  const config = cfg.agents?.inputProtection;
  if (!config) {
    return { kind: "pass" };
  }
  const signal = opts.abortSignal;
  signal?.throwIfAborted();
  const blocked = (reason: keyof typeof responses, silent = false): Admission => {
    opts.userTurnTranscriptRecorder?.markBlocked();
    return { kind: "blocked", text: silent ? undefined : responses[reason] };
  };
  const sessionKey = resolveCommandTurnTargetSessionKey(ctx) ?? ctx.SessionKey;
  const agentId =
    target ?? resolveSessionAgentId({ config: cfg, sessionKey, fallbackAgentId: ctx.AgentId });
  const profile = getRequesterProfile(ctx);
  const policies = new Set<Policy>();
  for (const binding of config.bindings) {
    if (
      binding.agentIds?.some((id) => normalizeAgentId(id) === normalizeAgentId(agentId)) ||
      (binding.profileIds && (!profile || binding.profileIds.includes(profile.id)))
    ) {
      policies.add(binding.policy);
    }
  }
  if (!policies.size && !opts[checked]) {
    return { kind: "pass" };
  }
  const text = personalText(ctx, opts);
  if (!opts[checked] && !ctx.CommandInterpretationSuppressed && text && isAbortRequestText(text)) {
    return { kind: "pass" };
  }
  if (
    !profile ||
    ctx.ChatType !== "direct" ||
    ctx.SenderIsBot ||
    ctx.InternalTurnSource ||
    ctx.InboundEventKind === "room_event" ||
    (ctx.InputProvenance && ctx.InputProvenance.kind !== "external_user")
  ) {
    return blocked(
      "unavailable",
      ctx.ChatType !== "direct" || ctx.InboundEventKind === "room_event",
    );
  }
  if (!text || /^[!/]/u.test(text)) {
    return blocked("clarify");
  }
  if (opts[checked]) {
    const match = receipts.get(opts[checked]);
    receipts.delete(opts[checked]);
    return opts.disableTools === true && match?.(cfg, agentId, sessionKey, profile, text)
      ? { kind: "restricted", options: opts }
      : blocked("unavailable", true);
  }
  if (
    isAbortRequestText(text) ||
    !config.allowRequestText ||
    redactSensitiveText(text, { mode: "tools" }) !== text ||
    /(?:https?:\/\/|\S+@\S+|\d[\d ()+-]{6,}\d)/iu.test(text)
  ) {
    return blocked("clarify");
  }
  const current = () =>
    cfg.agents?.inputProtection === config &&
    getRequesterProfile(ctx) === profile &&
    profile.isCurrent() &&
    personalText(ctx, opts) === text &&
    ctx.ChatType === "direct" &&
    (resolveCommandTurnTargetSessionKey(ctx) ?? ctx.SessionKey) === sessionKey;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    opts.assertSourceCurrent?.();
    if (!current()) {
      throw new Error("Protected request expired");
    }
  };
  let decision: Disposition;
  try {
    assertCurrent();
    const outcome = await evaluateDecisionV2InRegistry(
      protectionBatch(text),
      {
        agentId,
        purpose: "input-protection",
        rubricVersion: "1",
        priority: "requested",
        timeoutMs: config.timeoutMs ?? 2500,
        signal: signal ?? new AbortController().signal,
        assertCurrent,
      },
      getPluginRegistryForContext(),
      cfg,
      undefined,
      current,
      current,
      { inputProtection: true, onProfileRejection: "unavailable" },
    );
    assertCurrent();
    decision = classifyInput(outcome, policies);
  } catch {
    signal?.throwIfAborted();
    return blocked("unavailable", !current());
  }
  if (decision !== "restricted") {
    return blocked(decision);
  }
  // Carries only to this dispatch's direct resolver via native options spreads.
  const verify = {};
  if (target) {
    receipts.set(
      verify,
      (configArg, agent, session, actor, body) =>
        current() &&
        cfg === configArg &&
        agentId === agent &&
        sessionKey === session &&
        profile === actor &&
        text === body,
    );
  }
  return {
    kind: "restricted",
    options: { ...opts, disableTools: true, assertSourceCurrent: assertCurrent, [checked]: verify },
  };
}

const receipts = new WeakMap<
  object,
  (
    config: OpenClawConfig,
    agent: string,
    session: string | undefined,
    profile: unknown,
    text: string,
  ) => boolean
>();
