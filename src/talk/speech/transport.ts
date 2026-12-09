type SpeechOutputLoopbackHealth = {
  lastOutputLoopbackAt?: string;
  lastOutputLoopbackCorrelation?: number;
  lastOutputLoopbackPeak?: number;
  lastOutputLoopbackRms?: number;
  outputLoopbackSignalBytes: number;
  outputGeneration: number;
  verifiedOutputGeneration?: number;
};
export type SpeechAudioTransportHealth = Partial<SpeechOutputLoopbackHealth> & {
  consecutiveInputErrors?: number;
  lastInputError?: string;
};
export type SpeechOutputGate = "normal" | "duck" | "paused";

/** Optional bounded PCM16 prefix for the first input of an admitted call. */
export type SpeechOpeningAudioRequest = {
  prefix: {
    sampleRate: number;
    frameSamples: number;
    maxSamples: number;
    maxBatchSamples: number;
  };
  maxLiveBytes: number;
};

/** Control for one speech capture, revoked with its owning session. */
export type SpeechOpeningAudioInput = {
  /** Copies accepted PCM before returning its contiguous sample position. */
  append(startSample: number, endSample: number, pcm: Buffer): number | undefined;
  startLive(startSample: number): boolean;
  discard(): boolean;
};

export type SpeechVideoFrame = {
  data: Buffer;
  mimeType: "image/jpeg" | "image/png";
  /** Gateway wall-clock capture receipt, shared with speech-onset timestamps. */
  timestampMs: number;
  sourceId?: string;
  dimensions?: { width: number; height: number };
};

/** Media boundary only; admission and agent task ownership belong to the native runtime. */
export interface SpeechAudioTransport {
  readonly supportsFullDuplexInput?: boolean;
  inputAudioIsolated?: boolean;
  onFatal(handler: () => void): void;
  startInput(
    onAudio: (audio: Buffer, metadata?: { captureId: string }) => void,
  ): void | Promise<void>;
  /** Drain a transport encoder's buffered input once, and reset its input state. */
  drainInput?(): Buffer | undefined;
  /** Optional sampled video; stop()/dispose() own both captures. Never backpressure PCM. */
  startVideoInput?(onFrame: (frame: SpeechVideoFrame) => void): void | Promise<void>;
  /** A captured signal ends when this audio output becomes unavailable. */
  audioOutputSignal?(): AbortSignal;
  /** Actual remote playback readiness, not merely local publication or received microphone data. */
  waitForRemoteAudioReady?(): Promise<void>;
  beginOutput?(): void;
  /** Optional visual expression for the admitted speech segment. */
  setOutputExpression?(emotion: string | undefined): void;
  stop(): Promise<void>;
  writeOutput(audio: Buffer): Promise<void>;
  clearOutput(): Promise<void>;
  setOutputGate?(gate: SpeechOutputGate): Promise<void>;
  dispose(): Promise<void>;
  getHealth?(): SpeechAudioTransportHealth;
  startBargeInMonitor?(onBargeIn: (audio: Buffer) => boolean): void;
}
