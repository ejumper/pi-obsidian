// Test-only re-exports for unit regression harnesses (built to dist/test-bundle.cjs).
// Keeps src/main.ts clean so only PiPlugin and BUILD_ID ship in dist/main.js.

export {
  decideBanner,
  recoverAnnounced,
  stripVoiceBlocks,
  parseVoiceBlock,
  stripMessageVoiceBlocks,
} from "../src/views/voice/banner-state";
export type { VoiceMode, BannerAction } from "../src/views/voice/banner-state";
export { reduceVoiceUi, voicePhase, initialVoiceUi } from "../src/views/voice/gesture-state";
export type { VoiceUi, VoiceEvent, VoiceAction, VoiceGlowPhase } from "../src/views/voice/gesture-state";
export { reduceSlot, slotView, initialSlotState } from "../src/views/voice/slot-state";
export type { SlotState, SlotEvent, SlotView } from "../src/views/voice/slot-state";
export { chunkCutAction, VoiceRecorder } from "../src/views/voice/stt";
export { replyTextMatches } from "../src/views/voice/voice-controller";
export { createUnitsCache, computeTranscriptUnits } from "../src/views/message-display";
export { parsePromptFile, wrapVoiceBlock, loadVoicePrompts } from "../src/views/voice/prompts";
export { currentActivity, toolActivity } from "../src/views/voice/activity";
export { ChunkCursor, chunkTextCuts, findChunk0End } from "../src/views/voice/speech-chunker";
export type { SpeechChunk } from "../src/views/voice/speech-chunker";
