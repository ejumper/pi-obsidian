// Speak-context — the message Read button's audio backend contract.
// Provided per transcript root via TranscriptContext so concurrent tabs never
// clobber each other's controller.
//
// The implementation lives in the voice-mode TTS pipeline (VoiceController):
// settings.ttsUrl + the same ChunkCursor chunking as voice mode — identical
// rhythm by construction. An explicit Read press interrupts whatever is
// speaking (voice speech included): user action wins.

export type SpeakPhase = "loading" | "playing" | "idle";

export type SpeakListener = (id: string | null, phase: SpeakPhase, error?: string) => void;

export interface SpeakController {
  /** Interrupt anything speaking and read this message's text. */
  speak(id: string, text: string): void;
  /** Stop the current read-aloud. */
  stop(): void;
  /** Pipeline observation: active message id, phase, optional error. */
  subscribe(fn: SpeakListener): () => void;
}
