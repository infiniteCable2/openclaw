import { conversationKnowledgeContributionId } from "../../config/sessions/conversation-knowledge-identity.js";
import type { ConversationKnowledgePacketProgress } from "../../config/sessions/conversation-knowledge-packets.js";
import type { NativeKnowledgeRootEvidence } from "../../config/sessions/conversation-knowledge-store.js";
import type { ConversationKnowledgeReference } from "../../config/sessions/conversation-knowledge.js";
import type { ConversationKnowledgeSourceCache } from "./conversation-knowledge-source-cache.js";

export function selectPreparationWindow(params: {
  receipts: readonly ConversationKnowledgeReference[];
  cache: ConversationKnowledgeSourceCache;
  evidence?: NativeKnowledgeRootEvidence;
  retained?: ReadonlyMap<string, ConversationKnowledgePacketProgress>;
  cursor?: string;
  onOversize?: (receipt: ConversationKnowledgeReference) => void;
}) {
  const { receipts, cache, evidence, retained, cursor } = params;
  const budget = cache.maxPreparedRootBytes;
  const meter =
    evidence && evidence.manifestBytes > budget ? evidence.measureSelection(budget) : undefined;
  const active = new Set<string>();
  const pending: { receipt: ConversationKnowledgeReference; id: string }[] = [];
  for (const receipt of receipts) {
    const id = conversationKnowledgeContributionId(receipt);
    if (cache.preparedCheckpoint?.coverage.has(id)) {
      continue;
    }
    const progress = retained?.get(id);
    if (progress?.complete) {
      if (
        meter ||
        progress.coverage ||
        !cache.preparedRoot ||
        !cache.preparedContributionGroupManifest(
          { ...receipt.source, storePath: receipt.through.storePath },
          cache.preparedRoot,
        )
      ) {
        continue;
      }
    } else {
      active.add(id);
    }
    pending.push({ receipt, id });
  }
  cache.retainContributions(active);
  if (!meter) {
    return { receipts: pending.map((item) => item.receipt) };
  }
  const staged = new Set(cache.preparedContributionIds(Number.MAX_SAFE_INTEGER));
  let remaining = meter.available;
  for (const { receipt, id } of pending) {
    if (staged.has(id)) {
      const bytes = meter.cost(receipt);
      if (bytes <= remaining) {
        remaining -= bytes;
      } else {
        cache.invalidateContribution(id);
        staged.delete(id);
      }
    }
  }
  const start = cursor
    ? Math.max(
        0,
        pending.findIndex((item) => item.id === cursor),
      )
    : 0;
  let next: string | undefined;
  let oversized = false;
  const selected: ConversationKnowledgeReference[] = [];
  for (const [index, { receipt, id }] of pending.entries()) {
    if (staged.has(id)) {
      selected.push(receipt);
      continue;
    }
    if (next || index < start) {
      continue;
    }
    const bytes = meter.cost(receipt);
    if (bytes > meter.available) {
      oversized = true;
      params.onOversize?.(receipt);
      continue;
    }
    if (bytes > remaining) {
      next = id;
      continue;
    }
    remaining -= bytes;
    selected.push(receipt);
  }
  return { receipts: selected, next, oversized };
}
