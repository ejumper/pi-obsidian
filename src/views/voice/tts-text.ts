/**
 * Text prep for TTS: strip markdown/code down to speakable plain text.
 * Browser-safe (no Node APIs). Chunk cutting lives in ./speech-chunker.ts.
 */

const CODE_BLOCK_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`([^`]+)`/g;
const HEADER_RE = /^#{1,6}\s+/gm;
const BOLD_ITALIC_RE = /(\*\*\*|\*\*|\*|___|__|_)([^*_]+)\1/g;
const STRIKETHROUGH_RE = /~~([^~]+)~~/g;
const LINK_RE = /\[([^\]]*)\]\([^)]*\)/g;
const BLOCKQUOTE_RE = /^>\s?/gm;
const LIST_MARKER_RE = /^\s*([-*+]|\d+\.)\s+/gm;
const HR_RE = /^[-*_]{3,}\s*$/gm;

/** Strip markdown/code formatting down to plain speakable text. */
export function sanitizeForSpeech(markdown: string): string {
  return markdown
    .replace(CODE_BLOCK_RE, " Skipping over the code block. ")
    .replace(INLINE_CODE_RE, "$1")
    .replace(HEADER_RE, "")
    .replace(LINK_RE, "$1")
    .replace(BOLD_ITALIC_RE, "$2")
    .replace(STRIKETHROUGH_RE, "$1")
    .replace(BLOCKQUOTE_RE, "")
    .replace(LIST_MARKER_RE, "")
    .replace(HR_RE, "")
    .replace(/\n{2,}/g, "\n\n")
    .trim();
}
