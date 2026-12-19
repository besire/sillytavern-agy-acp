// Ordered system messages from the final HTTP request. No table keys or macro expansion are inferred.
export const MAX_DELTA_TOTAL_CHARS = 20000;

function equal(a, b) {
  return a.position === b.position && a.text === b.text;
}

// Return null on deletion, replacement or movement. A paragraph boundary is
// required inside a segment: extending "7" to "78" is a replacement.
function appendedText(previous, current) {
  if (previous.length > current.length) return null;
  const extra = [];
  for (let i = 0; i < previous.length; i++) {
    const old = previous[i];
    const next = current[i];
    if (equal(old, next)) continue;
    if (i !== previous.length - 1 || old.position !== next.position || !next.text.startsWith(old.text)) return null;
    const suffix = next.text.slice(old.text.length);
    const boundary = /^(?:\r?\n){2}/.exec(suffix);
    if (!boundary || !suffix.slice(boundary[0].length).trim()) return null;
    extra.push(suffix.slice(boundary[0].length));
  }
  for (let i = previous.length; i < current.length; i++) extra.push(current[i].text);
  return extra.join('\n');
}

// This estimate only gates the consecutive-large-update exception. Even if
// every paragraph is familiar, a deletion/reorder still requires replacement.
function largeReplacement(previous, current) {
  if (current.reduce((n, item) => n + item.text.length, 0) <= MAX_DELTA_TOTAL_CHARS) return false;
  function* paragraphs(list) {
    for (const item of list) yield* item.text.split(/\r?\n\r?\n/);
  }
  const old = new Set(paragraphs(previous));
  let added = 0;
  for (const text of paragraphs(current)) {
    if (!old.has(text)) added += text.length;
    if (added > MAX_DELTA_TOTAL_CHARS) return true;
  }
  return false;
}

function batch(target, payload, action) {
  let end = Math.min(MAX_DELTA_TOTAL_CHARS, payload.length);
  if (end < payload.length) {
    const head = payload.slice(0, end);
    // Keep the separator with the preceding block so concatenating chunks is lossless.
    const paragraph = Math.max(head.lastIndexOf('\n\n') + 2, head.lastIndexOf('\r\n\r\n') + 4);
    if (paragraph >= end / 2) end = paragraph;
    else if (head.lastIndexOf('\n') >= end / 2) end = head.lastIndexOf('\n') + 1;
    else if (/[\uD800-\uDBFF\r]/.test(head.at(-1))) end--;
  }
  const text = payload.slice(0, end);
  const remaining = payload.slice(end);
  return {
    action, text, count: text ? text.split(/\r?\n\r?\n/).filter(Boolean).length || 1 : 0,
    rawTotalChars: payload.length, deferredChars: remaining.length,
    pending: remaining ? { target, remaining } : null,
  };
}

// Read-only planning. A partial batch is not a delivered snapshot; keep only
// its target and unsent suffix until a successful prompt drains the last part.
export function planSystemSync(entry, current) {
  const pending = entry.pendingWorldbook;
  if (pending) {
    if (current.length !== pending.target.length || !current.every((item, i) => equal(item, pending.target[i]))) {
      return { shouldRebuild: true, action: 'superseded' };
    }
    return batch(current, pending.remaining, 'continue');
  }

  const append = appendedText(entry.systemSnapshot, current);
  if (append === '') return { action: 'unchanged' };
  const replacing = append === null;
  const large = replacing
    ? largeReplacement(entry.systemSnapshot, current)
    : append.length > MAX_DELTA_TOTAL_CHARS;
  if (large && entry.justRebuiltForLargeWorldbook) {
    // W06: avoid a rebuild loop. Explicitly supersede the old settings before
    // the first replacement batch. Continue only for an identical final request.
    return batch(current, replacing ? current.map(s => s.text).join('\n') : append,
      replacing ? 'replace-batch' : 'append');
  }
  if (large || replacing) return { shouldRebuild: true, action: 'replace', large };
  return batch(current, append, 'append');
}
