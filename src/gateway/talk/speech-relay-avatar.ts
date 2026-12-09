import { randomUUID } from "node:crypto";
import type { TalkOutputViewport } from "../../talk/speech/output-viewport.js";

/** Optional output for an admitted relay. Frames and acknowledgements have the same owner as audio. */
export function createRelayAvatar(
  config: { port: number; model: string },
  publish: (event: Record<string, unknown>) => void,
) {
  let latest: TalkOutputViewport | undefined;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ready = false;
  let idle: ReturnType<typeof setInterval> | undefined;
  let lastPcmAt = 0;
  let expression = "neutral";
  let sentExpression = "";
  let lastCue = -1;
  let supportedEmotions: string[] = [];
  let applied = 0;
  let lastVisible = -Infinity;
  let streamId = "";
  let submitted = 0;
  let received = 0;
  function detach() {
    const old = socket;
    socket = undefined;
    clearTimeout(timer);
    clearInterval(idle);
    ready = false;
    applied = 0;
    old?.close();
  }
  function open() {
    if (socket || !latest?.available) {
      return;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${config.port}/v1/video/stream`);
    socket = ws;
    streamId = randomUUID();
    lastCue = -1;
    sentExpression = "";
    supportedEmotions = [];
    submitted = received = 0;
    ws.binaryType = "arraybuffer";
    const fail = () => {
      if (socket === ws) {
        detach();
        publish({ type: "avatarUnavailable", generation: latest?.generation });
      }
    };
    timer = setTimeout(fail, 2500);
    ws.onopen = () => {
      if (socket === ws) {
        ws.send(JSON.stringify({ model: config.model, options: { frame_type: "image/jpeg" } }));
      }
    };
    ws.onmessage = ({ data }) => {
      if (socket !== ws || !latest?.available) {
        return;
      }
      try {
        if (typeof data === "string") {
          const msg = JSON.parse(data);
          if (
            !ready &&
            msg.viewport_v1 === true &&
            msg.frame_type === "image/jpeg" &&
            msg.fps === 25 &&
            msg.time_base?.[0] === 1 &&
            msg.time_base?.[1] === 24000
          ) {
            ready = true;
            supportedEmotions = Array.isArray(msg.emotions) ? msg.emotions : [];
            ws.send(JSON.stringify(latest));
            idle = setInterval(() => {
              if (applied !== latest?.generation || performance.now() - lastPcmAt < 40) {
                return;
              }
              write(Buffer.alloc((960 - (submitted % 960)) * 2));
            }, 40);
            idle.unref();
            return;
          }
          if (
            msg.type !== "viewport-ack-v1" ||
            !ready ||
            !msg.available ||
            !Number.isInteger(msg.generation) ||
            msg.generation > latest.generation
          ) {
            throw new Error("invalid renderer response");
          }
          if (msg.generation !== latest.generation) {
            return;
          }
          if (
            ![msg.width, msg.height].every((v) => Number.isInteger(v) && v >= 2 && v <= 16384) ||
            msg.sample !== received ||
            msg.status !== "applied"
          ) {
            throw new Error("invalid renderer dimensions or clock");
          }
          clearTimeout(timer);
          applied = msg.generation;
          publish({
            type: "avatarViewport",
            streamId,
            generation: applied,
            available: true,
            width: msg.width,
            height: msg.height,
            sample: msg.sample,
            sampleRate: 24000,
          });
          return;
        }
        const packet = Buffer.from(data as ArrayBuffer);
        if (
          packet.length < 12 ||
          packet.length > 256 * 1024 ||
          packet.readBigUInt64BE(0) !== BigInt(received) ||
          packet.readUInt16BE(8) !== 0xffd8
        ) {
          throw new Error("invalid renderer frame");
        }
        const sample = received;
        received += 960;
        if (applied === latest.generation) {
          publish({
            type: "avatarFrame",
            streamId,
            generation: applied,
            sample,
            mimeType: "image/jpeg",
            imageBase64: packet.subarray(8).toString("base64"),
          });
        }
      } catch {
        fail();
      }
    };
    ws.onclose = ws.onerror = fail;
  }
  function write(pcm: Buffer) {
    if (!ready || !socket || !latest?.available) {
      return;
    }
    if (submitted + pcm.length / 2 - received > 24000 || submitted + pcm.length / 2 > 60 * 24000) {
      detach();
      open();
      return;
    }
    if (
      submitted < 60 * 24000 &&
      submitted > lastCue &&
      expression !== sentExpression &&
      supportedEmotions.includes(expression)
    ) {
      socket.send(JSON.stringify({ sample: submitted, emotion: expression }));
      lastCue = submitted;
      sentExpression = expression;
    }
    socket.send(new Uint8Array(pcm));
    submitted += pcm.length / 2;
  }
  return {
    receive(request: TalkOutputViewport): "applied" | "stale" | "throttled" {
      if (latest && request.generation <= latest.generation) {
        return "stale";
      }
      if (request.available && performance.now() - lastVisible < 100) {
        return "throttled";
      }
      latest = request;
      if (!request.available) {
        detach();
        publish({ type: "avatarViewport", available: false, generation: request.generation });
      } else {
        lastVisible = performance.now();
        open();
        if (ready) {
          socket?.send(JSON.stringify(request));
        }
      }
      return "applied";
    },
    write(pcm: Buffer) {
      lastPcmAt = performance.now();
      write(pcm);
    },
    setExpression(value: string | undefined) {
      expression = value ?? "neutral";
    },
    clear() {
      const previous = socket;
      detach();
      if (previous && previous.readyState !== WebSocket.CLOSED) {
        previous.addEventListener("close", open, { once: true });
      } else {
        open();
      }
    },
    close() {
      latest = undefined;
      detach();
    },
  };
}
