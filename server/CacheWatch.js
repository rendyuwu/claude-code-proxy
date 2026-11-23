const crypto = require('crypto');
const Logger = require('./Logger');
const Telegram = require('./Telegram');
const Usage = require('./Usage');
const wib = require('./wib');
const { conversationSeed } = require('./cloaking');

// A chat that has not been seen for a day is over as far as cache diagnostics
// go; keeping it forever would only make an old break look current.
const TRACK_TTL_MS = 24 * 60 * 60 * 1000;

// The map is per process and small; this is the ceiling that keeps a client
// inventing a new chat id per request from growing it without bound.
const MAX_TRACKED_CHATS = 1000;

const MAX_ID_LENGTH = 64;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const finiteNumber = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};

const headerId = (headers, name) => {
  const raw = headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  return (value.trim().slice(0, MAX_ID_LENGTH) || null);
};

// metadata.user_id is stamped by the proxy itself as JSON, but a client may
// send one too; either shape is acceptable as long as it names a session.
const sessionId = (body) => {
  let userId = body?.metadata?.user_id;
  if (typeof userId === 'string') {
    try {
      userId = JSON.parse(userId);
    } catch (error) {
      return null;
    }
  }
  const value = userId?.session_id;
  if (typeof value !== 'string') return null;
  return (value.trim().slice(0, MAX_ID_LENGTH) || null);
};

/**
 * Who the conversation belongs to. No front end in use sends a chat id, so the
 * opening message is hashed: it is the one part of a growing conversation that
 * does not change between turns. Headers and metadata win when a client does
 * supply them.
 */
const chatIdFor = (headers, body) => {
  const explicit = headerId(headers, 'x-chat-id')
    || headerId(headers, 'x-conversation-id')
    || headerId(headers, 'x-session-id')
    || sessionId(body);
  if (explicit) return explicit;

  const first = Array.isArray(body?.messages) ? body.messages[0] : null;
  const seedSource = first !== undefined && first !== null
    ? JSON.stringify(first)
    : conversationSeed(body);
  return `seed:${sha256(seedSource).slice(0, 12)}`;
};

const labelFor = (kind) => (kind === 'miss' ? 'belum ada cache hit' : 'chat baru');

// What actually changed between the cached prefix and the current request. Only
// the parts that make up conversationSeed are hashed, because those are the
// parts Anthropic caches; naming the wrong one would send you editing a prompt
// that was never the problem.
//
// Hashes, not the values themselves: a system prompt can be a hundred
// kilobytes, and retaining 1000 of them to answer one diagnostic question would
// cost more than the feature is worth.
const seedParts = (body) => {
  const first = Array.isArray(body?.messages) ? body.messages[0] : null;
  const hash = (value) => (value === null || value === undefined ? '' : sha256(JSON.stringify(value)));
  return [hash(body?.model), hash(body?.system), hash(first ?? null)];
};

const PREFIX_PART_NAMES = ['model', 'system', 'pesan pertama'];

const prefixDiff = (previousParts, currentParts) => {
  if (!Array.isArray(previousParts) || !Array.isArray(currentParts)) return [];
  return PREFIX_PART_NAMES.filter((name, index) => previousParts[index] !== currentParts[index]);
};

// Token counts are the diagnostic: 14251 and 14301 mean different things, so
// they are grouped rather than rounded to "14.3k".
const count = (value) => {
  if (value === null || value === undefined) return '?';
  const number = Number(value);
  if (!Number.isFinite(number)) return '?';
  return String(number).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
};

/**
 * One message per event, in the same shape as the limit alerts: a headline that
 * says what happened, then the account it happened to. The account is the whole
 * point — a break on the wrong account is a different problem — and the fields
 * that do not help diagnose a cache miss (output length, a zero read repeated
 * three times) are left out.
 */
const describe = ({
  kind, chatId, model, account, requestNumber,
  input, cacheWrite, previousCacheRead, changedParts, idleMs, at
}) => {
  const reason = changedParts.length ? ` (${changedParts.join(', ')} berubah)` : '';
  const headline = kind === 'break'
    ? `⚠ CACHE BREAK${reason}`
    : `Cache read 0: ${labelFor(kind)}`;
  const lines = [
    headline,
    account ? Usage.accountTitle(account, account.active === true) : 'Akun: tidak diketahui',
    `Model: ${model}`,
    `Token: input ${count(input)} · cache write ${count(cacheWrite)}`
  ];
  if (kind === 'break' && previousCacheRead > 0) {
    lines[3] += ` · sebelumnya ${count(previousCacheRead)}`;
  }
  // A break with no prefix change is usually just a gap longer than the cache
  // TTL (5m by default), which is the one thing the reader can act on.
  // Below a minute the gap cannot explain an expired TTL, so it is left out.
  if (kind === 'break' && changedParts.length === 0 && idleMs >= 60 * 1000) {
    lines.push(`Jeda: ${wib.formatRemaining(idleMs)} sejak request terakhir`);
  }
  lines.push(`Chat: ${chatId} (#${requestNumber})`);
  lines.push(wib.formatFull(at));
  return lines.join('\n');
};

/**
 * Classifies a successful response's cache usage per conversation and reports
 * a zero read. In memory only: a restart forgets which chats were warm, so the
 * next zero read is labelled new rather than a break.
 */
const CacheWatch = {
  // chat id -> { requests, lastCacheRead, prefixKey, parts, lastSeenAt }
  entries: new Map(),

  /**
   * @param {{headers?: Object, body?: Object|null, usage?: Object|null,
   *   account?: Object|null, at?: number}} input
   * @returns {{kind: string, chatId: string, requestNumber: number,
   *   previousCacheRead: number|null, prefixChanged: boolean}|null}
   */
  observe({ headers = {}, body = null, usage = null, account = null, at = Date.now() } = {}) {
    try {
      if (!usage || typeof usage !== 'object') return null;
      // An upstream that does not report cache usage at all must not look like
      // a cache miss.
      if (!('cache_read_input_tokens' in usage)
        && !('cache_creation_input_tokens' in usage)) return null;
      if (!body) return null;

      const cacheRead = finiteNumber(usage.cache_read_input_tokens, 0);
      const cacheWrite = finiteNumber(usage.cache_creation_input_tokens, 0);
      const input = finiteNumber(usage.input_tokens, 0);
      const model = typeof body.model === 'string' ? body.model : 'unknown';

      const chatId = chatIdFor(headers, body);
      // A different model, system prompt or opening message is a different
      // cached prefix, whether or not it is the same chat.
      const prefixKey = sha256(conversationSeed(body));
      const parts = seedParts(body);

      const previous = this.entries.get(chatId);
      let kind = 'new';
      if (previous) {
        kind = previous.lastCacheRead > 0 || previous.prefixKey !== prefixKey ? 'break' : 'miss';
      }

      const requestNumber = (previous?.requests || 0) + 1;
      const previousCacheRead = previous?.lastCacheRead ?? null;
      const prefixChanged = Boolean(previous && previous.prefixKey !== prefixKey);
      const changedParts = prefixChanged ? prefixDiff(previous.parts, parts) : [];
      const idleMs = previous ? Math.max(0, at - previous.lastSeenAt) : null;

      // Deleted and re-inserted, not just overwritten: Map.set on an existing
      // key keeps its original position, so pruning would drop the busiest
      // chats first, right after updating them.
      this.entries.delete(chatId);
      this.entries.set(chatId, {
        requests: requestNumber,
        lastCacheRead: cacheRead,
        prefixKey,
        parts,
        lastSeenAt: at
      });
      this.prune(at);

      if (cacheRead === 0 && !Telegram.isModelSilenced(model)) {
        const text = describe({
          kind, chatId, model, account, requestNumber, input, cacheWrite,
          previousCacheRead, changedParts, idleMs, at
        });
        Telegram.send(text).catch(error =>
          Logger.warn(`Failed to send cache notification: ${error.message}`));
      }

      return { kind, chatId, requestNumber, previousCacheRead, prefixChanged };
    } catch (error) {
      // Diagnostics must never break the response path.
      Logger.warn(`Cache watch failed: ${error.message}`);
      return null;
    }
  },

  prune(at = Date.now()) {
    for (const [chatId, entry] of this.entries) {
      if (at - entry.lastSeenAt > TRACK_TTL_MS) this.entries.delete(chatId);
    }
    // Least recently seen first: an entry is re-inserted on every update, so
    // Map order is last-seen order.
    for (const chatId of this.entries.keys()) {
      if (this.entries.size <= MAX_TRACKED_CHATS) break;
      this.entries.delete(chatId);
    }
  },

  reset() {
    this.entries.clear();
  }
};

module.exports = CacheWatch;
