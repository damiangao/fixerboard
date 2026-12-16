// Pure chat state helpers shared by the browser UI and Node tests.
// Keeping cursor merging, read targets, mention parsing, and send retry keys
// here lets the UI behavior be tested without a browser DOM.

export const CHAT_INITIAL_PAGE_SIZE = 50;
export const CHAT_FORWARD_PAGE_SIZE = 100;
export const CHAT_OLDER_PAGE_SIZE = 50;
export const CHAT_NEAR_BOTTOM_PX = 80;

// Matches the server's mention grammar: names may contain dots, underscores,
// or hyphens, but a trailing period is sentence punctuation ("@bob.") rather
// than part of the name.
const MENTION_TOKEN_PATTERN = /@([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?)/g;

export function chatMemberPayload(member) {
  if (!member || (member.kind !== 'admin' && member.kind !== 'agent' && member.kind !== 'member')) {
    throw new TypeError('Chat member kind must be admin, member, or agent');
  }
  if (member.kind === 'admin') return { kind: 'admin' };
  if (member.kind === 'member') {
    if (typeof member.userId !== 'string' || member.userId.length === 0) {
      throw new TypeError('Member chat entries require a userId');
    }
    return { kind: 'member', userId: member.userId };
  }
  if (typeof member.agentId !== 'string' || member.agentId.length === 0) {
    throw new TypeError('Agent chat members require a registered agentId');
  }
  return { kind: 'agent', agentId: member.agentId };
}

export function chatMentionParts(body) {
  const text = body === undefined || body === null ? '' : String(body);
  const parts = [];
  let lastIndex = 0;
  for (const match of text.matchAll(MENTION_TOKEN_PATTERN)) {
    const start = match.index ?? 0;
    if (start > lastIndex) parts.push({ type: 'text', text: text.slice(lastIndex, start) });
    parts.push({ type: 'mention', text: match[0], name: (match[1] || '').toLowerCase() });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < text.length) parts.push({ type: 'text', text: text.slice(lastIndex) });
  return parts;
}

export function chatMentionPrefix(value, caret) {
  const text = String(value ?? '');
  const end = Number.isInteger(caret) ? caret : text.length;
  const before = text.slice(0, end);
  const match = /@([A-Za-z0-9._-]*)$/.exec(before);
  if (!match) return null;
  return (match[1] || '').replace(/\.+$/, '').toLowerCase();
}

export function chatIsNearBottom({ scrollTop = 0, scrollHeight = 0, clientHeight = 0 } = {}) {
  return Number(scrollHeight) - Number(scrollTop) - Number(clientHeight) < CHAT_NEAR_BOTTOM_PX;
}

export function chatPayload(body, taskId = '') {
  const payload = { body };
  if (taskId) payload.taskId = taskId;
  return payload;
}

export function chatPayloadSignature(payload) {
  return JSON.stringify([payload?.body ?? '', payload?.taskId ?? null]);
}

export function chatSendRequestState(sendKeys, conversationId, payload, makeKey) {
  const signature = chatPayloadSignature(payload);
  const existing = sendKeys[conversationId];
  if (existing && existing.signature === signature) return existing;
  const record = { key: makeKey(), signature };
  sendKeys[conversationId] = record;
  return record;
}

// A successful send clears the draft only when it still matches what was sent;
// edits typed while the request was in flight survive.
export function chatDraftAfterSend(currentDraft, submittedBody) {
  if (currentDraft === undefined || currentDraft === submittedBody) return undefined;
  return currentDraft;
}

function messageSeq(message) {
  const seq = Number(message?.seq);
  return Number.isInteger(seq) ? seq : 0;
}

function minSeq(messages) {
  if (messages.length === 0) return null;
  return messages.reduce((min, message) => Math.min(min, messageSeq(message)), Number.POSITIVE_INFINITY);
}

function maxSeq(messages) {
  if (messages.length === 0) return null;
  return messages.reduce((max, message) => Math.max(max, messageSeq(message)), 0);
}

function mergeMessages(existing, incoming) {
  const byId = new Map();
  for (const message of existing) {
    if (message && message.id) byId.set(message.id, message);
  }
  for (const message of incoming) {
    if (message && message.id) byId.set(message.id, message);
  }
  return [...byId.values()].sort((a, b) => messageSeq(a) - messageSeq(b));
}

// Merge a server history page into the active chat history.
// - initial: latest page (before=MAX); when messages were reset it replaces
//   state, but concurrent responses are merged without losing newer messages.
// - forward: after=<nextCursor>; never changes the oldest loaded cursor or
//   hasBefore, so a quiet poll cannot break "Load older".
// - older: before=<prevCursor>; only advances the oldest cursor backwards and
//   never changes the forward cursor.
export function mergeChatHistory(history, page, mode = 'forward') {
  const incoming = Array.isArray(page?.messages) ? page.messages : [];
  const prior = Array.isArray(history.messages) ? history.messages : [];
  const wasEmpty = prior.length === 0;
  const priorOldest = minSeq(prior);
  const pageOldest = minSeq(incoming);
  const pageNewest = maxSeq(incoming);

  if (mode === 'initial' && wasEmpty) {
    history.messages = mergeMessages([], incoming);
    history.prevCursor = Number(page?.prevCursor ?? pageOldest ?? 0);
    history.nextCursor = Number(page?.nextCursor ?? pageNewest ?? 0);
    history.hasBefore = Boolean(page?.hasBefore);
    history.hasMore = Boolean(page?.hasMore);
    history.loaded = true;
    return history;
  }

  if (mode === 'older') {
    history.messages = mergeMessages(prior, incoming);
    if (incoming.length === 0) {
      history.hasBefore = false;
      return history;
    }
    const nextPrev = Number(page?.prevCursor ?? pageOldest ?? history.prevCursor ?? 0);
    if (wasEmpty || (priorOldest !== null && pageOldest !== null && pageOldest < priorOldest)) {
      history.prevCursor = nextPrev;
      history.hasBefore = Boolean(page?.hasBefore);
    } else if (pageOldest !== null && pageOldest === priorOldest) {
      history.hasBefore = Boolean(page?.hasBefore);
    }
    if (wasEmpty) {
      history.nextCursor = Math.max(Number(history.nextCursor ?? 0), pageNewest ?? 0);
      history.loaded = true;
    }
    return history;
  }

  // forward, or initial merged into concurrently populated history
  history.messages = mergeMessages(prior, incoming);
  if (wasEmpty) {
    history.prevCursor = Number(page?.prevCursor ?? pageOldest ?? 0);
    history.hasBefore = Boolean(page?.hasBefore);
    history.loaded = true;
  } else if (mode === 'initial' && pageOldest !== null && priorOldest !== null && pageOldest < priorOldest) {
    history.prevCursor = Number(page?.prevCursor ?? pageOldest);
    history.hasBefore = Boolean(page?.hasBefore);
  }
  const mergedNewest = maxSeq(history.messages);
  history.nextCursor = Math.max(
    Number(history.nextCursor ?? 0),
    Number(page?.nextCursor ?? 0),
    pageNewest ?? 0,
    mergedNewest ?? 0,
  );
  history.hasMore = Boolean(page?.hasMore);
  return history;
}

// Advance read state only through contiguous history that the user is
// actually viewing at the bottom. A latest-page fetch that skipped older
// unseen messages (oldest > lastRead + 1) returns null; the UI offers an
// explicit mark-read action for that backlog.
export function chatAutoReadSeq({ messages, lastReadSeq = 0, atBottom = true } = {}) {
  if (!atBottom) return null;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const oldest = minSeq(messages);
  const newest = maxSeq(messages);
  if (oldest === null || newest === null) return null;
  const read = Number(lastReadSeq) || 0;
  if (oldest > read + 1) return null;
  if (newest <= read) return null;
  return newest;
}

// Fetch forward pages after a cursor until throughSeq is covered (or every
// remaining page when throughSeq is omitted), so a send or reopen never
// advances nextCursor/read state past an intervening participant's message.
// Stops on an empty page, no progress, or the end of history.
export async function fetchChatHistoryThrough(fetchPage, { afterSeq = 0, throughSeq, limit = CHAT_FORWARD_PAGE_SIZE } = {}) {
  const messages = [];
  const target = Number(throughSeq);
  let cursor = Number(afterSeq) || 0;
  let hasMore = false;
  for (;;) {
    const page = await fetchPage(cursor, limit);
    const incoming = Array.isArray(page?.messages) ? page.messages : [];
    messages.push(...incoming);
    hasMore = Boolean(page?.hasMore);
    const pageNext = Number(page?.nextCursor ?? cursor);
    const pageMax = maxSeq(incoming);
    const nextCursor = Math.max(cursor, Number.isFinite(pageNext) ? pageNext : cursor, pageMax ?? 0);
    const progressed = nextCursor > cursor;
    cursor = nextCursor;
    if (incoming.length === 0) break;
    if (Number.isFinite(target) && cursor >= target) break;
    if (!hasMore) break;
    if (!progressed) break;
  }
  return { messages, nextCursor: cursor, hasMore };
}
