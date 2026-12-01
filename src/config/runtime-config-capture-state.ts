import { freezeJsonSnapshot } from "../shared/immutable-data.js";
import { cloneConfigWithResolutionFacts } from "./resolution-facts.js";
import { runtimeConfigPublication } from "./runtime-config-publication.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type RuntimeConfigCapture = Readonly<{
  source: OpenClawConfig;
  origin: OpenClawConfig;
  /** Explicit live readers retain the owner selected before preparation yields. */
  runtimeOwned: boolean;
}>;

const captures = new WeakMap<OpenClawConfig, RuntimeConfigCapture>();

export function getRuntimeConfigCapture(
  config: OpenClawConfig | undefined,
): RuntimeConfigCapture | undefined {
  return config ? captures.get(config) : undefined;
}

const publishedSources = new WeakMap<
  OpenClawConfig,
  { source: OpenClawConfig; capture?: OpenClawConfig }
>();

/**
 * Record the authored source last published with a runtime config object, without cloning it.
 * Holders of an older generation then project their own source, not a newer one. Unlike a
 * capture, the config stays mutable: callers that need an isolated pair still capture it.
 */
export function recordPublishedRuntimeConfigSource(
  config: OpenClawConfig,
  source: OpenClawConfig,
  capture?: OpenClawConfig | null,
): void {
  publishedSources.set(config, { source, capture: capture ?? undefined });
}

export function getPublishedRuntimeConfigSource(
  config: OpenClawConfig | undefined,
): OpenClawConfig | undefined {
  return config ? publishedSources.get(config)?.source : undefined;
}

/** Select this object's native publication, never the globally newest runtime. */
export function getPublishedRuntimeConfigCapture(
  config: OpenClawConfig,
): OpenClawConfig | undefined {
  return publishedSources.get(config)?.capture;
}

/** A mutable input can match the current publication without being adopted. */
export function discardPublishedRuntimeConfigCapture(config: OpenClawConfig): void {
  const publication = publishedSources.get(config);
  if (publication) {
    publication.capture = undefined;
  }
}

/** Freeze a selected runtime/source pair before its publication owner yields. */
export function captureRuntimeConfigWithSource(
  config: OpenClawConfig,
  source: OpenClawConfig,
  runtimeOwner = runtimeConfigPublication.current?.config,
): OpenClawConfig {
  const clone = (value: OpenClawConfig) =>
    freezeJsonSnapshot(cloneConfigWithResolutionFacts(value));
  const captured = clone(config);
  const capturedSource = source === config ? captured : clone(source);
  captures.set(captured, {
    source: capturedSource,
    origin: config,
    runtimeOwned: config === runtimeOwner,
  });
  if (capturedSource !== captured) {
    captures.set(capturedSource, {
      source: capturedSource,
      origin: source,
      runtimeOwned: source === runtimeOwner,
    });
  }
  return captured;
}

export type CapturedRuntimeConfigRead = { config: OpenClawConfig; env: NodeJS.ProcessEnv };
