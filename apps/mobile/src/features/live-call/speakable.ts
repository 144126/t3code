const FENCE = /^\s*(`{3,}|~{3,})/;
const SENTENCE = /[.!?…]["'”’)\]]*(?=\s)/g;
/** A first clause this long is said while its sentence is still being written. */
const FIRST_CLAUSE = /^.{24,}?[,;:—–](?=\s)/;

/**
 * The part of a reply that is ready to be said while the rest is still arriving: whole sentences,
 * list items and headings from `from` on. Code and tables are left out. `next` is where to go on.
 */
export function speakable(markdown: string, from: number, done: boolean, first: boolean) {
  const pieces: string[] = [];
  let at = from;
  while (at < markdown.length) {
    const newline = markdown.indexOf("\n", at);
    const end = newline === -1 ? markdown.length : newline + 1;
    const line = markdown.slice(at, end);
    const whole = newline !== -1 || done;
    const fence = FENCE.exec(line)?.[1];
    if (fence) {
      const close = new RegExp(`\\n[ \\t]*${fence}[ \\t]*(?:\\n|$)`).exec(markdown.slice(end - 1));
      if (!close && !done) break;
      at = close ? end - 1 + close.index + close[0].length : markdown.length;
      continue;
    }
    // One or two backticks can still become a code block, and a bar a table.
    if (!whole && /^\s*[`~|]{0,2}$/.test(line)) break;
    if (/^\s*\|/.test(line)) {
      if (!whole) break;
      at = end;
      continue;
    }
    if (whole) {
      if (line.trim()) pieces.push(line);
      at = end;
      continue;
    }
    const sentence = [...line.matchAll(SENTENCE)].at(-1);
    const length = sentence
      ? sentence.index + sentence[0].length
      : first && pieces.length === 0
        ? (FIRST_CLAUSE.exec(line)?.[0].length ?? 0)
        : 0;
    if (length > 0) pieces.push(line.slice(0, length));
    at += length;
    break;
  }
  return {
    markdown: pieces.join(pieces.every((piece) => piece.endsWith("\n")) ? "" : "\n"),
    next: at,
  };
}
