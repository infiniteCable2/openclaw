import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  prepareUtilityCompletionForAgent,
  runUtilityCompletion,
} from "../../agents/utility-completion.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { compactProgressText } from "../../shared/text-truncate.js";

const NOTES_IN_PROMPT = 15;
const USER_MESSAGE_PROMPT_CHARS = 500;

const NARRATION_SYSTEM_PROMPT = [
  "You write the live status line for an AI assistant that is working on a chat request.",
  "Describe what the assistant is doing right now in one or two short plain sentences, under 200 characters total.",
  "Use simple present tense and plain language a non-technical reader understands.",
  "No emoji, no markdown, no lists, no tool or API jargon, no quotation marks.",
  "If something failed, mention it briefly.",
  "Reply with the status text only.",
].join(" ");

const PUBLIC_TITLE_PROMPT = [
  "Formuliere ausschließlich einen kurzen deutschen Vorhabenstitel für die gerade laufende Aufgabe.",
  "Nenne den Gegenstand und am Ende ein Verb im Infinitiv. Höchstens acht Wörter.",
  "Beschreibe weder dich noch die Titelerstellung. Keine Ergebnisse, Erklärungen oder Satzzeichen.",
  "Verwende nur die vorgegebenen Kategorien. Erfinde keine Namen, Orte oder Details.",
].join(" ");

export type ProgressNarrationInput = {
  publicGoal?: "weather" | "general";
  userMessage: string;
  activityNotes: readonly string[];
  previousText: string;
};

// Even a user-visible tool label can originate on another device. Only fixed
// categories cross the model boundary, never the literal label or a plan.
function publicTitlePrompt(input: ProgressNarrationInput) {
  const hints = new Set<string>();
  if (input.publicGoal === "weather") {
    hints.add("Wettervorhersage");
  }
  for (const action of input.activityNotes.slice(-12)) {
    if (/Webseite|Internet|Websuche|recherchieren/iu.test(action)) {
      hints.add("Internetrecherche");
    } else if (/Test|Prüflauf/iu.test(action)) {
      hints.add("Softwaretests");
    } else if (/Datei|Verzeichnis/iu.test(action)) {
      hints.add("Dateiarbeit");
    } else if (/Gerät|Thermostat|Heizung/iu.test(action)) {
      hints.add("Geräteverwaltung");
    } else if (/Befehl|Prozess/iu.test(action)) {
      hints.add("Technische Abfrage");
    }
  }
  return Array.from(hints).join(", ") || "Anfrage";
}

function buildNarrationUserPrompt(input: ProgressNarrationInput): string {
  const request = compactProgressText(
    input.userMessage.replace(/\s+/g, " ").trim(),
    USER_MESSAGE_PROMPT_CHARS,
  );
  const notes = input.activityNotes.slice(-NOTES_IN_PROMPT);
  return [
    `Request:\n${request || "(none)"}`,
    `Recent activity (oldest first):\n${notes.map((note) => `- ${note}`).join("\n") || "- (none yet)"}`,
    `Previous status: ${input.previousText || "(none)"}`,
  ].join("\n\n");
}

export function explicitNarrationModel(cfg: OpenClawConfig, agentId: string) {
  const model = cfg.agents?.entries?.[agentId]?.activityNarratorModel;
  return model && /^ollama-cloud\/[a-zA-Z0-9._:-]+$/u.test(model) ? model : undefined;
}

// Scope the native utility routing override to this one status call. In particular,
// never change other utility tasks, the operator policy or the global model catalog.
export function narrationConfig(
  cfg: OpenClawConfig,
  agentId: string,
  pinned: string,
): OpenClawConfig {
  const entry = cfg.agents?.entries?.[agentId];
  if (!entry || explicitNarrationModel(cfg, agentId) !== pinned) {
    throw new Error("Unconfigured activity model");
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      entries: {
        ...cfg.agents?.entries,
        [agentId]: { ...entry, utilityModel: { primary: pinned, fallbacks: [] } },
      },
    },
  };
}
export async function prepareNarrationModel(params: {
  cfg: OpenClawConfig;
  agentId: string;
  pinned?: string;
}) {
  try {
    const prepared = await prepareUtilityCompletionForAgent({
      cfg: params.cfg,
      agentId: params.agentId,
      useUtilityModel: params.pinned ? "required" : true,
      ...(params.pinned ? { modelRef: params.pinned } : {}),
    });
    if (
      params.pinned &&
      (prepared.provider + "/" + prepared.model !== params.pinned ||
        prepared.agentHarnessRuntimeOverride)
    ) {
      return null;
    }
    return prepared;
  } catch (err) {
    logVerbose(`progress-narrator: model preparation failed: ${String(err)}`);
    return null;
  }
}

export async function generateNarrationWithUtilityModel(params: {
  cfg: OpenClawConfig;
  prepared: NonNullable<Awaited<ReturnType<typeof prepareNarrationModel>>>;
  input: ProgressNarrationInput;
  abortSignal: AbortSignal;
  /** The turn's admitted authority; execution skips utility candidates its role refuses. */
  operatorAuthority?: AdmittedRunOperatorAuthority;
  timeoutMs: number;
}): Promise<{ text: string | null; error?: string }> {
  try {
    params.abortSignal.throwIfAborted();
    const result = await runUtilityCompletion({
      ...params.prepared,
      purpose: "progress-narration",
      config: params.cfg,
      systemPrompt: params.input.publicGoal ? PUBLIC_TITLE_PROMPT : NARRATION_SYSTEM_PROMPT,
      prompt: params.input.publicGoal
        ? publicTitlePrompt(params.input)
        : buildNarrationUserPrompt(params.input),
      timeoutMs: params.timeoutMs,
      abortSignal: params.abortSignal,
      ...(params.operatorAuthority ? { operatorAuthority: params.operatorAuthority } : {}),
      answerTokenBudget: 4_096,
      streamParams: { temperature: 0.3 },
    });
    const text = result.text.trim();
    return { text: text || null };
  } catch (err) {
    logVerbose(`progress-narrator: completion failed: ${String(err)}`);
    return { text: null, error: String(err) };
  }
}
