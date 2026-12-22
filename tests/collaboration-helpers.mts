import type * as Y from 'yjs';

// Headless clients replace only the differing span, preserving CRDT identities
// elsewhere, as the Monaco binding does with model change ranges.
export function editText(text: Y.Text, next: string, origin: unknown) {
  const previous = text.toString();
  let start = 0, end = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  while (end < previous.length - start && end < next.length - start && previous[previous.length - end - 1] === next[next.length - end - 1]) end++;
  if (start && /[\uD800-\uDBFF]/.test(previous[start - 1])) start--;
  if (end && /[\uDC00-\uDFFF]/.test(previous[previous.length - end])) end--;
  text.doc!.transact(() => {
    text.delete(start, previous.length - start - end);
    text.insert(start, next.slice(start, next.length - end));
  }, origin);
}
