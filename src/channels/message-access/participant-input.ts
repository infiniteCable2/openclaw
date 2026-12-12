import { bindCommandOwnerAuthority } from "../../auto-reply/command-owner-authority.js";
import {
  bindRequesterProfile,
  bindUnlinkedChannelRequester,
  getRequesterProfile,
} from "../../auto-reply/requester-profile.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { buildInboundSessionCreationStamp } from "../../config/sessions/session-entry-provenance.js";
import type { SessionParticipantIdentity } from "../../config/sessions/session-participant-identity.js";
import type { ChannelOperatorDenial } from "../../gateway/channel-operator-authority.js";
import { decideChannelOwnerPrincipal } from "../../gateway/operator-admission.js";
import { captureChannelOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/account-id.js";
import {
  bindConversationPrivateAudience,
  collectConversationPrivateAudiences,
} from "../../sessions/conversation-private-audience.js";
import { prepareSessionParticipantInput } from "../../sessions/session-participant-input.js";
import { takeChannelParticipantInput } from "./admission-evidence.js";
import { bindChildSessionPublication } from "./child-session-publication.js";
import type { ChannelIngressHostOwner, ChannelParticipantInput } from "./ingress-host-owner.js";
import type {
  ChannelIngressContextBinding,
  ResolvedChannelMessageIngress,
} from "./runtime-types.js";

type ParticipantBinding = {
  channelId: string;
  binding: ChannelIngressContextBinding;
  owner: ChannelIngressHostOwner;
};

/** A current administrator-linked person unifies private channels without changing transport provenance. */
export function selectChannelConversationParticipant(
  input: ChannelParticipantInput,
): SessionParticipantIdentity {
  const requester = input.requesterProfile;
  if (
    input.identity.type !== "remote" ||
    !input.privateAudience ||
    !input.verifiedPrincipal ||
    input.verifiedPrincipal.channelId !== input.identity.pluginId ||
    !requester
  ) {
    return input.identity;
  }
  if (!requester.isCurrent()) {
    throw new Error("Channel conversation profile binding is no longer current");
  }
  return Object.freeze({ type: "profile", id: requester.id });
}

/** Both context-backed and text-free inputs consume only their exact native participant facts. */
export function selectBoundChannelParticipantInputs(
  params: ParticipantBinding & {
    inputs: readonly (ChannelParticipantInput | undefined)[];
  },
): ChannelParticipantInput[] | undefined {
  const batch = params.inputs;
  // Batched ingress uses the final transport message id; every source keeps its own accepted time.
  if (
    batch.length === 0 ||
    batch.at(-1)?.binding.messageId !== params.binding.messageId ||
    !params.owner.isLive() ||
    batch.some(
      (input) =>
        !input ||
        input.owner !== params.owner ||
        input.gatewayContext !== params.owner.resolveGatewayContext?.() ||
        input.identity.pluginId !== params.channelId ||
        input.binding.agentId !== params.binding.agentId ||
        input.binding.sessionKey !== params.binding.sessionKey ||
        input.binding.nativeChannelId !== params.binding.nativeChannelId ||
        input.binding.inboundEventKind !== params.binding.inboundEventKind,
    )
  ) {
    return undefined;
  }
  return batch.filter((input) => input !== undefined);
}

export function bindChannelParticipantInput(
  params: ParticipantBinding & {
    context: MsgContext;
    ingress:
      | ResolvedChannelMessageIngress
      | readonly ResolvedChannelMessageIngress[]
      | "unsupported"
      | undefined;
  },
): void {
  if (!params.ingress || params.ingress === "unsupported") {
    return;
  }
  const resolutions = Array.isArray(params.ingress) ? params.ingress : [params.ingress];
  bindPreparedChannelParticipantInputs({
    ...params,
    inputs: resolutions.map(takeChannelParticipantInput),
  });
}

/** Reuse original consumed participant facts when real STT becomes a native message. */
export function bindPreparedChannelParticipantInputs(
  params: ParticipantBinding & {
    context: MsgContext;
    inputs: readonly (ChannelParticipantInput | undefined)[];
  },
): void {
  const batch = selectBoundChannelParticipantInputs({
    ...params,
    inputs: params.inputs,
  });
  if (!batch) {
    return;
  }
  const { context: built, owner, binding } = params;
  for (const input of batch) {
    prepareSessionParticipantInput(built, input.identity, input.promptedAt);
  }
  // Publication remains single-source; ordinary ingress can renew without a public audience.
  const publication = batch.length === 1 ? batch[0]?.childSessionPublication : undefined;
  if (publication) {
    const gateway = owner.resolveGatewayContext?.();
    const ownerIsCurrent = () =>
      owner.isLive() && Boolean(gateway) && owner.resolveGatewayContext?.() === gateway;
    const assertOwnerCurrent = () => {
      if (!ownerIsCurrent()) {
        throw new Error("Public ingress owner is no longer current.");
      }
    };
    const prepare = publication.prepare;
    bindChildSessionPublication(
      built,
      binding.sessionKey,
      () => {
        assertOwnerCurrent();
        publication.assertCurrent();
      },
      prepare
        ? async () => {
            if (!ownerIsCurrent()) {
              return null;
            }
            const assertCurrent = await prepare();
            if (!ownerIsCurrent() || !assertCurrent) {
              return null;
            }
            return () => {
              assertOwnerCurrent();
              assertCurrent();
            };
          }
        : undefined,
      publication.audience === "public" && binding.inboundEventKind === "user_request",
    );
  }

  bindParticipantPrincipal(params, batch);
  const privateAudience = prepareBoundChannelPrivateAudience({
    ...params,
    accountId: built.AccountId ?? DEFAULT_ACCOUNT_ID,
  });
  // A profile audience must match the native live identity bound to this exact sender.
  if (
    privateAudience &&
    (privateAudience.participant.type !== "profile" ||
      getRequesterProfile(built)?.id === privateAudience.participant.id)
  ) {
    bindConversationPrivateAudience(built, privateAudience);
  }
}

export function prepareBoundChannelPrivateAudience(
  params: ParticipantBinding & {
    accountId: string;
    inputs: readonly (ChannelParticipantInput | undefined)[];
    purpose?: "root-preparation";
  },
) {
  const batch = selectBoundChannelParticipantInputs(params);
  if (
    !batch ||
    params.binding.inboundEventKind !==
      (params.purpose === "root-preparation" ? "room_event" : "user_request")
  ) {
    return undefined;
  }
  return collectConversationPrivateAudiences(
    batch.map((input) => {
      const proof = input.privateAudience;
      const nativeChannelId = input.binding.nativeChannelId;
      if (!proof || !nativeChannelId || input.identity.type !== "remote") {
        return undefined;
      }
      const gateway = params.owner.resolveGatewayContext?.();
      if (!gateway) {
        return undefined;
      }
      const participant = selectChannelConversationParticipant(input);
      const requester = participant.type === "profile" ? input.requesterProfile : undefined;
      if (
        requester &&
        (input.verifiedPrincipal?.channelId !== params.channelId ||
          input.verifiedPrincipal.accountId !== params.accountId)
      ) {
        return undefined;
      }
      const sourceDeviceId =
        requester && params.purpose !== "root-preparation" ? proof.sourceDeviceId : undefined;
      return Object.freeze({
        agentId: input.binding.agentId,
        sessionKey: input.binding.sessionKey,
        channelId: params.channelId,
        accountId: params.accountId,
        nativeChannelId,
        participant: Object.freeze({ ...participant }),
        sourceDeviceId,
        sourceDeviceLabel:
          requester && params.purpose !== "root-preparation" && proof.sourceDeviceLabel
            ? Object.freeze({ ...proof.sourceDeviceLabel })
            : undefined,
        assertCurrent: () => {
          if (!params.owner.isLive() || params.owner.resolveGatewayContext?.() !== gateway) {
            throw new Error("Private audience ingress owner is no longer current");
          }
          proof.assertCurrent();
          if (requester && (!requester.isCurrent() || requester.id !== participant.id)) {
            throw new Error("Channel conversation profile binding is no longer current");
          }
        },
      });
    }),
  );
}

function bindParticipantPrincipal(
  params: ParticipantBinding & { context: MsgContext },
  batch: ChannelParticipantInput[],
) {
  const { context: built, owner, binding } = params;
  const principal = batch.at(-1)?.verifiedPrincipal;
  const principalKey = principal && JSON.stringify(principal);
  const gateway = owner.resolveGatewayContext?.();
  if (!gateway) {
    return;
  }
  const requester = batch.at(-1)?.requesterProfile;
  // Retain an actual absent linkage result, not the later absence of a live grant.
  // Mixed/batched ingress keeps ordinary explicit-user validation.
  if (
    batch.length === 1 &&
    principal &&
    !requester &&
    !batch[0]?.operatorAuthority &&
    binding.inboundEventKind === "user_request" &&
    built.SenderId === principal.senderId &&
    (built.AccountId ?? DEFAULT_ACCOUNT_ID) === principal.accountId &&
    built.OriginatingChannel === principal.channelId
  ) {
    bindUnlinkedChannelRequester(
      built,
      () => owner.isLive() && owner.resolveGatewayContext?.() === gateway,
    );
  }
  const sender =
    principal &&
    built.SenderId === principal.senderId &&
    (built.AccountId ?? DEFAULT_ACCOUNT_ID) === principal.accountId &&
    built.OriginatingChannel === principal.channelId &&
    batch.every((input) => JSON.stringify(input?.verifiedPrincipal) === principalKey)
      ? principal
      : undefined;
  const sameRequester =
    sender && requester && batch.every((input) => input?.requesterProfile?.id === requester.id);
  const linked = sameRequester && batch.every((input) => input?.requesterProfile?.isCurrent());
  if (linked && requester) {
    // Retain the remote provenance and record the attested human contribution too.
    for (const input of batch) {
      if (input) {
        prepareSessionParticipantInput(
          built,
          { type: "profile", id: requester.id },
          input.promptedAt,
        );
      }
    }
  }
  const links = batch.map((input) => input?.operatorAuthority);
  const prepared = links.at(-1);
  const config = gateway.getRuntimeConfig();
  // The operator decision is fixed here, when the message is admitted. A listed owner is
  // the owner principal even when linked; another linked operator profile keeps its grant.
  const admitted =
    sender && owner.isLive() && owner.resolveGatewayContext?.() === gateway
      ? (decideChannelOwnerPrincipal(config, sender) ??
        (linked &&
        prepared?.state === "linked" &&
        links.every((link) => link?.state === "linked" && link.isCurrent(config))
          ? { ...prepared.operatorProfile, recoveryReference: prepared.recoveryReference }
          : undefined))
      : undefined;
  const operatorAuthority =
    admitted &&
    captureChannelOperatorRunAuthority({
      ...admitted,
      getRuntimeConfig: () => gateway.getRuntimeConfig(),
    });
  if (operatorAuthority?.rolePolicy?.sandboxRequired) {
    // Inbound metadata can create the row before dispatch. Carry the
    // already-admitted requirement through that existing creation owner.
    const creation = buildInboundSessionCreationStamp(built);
    built.SessionCreation = {
      ...(built.SessionCreation ?? {
        via: creation.createdVia,
        actor: creation.createdActor,
      }),
      sandbox: "required",
    };
  }
  // A linked sender runs under its role or not at all; it never falls back to unlinked.
  const operator =
    operatorAuthority ??
    links.find((link): link is ChannelOperatorDenial => link?.state === "denied") ??
    (links.some((link) => link?.state === "linked")
      ? ({ state: "denied", refusal: "access-ended" } as const)
      : undefined);
  if (requester && (linked || (sameRequester && operator && "refusal" in operator))) {
    bindRequesterProfile(built, {
      ...requester,
      operatorAuthority: operator,
      isCurrent: () =>
        owner.isLive() &&
        owner.resolveGatewayContext?.() === gateway &&
        batch.every((input) => input?.requesterProfile?.isCurrent()),
    });
  }
  const authority = batch.at(-1)?.commandOwnerAuthority;
  const ownerPrincipal = batch.at(-1)?.commandOwnerPrincipal;
  if (
    !authority?.source ||
    !ownerPrincipal ||
    built.SenderId !== ownerPrincipal.senderId ||
    (built.AccountId ?? DEFAULT_ACCOUNT_ID) !== ownerPrincipal.accountId ||
    built.OriginatingChannel !== ownerPrincipal.channelId ||
    batch.some(
      (input) => JSON.stringify(input?.commandOwnerPrincipal) !== JSON.stringify(ownerPrincipal),
    ) ||
    !authority.isCurrent(gateway.getRuntimeConfig())
  ) {
    return;
  }
  bindCommandOwnerAuthority(built, {
    channelPrincipal: ownerPrincipal,
    recoveryReference: authority.recoveryReference,
    operatorAuthority,
    // The owner decision above is fixed at admission; only the ingress lifetime ends it.
    isCurrent: () => owner.isLive() && owner.resolveGatewayContext?.() === gateway,
  });
}
