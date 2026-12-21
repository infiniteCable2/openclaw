import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { MeetingRealtimeAudioTransport } from "openclaw/plugin-sdk/meeting-runtime";
import {
  consumeMatrixRtcVideo,
  resolveMatrixRtcVideoLimits,
  type MatrixRtcVideoFrame,
  type MatrixRtcVideoOptions,
} from "./rtc-video.js";

const CONTROL_LINE_LIMIT = 128 * 1024;
const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 5_000;
const OUTPUT_FRAME_MAGIC = Buffer.from("OCAP", "ascii");
const OUTPUT_FRAME_VERSION = 1;
const OUTPUT_FRAME_HEADER_BYTES = 20;
const OUTPUT_PCM_FRAME_BYTES = 480;
type MatrixOutputGate = "normal" | "duck" | "paused";

export type MatrixRtcMediaKey = {
  participantIdentity: string;
  index: number;
  key: Uint8Array<ArrayBuffer>;
};

type ControlEvent =
  | {
      type: "ready";
      output_gate: boolean;
      remote_audio_ready?: boolean;
      video_frames?: boolean;
      video_output?: boolean;
      viewport_v1?: boolean;
    }
  | {
      type: "viewport_applied";
      generation: number;
      width: number;
      height: number;
      available: boolean;
    }
  | { type: "connected" }
  | { type: "remote_audio_ready" }
  | { type: "output_cleared"; generation: number }
  | { type: "output_gate_set"; gate: MatrixOutputGate }
  | { type: "stopped" }
  | { type: "fatal"; code?: string };

function encodeMatrixRtcOutputFrame(generation: number, audio: Buffer): Buffer {
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new Error("MatrixRTC media output generation is invalid");
  }
  if (audio.byteLength === 0 || audio.byteLength > OUTPUT_PCM_FRAME_BYTES || audio.byteLength % 2) {
    throw new Error("MatrixRTC media output frame is invalid");
  }
  const header = Buffer.alloc(OUTPUT_FRAME_HEADER_BYTES);
  OUTPUT_FRAME_MAGIC.copy(header, 0);
  header.writeUInt8(OUTPUT_FRAME_VERSION, 4);
  header.writeBigUInt64BE(BigInt(generation), 8);
  header.writeUInt32BE(audio.byteLength, 16);
  return Buffer.concat([header, audio]);
}

function wireKey(key: MatrixRtcMediaKey) {
  return {
    participant_identity: key.participantIdentity,
    index: key.index,
    key_base64: Buffer.from(key.key).toString("base64"),
  };
}

async function validateMediaBridgeCommand(command: string): Promise<void> {
  if (!path.isAbsolute(command)) {
    throw new Error("MatrixRTC media bridge command must be absolute");
  }
  const info = await lstat(command);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error("MatrixRTC media bridge command must be a regular file, not a symlink");
  }
  if ((info.mode & 0o111) === 0) {
    throw new Error("MatrixRTC media bridge command is not executable");
  }
  if ((info.mode & 0o022) !== 0) {
    throw new Error("MatrixRTC media bridge command must not be group- or world-writable");
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function connectControlSocket(
  socketPath: string,
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
): Promise<net.Socket> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("MatrixRTC media bridge exited before opening its control socket");
    }
    try {
      const info = await lstat(socketPath);
      if (!info.isSocket() || (info.mode & 0o777) !== 0o600) {
        throw new Error("MatrixRTC media bridge created an unsafe control socket");
      }
      return await new Promise<net.Socket>((resolve, reject) => {
        const socket = net.createConnection({ path: socketPath, signal });
        socket.once("connect", () => resolve(socket));
        socket.once("error", reject);
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "ENOENT" && code !== "ECONNREFUSED") {
        throw error;
      }
      await delay(25, undefined, { signal });
    }
  }
  throw new Error("MatrixRTC media bridge control socket timed out");
}

export class NativeMatrixRtcAudioTransport implements MeetingRealtimeAudioTransport {
  /** LiveKit delivers the remote participant track separately from the agent's published output. */
  readonly supportsFullDuplexInput = true;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #control: net.Socket;
  readonly #tempDir: string;
  readonly #videoSocket?: net.Socket;
  readonly #videoOptions?: MatrixRtcVideoOptions;
  #videoTask?: Promise<void>;
  #videoStarted = false;
  #controlBuffer = Buffer.alloc(0);
  #events: ControlEvent[] = [];
  #eventWaiters: Array<{
    type: ControlEvent["type"];
    resolve: (event: ControlEvent) => void;
    reject: (error: Error) => void;
  }> = [];
  #fatalHandlers = new Set<() => void>();
  #outputWaiters = new Set<(error?: Error) => void>();
  #fatal = false;
  #stopping = false;
  #stopped = false;
  #inputStarted = false;
  #outputGeneration = 0;
  #videoOutputEnabled = false;

  viewportSupported = false;
  #viewportApplied?: (receipt: Record<string, unknown>) => void;
  onViewportApplied(listener: (receipt: Record<string, unknown>) => void) {
    this.#viewportApplied = listener;
    return () => {
      this.#viewportApplied = undefined;
    };
  }
  enableVideoOutput(): void {
    this.#videoOutputEnabled = true;
  }

  setOutputExpression(emotion: string | undefined): void {
    if (this.#videoOutputEnabled && !this.#stopping && !this.#stopped && !this.#fatal) {
      this.sendControl({ type: "set_output_expression", emotion: emotion ?? "neutral" });
    }
  }
  #audioOutput = new AbortController();
  #clearTail = Promise.resolve();
  #gateTail = Promise.resolve();

  constructor(params: {
    child: ChildProcessWithoutNullStreams;
    control: net.Socket;
    tempDir: string;
    videoSocket?: net.Socket;
    video?: MatrixRtcVideoOptions;
  }) {
    this.#child = params.child;
    this.#control = params.control;
    this.#tempDir = params.tempDir;
    this.#videoSocket = params.videoSocket;
    this.#videoOptions = params.video;
    this.#videoSocket?.pause();
    this.#videoSocket?.on("error", () => {
      if (!this.#stopping && !this.#stopped) {
        this.#markFatal();
      }
    });
    this.#child.stderr.on("data", () => {});
    // A successful write can still report EPIPE asynchronously, including during shutdown.
    const onOutputClosed = () => {
      if (!this.#stopping && !this.#stopped) {
        this.#markFatal();
      }
    };
    this.#child.stdin.on("error", onOutputClosed);
    this.#child.stdin.once("close", onOutputClosed);
    this.#child.once("error", () => this.#markFatal());
    this.#child.once("exit", () => {
      if (!this.#stopping && !this.#stopped) {
        this.#markFatal();
      }
    });
    this.#control.on("data", (chunk: Buffer) => this.#consumeControl(chunk));
    this.#control.once("error", () => this.#markFatal());
    this.#control.once("close", () => {
      if (!this.#stopping && !this.#stopped) {
        this.#markFatal();
      }
    });
  }

  #markFatal() {
    if (this.#fatal) {
      return;
    }
    this.#fatal = true;
    const error = new Error("MatrixRTC native media bridge failed");
    for (const settle of this.#outputWaiters) {
      settle(error);
    }
    for (const waiter of this.#eventWaiters.splice(0)) {
      waiter.reject(error);
    }
    for (const handler of this.#fatalHandlers) {
      handler();
    }
  }

  #consumeControl(chunk: Buffer) {
    this.#controlBuffer = Buffer.concat([this.#controlBuffer, chunk]);
    if (this.#controlBuffer.byteLength > CONTROL_LINE_LIMIT) {
      this.#markFatal();
      return;
    }
    while (true) {
      const newline = this.#controlBuffer.indexOf(0x0a);
      if (newline < 0) {
        return;
      }
      const line = this.#controlBuffer.subarray(0, newline);
      this.#controlBuffer = this.#controlBuffer.subarray(newline + 1);
      let event: ControlEvent;
      try {
        // SAFETY: events originate from the validated bridge on its private 0600 control socket.
        event = JSON.parse(line.toString("utf8")) as ControlEvent;
      } catch {
        this.#markFatal();
        return;
      }
      if (
        event.type === "fatal" ||
        (event.type === "ready" && typeof event.output_gate !== "boolean")
      ) {
        this.#markFatal();
        return;
      }
      if (event.type === "viewport_applied") {
        const { generation, width, height, available } = event;
        this.#viewportApplied?.({ generation, width, height, available });
        continue;
      }
      const waiterIndex = this.#eventWaiters.findIndex((waiter) => waiter.type === event.type);
      if (waiterIndex >= 0) {
        const [waiter] = this.#eventWaiters.splice(waiterIndex, 1);
        waiter?.resolve(event);
      } else {
        this.#events.push(event);
      }
    }
  }

  async waitForControlEvent(type: ControlEvent["type"]): Promise<ControlEvent> {
    const index = this.#events.findIndex((event) => event.type === type);
    if (index >= 0) {
      return this.#events.splice(index, 1)[0]!;
    }
    if (this.#fatal || this.#stopped) {
      throw new Error("MatrixRTC native media bridge failed");
    }
    return await new Promise<ControlEvent>((resolve, reject) => {
      const waiter = { type, resolve, reject };
      this.#eventWaiters.push(waiter);
      const timer = setTimeout(() => {
        const waiterIndex = this.#eventWaiters.indexOf(waiter);
        if (waiterIndex >= 0) {
          this.#eventWaiters.splice(waiterIndex, 1);
        }
        reject(new Error(`MatrixRTC media bridge ${type} event timed out`));
      }, START_TIMEOUT_MS);
      const originalResolve = waiter.resolve;
      waiter.resolve = (event) => {
        clearTimeout(timer);
        originalResolve(event);
      };
      const originalReject = waiter.reject;
      waiter.reject = (error) => {
        clearTimeout(timer);
        originalReject(error);
      };
    });
  }

  async waitForRemoteAudioReady(): Promise<void> {
    await this.waitForControlEvent("remote_audio_ready");
  }

  sendControl(message: Record<string, unknown>): void {
    if (this.#fatal || this.#stopped || this.#control.destroyed) {
      throw new Error("MatrixRTC media bridge control channel is unavailable");
    }
    this.#control.write(`${JSON.stringify(message)}\n`);
  }

  sendKey(key: MatrixRtcMediaKey): void {
    this.sendControl({ type: "key", ...wireKey(key) });
  }

  onFatal(handler: () => void): void {
    this.#fatalHandlers.add(handler);
    if (this.#fatal) {
      handler();
    }
  }

  startInput(onAudio: (audio: Buffer) => void): void {
    if (this.#inputStarted) {
      throw new Error("MatrixRTC media input already started");
    }
    this.#inputStarted = true;
    this.#child.stdout.on("data", (chunk: Buffer) => {
      onAudio(Buffer.from(chunk));
    });
    this.#child.stdout.resume();
  }

  startVideoInput(onFrame: (frame: MatrixRtcVideoFrame) => void): void {
    if (!this.#videoSocket || this.#videoOptions?.enabled !== true) {
      return;
    }
    if (this.#videoStarted) {
      throw new Error("MatrixRTC video input already started");
    }
    this.#videoStarted = true;
    this.#videoTask = consumeMatrixRtcVideo({
      source: this.#videoSocket,
      options: this.#videoOptions,
      isCurrent: () => !this.#stopping && !this.#stopped && !this.#fatal,
      onFrame,
    }).catch(() => {
      if (!this.#stopping && !this.#stopped) {
        this.#markFatal();
      }
    });
  }

  audioOutputSignal(): AbortSignal {
    return this.#audioOutput.signal;
  }

  async setAudioOutputAvailable(available: boolean): Promise<void> {
    if (available && this.#audioOutput.signal.aborted) {
      this.#audioOutput = new AbortController();
    } else if (!available && !this.#audioOutput.signal.aborted) {
      this.#audioOutput.abort();
      await this.clearOutput();
    }
    await this.#clearTail;
  }

  async writeOutput(audio: Buffer): Promise<void> {
    const availability = this.#audioOutput.signal;
    if (this.#fatal || this.#stopping || this.#stopped || !this.#child.stdin.writable) {
      throw new Error("MatrixRTC media output is unavailable");
    }
    if (audio.byteLength % 2) {
      throw new Error("MatrixRTC media output must contain complete PCM16 samples");
    }
    await this.#clearTail;
    const generation = this.#outputGeneration;
    for (let offset = 0; offset < audio.byteLength; offset += OUTPUT_PCM_FRAME_BYTES) {
      if (
        availability.aborted ||
        generation !== this.#outputGeneration ||
        this.#fatal ||
        this.#stopping ||
        this.#stopped
      ) {
        return;
      }
      const payload = audio.subarray(
        offset,
        Math.min(offset + OUTPUT_PCM_FRAME_BYTES, audio.length),
      );
      const frame = encodeMatrixRtcOutputFrame(generation, payload);
      if (!this.#child.stdin.write(frame)) {
        await new Promise<void>((resolve, reject) => {
          const settle = (error?: Error) => {
            this.#child.stdin.off("drain", onDrain);
            this.#outputWaiters.delete(settle);
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          };
          const onDrain = () => settle();
          if (this.#fatal) {
            settle(new Error("MatrixRTC native media bridge failed"));
            return;
          }
          if (this.#stopping || this.#stopped) {
            settle();
            return;
          }
          this.#outputWaiters.add(settle);
          this.#child.stdin.once("drain", onDrain);
        });
      }
    }
  }

  async clearOutput(): Promise<void> {
    if (this.#fatal || this.#stopped) {
      return;
    }
    this.#outputGeneration += 1;
    const generation = this.#outputGeneration;
    const clear = this.#clearTail.then(async () => {
      if (this.#fatal || this.#stopped) {
        return;
      }
      this.sendControl({ type: "clear_output", generation });
      const event = await this.waitForControlEvent("output_cleared");
      if (event.type !== "output_cleared" || event.generation !== generation) {
        throw new Error("MatrixRTC media bridge acknowledged the wrong output generation");
      }
    });
    this.#clearTail = clear;
    try {
      await clear;
    } catch (error) {
      this.#markFatal();
      throw error;
    }
  }

  async setOutputGate(gate: MatrixOutputGate): Promise<void> {
    if (this.#fatal || this.#stopped) {
      return;
    }
    const change = this.#gateTail.then(async () => {
      if (this.#fatal || this.#stopped) {
        return;
      }
      this.sendControl({ type: "set_output_gate", gate });
      const event = await this.waitForControlEvent("output_gate_set");
      if (event.type !== "output_gate_set" || event.gate !== gate) {
        throw new Error("MatrixRTC media bridge acknowledged the wrong output gate");
      }
    });
    this.#gateTail = change;
    try {
      await change;
    } catch (error) {
      this.#markFatal();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.#stopped) {
      return;
    }
    this.#stopping = true;
    this.#outputGeneration += 1;
    for (const settle of this.#outputWaiters) {
      settle();
    }
    try {
      if (!this.#fatal && !this.#control.destroyed) {
        this.sendControl({ type: "stop" });
      }
      this.#child.stdin.end();
      if (!(await waitForExit(this.#child, STOP_TIMEOUT_MS))) {
        this.#child.kill("SIGTERM");
        if (!(await waitForExit(this.#child, STOP_TIMEOUT_MS))) {
          this.#child.kill("SIGKILL");
          await waitForExit(this.#child, 1_000);
        }
      }
    } finally {
      this.#videoSocket?.destroy();
      this.#stopped = true;
      this.#stopping = false;
    }
  }

  async dispose(): Promise<void> {
    this.#videoSocket?.destroy();
    await this.#videoTask;
    this.#control.destroy();
    await rm(this.#tempDir, { recursive: true, force: true });
  }
}

export async function createMatrixRtcMediaTransport(params: {
  command: string;
  url: string;
  token: string;
  allowedRemoteIdentities: readonly string[];
  initialKeys: MatrixRtcMediaKey[];
  requireRemoteAudioReady?: boolean;
  videoOutput?: {
    mode: "follow-camera";
    port: number;
    model: string;
    allowAvatarRequests?: boolean;
  };
  video?: MatrixRtcVideoOptions;
}): Promise<NativeMatrixRtcAudioTransport> {
  await validateMediaBridgeCommand(params.command);
  const video =
    params.video?.enabled === true ? resolveMatrixRtcVideoLimits(params.video) : undefined;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-matrix-rtc-"));
  await chmod(tempDir, 0o700);
  const socketPath = path.join(tempDir, `${randomUUID().slice(0, 12)}.sock`);
  const videoSocketPath = video ? path.join(tempDir, "video.sock") : undefined;
  const startup = new AbortController();
  const onChildError = () => startup.abort(new Error("MatrixRTC media bridge failed to start"));
  let child: ChildProcessWithoutNullStreams | undefined;
  let control: net.Socket | undefined;
  let videoSocket: net.Socket | undefined;
  let transport: NativeMatrixRtcAudioTransport | undefined;
  try {
    child = spawn(
      params.command,
      [
        "--control-socket",
        socketPath,
        ...(videoSocketPath ? ["--video-socket", videoSocketPath] : []),
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    // Spawn errors are asynchronous and can arrive before the socket exists.
    // Transfer error ownership only once the transport has installed its listener.
    child.on("error", onChildError);
    child.stdout.pause();
    control = await connectControlSocket(socketPath, child, startup.signal);
    if (videoSocketPath) {
      videoSocket = await connectControlSocket(videoSocketPath, child, startup.signal);
      videoSocket.pause();
    }
    startup.signal.throwIfAborted();
    transport = new NativeMatrixRtcAudioTransport({
      child,
      control,
      tempDir,
      ...(videoSocket ? { videoSocket, video: params.video } : {}),
    });
    child.off("error", onChildError);
    const ready = await transport.waitForControlEvent("ready");
    if (ready.type !== "ready" || !ready.output_gate) {
      throw new Error("MatrixRTC media bridge does not support reversible output gating");
    }
    if (params.requireRemoteAudioReady && ready.remote_audio_ready !== true) {
      throw new Error("MatrixRTC media bridge does not report remote audio readiness");
    }
    if (video && ready.type === "ready" && ready.video_frames !== true) {
      throw new Error("MatrixRTC media bridge does not support video frame input");
    }
    transport.sendControl({
      type: "start",
      url: params.url,
      token: params.token,
      encrypted: true,
      allowed_remote_identities: params.allowedRemoteIdentities,
      ...(ready.video_output === true && params.videoOutput
        ? {
            video_output: {
              port: params.videoOutput.port,
              model: params.videoOutput.model,
              ...(ready.viewport_v1
                ? { allow_avatar_requests: params.videoOutput.allowAvatarRequests === true }
                : {}),
            },
          }
        : {}),
      initial_keys: params.initialKeys.map(wireKey),
      ...(video
        ? {
            video: {
              interval_ms: video.intervalMs,
              max_dimension: video.maxSourceDimension,
              max_bytes: video.maxSourceBytes,
            },
          }
        : {}),
    });
    await transport.waitForControlEvent("connected");
    if (ready.video_output === true && params.videoOutput) {
      transport.enableVideoOutput();
      transport.viewportSupported = ready.viewport_v1 === true;
    }
    return transport;
  } catch (error) {
    try {
      if (transport) {
        await transport.stop();
      } else if (child?.pid !== undefined) {
        child.kill("SIGTERM");
        await waitForExit(child, 1_000);
      }
    } finally {
      if (transport) {
        await transport.dispose();
      } else {
        control?.destroy();
        videoSocket?.destroy();
        await rm(tempDir, { recursive: true, force: true });
      }
    }
    throw error;
  }
}
