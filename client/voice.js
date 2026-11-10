import { h } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import htm from "htm";
import { Icon } from "./ui.js";
import { unb64 } from "../shared/crypto.js";
const html = htm.bind(h);
export const MAX_VOICE_BYTES = 4 * 1024 * 1024;
const MAX_SECONDS = 120;
const mediaType = (type) => {
  const base = typeof type === "string" ? type.split(";")[0].toLowerCase() : "";
  return ["audio/webm", "audio/ogg", "audio/mp4"].includes(base) ? base : null;
};
const clock = (seconds) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

export function VoiceRecorder({ room, epoch, disabled, onChange, onError }) {
  const [status, setStatus] = useState("idle"),
    [seconds, setSeconds] = useState(0),
    [preview, setPreview] = useState("");
  const session = useRef({ generation: 0 }),
    callbacks = useRef();
  callbacks.current = { onChange, onError };
  function release() {
    const current = session.current;
    current.generation++;
    clearInterval(current.timer);
    if (current.recorder) {
      current.recorder.ondataavailable = null;
      current.recorder.onstop = null;
      current.recorder.onerror = null;
      if (current.recorder.state !== "inactive") current.recorder.stop();
    }
    current.stream?.getTracks().forEach((track) => track.stop());
    if (current.url) URL.revokeObjectURL(current.url);
    current.recorder = null;
    current.stream = null;
    current.url = null;
  }
  useLayoutEffect(() => () => release(), []);
  function publish(stage, data = {}) {
    setStatus(stage);
    callbacks.current.onChange(
      stage === "idle" ? null : { room, epoch, stage, ...data },
    );
  }
  function discard() {
    release();
    setPreview("");
    setSeconds(0);
    publish("idle");
  }
  function fail(message) {
    discard();
    callbacks.current.onError(message);
  }
  function stop() {
    const current = session.current;
    if (current.recorder?.state !== "recording") return;
    clearInterval(current.timer);
    publish("stopping");
    current.recorder.stop();
    current.stream?.getTracks().forEach((track) => track.stop());
  }
  async function start() {
    if (disabled || status !== "idle") return;
    if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) {
      callbacks.current.onError(
        "Voice recording is not supported here. Use a browser with microphone recording over HTTPS.",
      );
      return;
    }
    const current = session.current,
      generation = ++current.generation;
    publish("requesting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current.generation !== generation) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      current.stream = stream;
      const mimeType = [
        "audio/webm;codecs=opus",
        "audio/ogg;codecs=opus",
        "audio/mp4",
      ].find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: 64000,
      });
      current.recorder = recorder;
      const chunks = [];
      let bytes = 0;
      const started = performance.now();
      recorder.ondataavailable = (event) => {
        if (current.generation !== generation || !event.data.size) return;
        bytes += event.data.size;
        if (bytes > MAX_VOICE_BYTES) {
          fail("Maximum voice message size: 4 MiB. Record a shorter message.");
          return;
        }
        chunks.push(event.data);
      };
      recorder.onerror = () =>
        fail("Recording failed. Check your microphone and try again.");
      recorder.onstop = () => {
        if (current.generation !== generation) return;
        clearInterval(current.timer);
        stream.getTracks().forEach((track) => track.stop());
        const mime = mediaType(recorder.mimeType || chunks[0]?.type);
        if (!bytes || !mime) {
          fail("No supported audio was captured. Please record again.");
          return;
        }
        const blob = new Blob(chunks, { type: mime });
        current.url = URL.createObjectURL(blob);
        const duration = Math.min(
          MAX_SECONDS,
          (performance.now() - started) / 1000,
        );
        setSeconds(duration);
        setPreview(current.url);
        publish("ready", { blob, mime, duration });
      };
      recorder.start(250);
      setSeconds(0);
      publish("recording");
      current.timer = setInterval(() => {
        const elapsed = (performance.now() - started) / 1000;
        setSeconds(elapsed);
        if (elapsed >= MAX_SECONDS) stop();
      }, 250);
    } catch (error) {
      if (current.generation !== generation) return;
      fail(
        error.name === "NotAllowedError"
          ? "Microphone access was denied. Allow microphone access in your browser to record a voice message."
          : "Unable to use the microphone. Check that it is connected and available.",
      );
    }
  }
  if (status === "idle")
    return html`<button
      type="button"
      class="voice-record icon-button"
      aria-label="Record voice message"
      title="Record voice message"
      disabled=${disabled}
      onClick=${start}
    >
      <${Icon} name="mic" />
    </button>`;
  return html`<div class="voice-draft" aria-label="Voice message draft">
    ${status === "ready" ? html`<audio controls preload="metadata" src=${preview} aria-label="Voice message preview" />` : html`<span class="voice-recording" role="status">${status === "requesting" ? "Allow microphone access…" : status === "stopping" ? "Preparing preview…" : "Recording · " + clock(seconds)}</span>`}
    ${status === "recording" && html`<button type="button" class="icon-button" aria-label="Stop recording" title="Stop and preview" onClick=${stop}><${Icon} name="stop" /></button>`}
    <button
      type="button"
      class="icon-button voice-delete"
      aria-label="Delete voice recording"
      title="Delete and record again"
      disabled=${disabled}
      onClick=${discard}
    >
      <${Icon} name="trash" />
    </button>
  </div>`;
}

export function VoiceMessage({ data, mime }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    setUrl("");
    if (
      !mediaType(mime) ||
      typeof data !== "string" ||
      data.length > Math.ceil(MAX_VOICE_BYTES / 3) * 4
    )
      return;
    let source;
    try {
      const bytes = unb64(data);
      if (!bytes.length || bytes.length > MAX_VOICE_BYTES) return;
      source = URL.createObjectURL(
        new Blob([bytes], { type: mediaType(mime) }),
      );
      setUrl(source);
    } catch {}
    return () => {
      if (source) URL.revokeObjectURL(source);
    };
  }, [data, mime]);
  return url
    ? html`<audio
        class="voice-message"
        aria-label="Voice message"
        controls
        preload="none"
        src=${url}
      />`
    : html`<p>Unsupported voice message</p>`;
}
