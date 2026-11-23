const Telegram = require('./Telegram');
const CacheWatch = require('./CacheWatch');

const MODEL = 'claude-sonnet-5';

const body = (over = {}) => ({
  model: MODEL,
  system: 'be terse',
  messages: [{ role: 'user', content: 'hi' }],
  ...over
});

const usage = (over = {}) => ({
  input_tokens: 10,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 1000,
  output_tokens: 5,
  ...over
});

const texts = () => Telegram.send.mock.calls.map(([text]) => text);

beforeEach(() => {
  CacheWatch.reset();
  jest.spyOn(Telegram, 'send').mockResolvedValue(true);
  jest.spyOn(Telegram, 'isModelSilenced').mockReturnValue(false);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('CacheWatch.observe', () => {
  it('labels the first zero read of a chat new and reports it', () => {
    const info = CacheWatch.observe({ body: body(), usage: usage() });

    expect(info).toMatchObject({
      kind: 'new',
      requestNumber: 1,
      previousCacheRead: null,
      prefixChanged: false
    });

    const [text] = texts();
    expect(texts()).toHaveLength(1);
    expect(text).toContain('Cache read 0: chat baru');
    expect(text).toContain(`Model: ${MODEL}`);
    expect(text).toContain('Token: input 10 · cache write 1.000');
    expect(text).toContain('Chat: seed:');
    expect(text).toContain('(#1)');
    expect(text).toMatch(/\d{2} \w{3} \d{4}, \d{2}:\d{2}:\d{2} WIB/);
  });

  it('names the account the request was billed to', () => {
    CacheWatch.observe({
      body: body(),
      usage: usage(),
      account: { id: 'a1', label: 'budi@example.com', email: 'budi@example.com', active: true }
    });

    expect(texts()[0]).toContain('Akun: budi@example.com [aktif]');
  });

  it('says so when no account is known instead of omitting the line', () => {
    CacheWatch.observe({ body: body(), usage: usage() });

    expect(texts()[0]).toContain('Akun: tidak diketahui');
  });

  it('keeps the message short: no output count or repeated zero read', () => {
    CacheWatch.observe({ body: body(), usage: usage() });

    const [text] = texts();
    expect(text).not.toContain('output');
    expect(text).not.toContain('cache_read');
    expect(text.split('\n')).toHaveLength(6);
  });

  it('stays quiet on a cache hit, then calls the next zero read a break', () => {
    CacheWatch.observe({ body: body(), usage: usage() });

    const hit = CacheWatch.observe({ body: body(), usage: usage({ cache_read_input_tokens: 40000 }) });
    expect(hit.kind).toBe('miss');
    expect(texts()).toHaveLength(1);

    const broke = CacheWatch.observe({ body: body(), usage: usage() });

    expect(broke.kind).toBe('break');
    expect(broke.previousCacheRead).toBe(40000);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain('⚠ CACHE BREAK');
    expect(texts()[1]).toContain('sebelumnya 40.000');
  });

  it('calls a changed prompt prefix a break even with no earlier hit', () => {
    const headers = { 'x-chat-id': 'chat-1' };
    // A zero read first: the break below has to come from the prefix, not from
    // a remembered hit.
    CacheWatch.observe({ headers, body: body(), usage: usage() });

    const changed = CacheWatch.observe({ headers, body: body({ system: 'be verbose' }), usage: usage() });

    expect(changed.kind).toBe('break');
    expect(changed.prefixChanged).toBe(true);
    expect(changed.previousCacheRead).toBe(0);
    expect(texts()).toHaveLength(2);
    // Naming the part that changed is what makes the message actionable.
    expect(texts()[1]).toContain('⚠ CACHE BREAK (system berubah)');
  });

  it('calls a zero read with no hit yet a miss, not a break', () => {
    CacheWatch.observe({ body: body(), usage: usage() });
    const again = CacheWatch.observe({ body: body(), usage: usage() });

    expect(again.kind).toBe('miss');
    expect(texts()[1]).toContain('Cache read 0: belum ada cache hit');
  });

  it('prefers a client chat id header over the seeded opening message', () => {
    const info = CacheWatch.observe({
      headers: { 'x-chat-id': 'chat-9' },
      body: body(),
      usage: usage()
    });

    expect(info.chatId).toBe('chat-9');
    expect(CacheWatch.entries.has('chat-9')).toBe(true);
  });

  it('reads metadata.user_id as a conversation id in both shapes', () => {
    const asObject = CacheWatch.observe({
      body: body({ metadata: { user_id: { session_id: 'session-1' } } }),
      usage: usage()
    });
    expect(asObject.chatId).toBe('session-1');

    const asJson = CacheWatch.observe({
      body: body({ metadata: { user_id: JSON.stringify({ session_id: 'session-2' }) } }),
      usage: usage()
    });
    expect(asJson.chatId).toBe('session-2');
  });

  it('keeps one chat id while the conversation grows', () => {
    const first = CacheWatch.observe({ body: body(), usage: usage() });
    const second = CacheWatch.observe({
      body: body({
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' }
        ]
      }),
      usage: usage({ cache_read_input_tokens: 1200 })
    });

    expect(first.chatId).toMatch(/^seed:/);
    expect(second.chatId).toBe(first.chatId);
    expect(second.requestNumber).toBe(2);
    // The second turn was a hit, so only the opening one was reported.
    expect(texts()).toHaveLength(1);
  });

  it('does not blame the opening message when only the system changed', () => {
    const headers = { 'x-chat-id': 'chat-1' };
    const system = [{ type: 'text', text: 'be terse' }];
    CacheWatch.observe({ headers, body: body({ system }), usage: usage() });
    CacheWatch.observe({ headers, body: body({ system: [{ type: 'text', text: 'be verbose' }] }), usage: usage() });

    expect(texts()[1]).toContain('(system berubah)');
    expect(texts()[1]).not.toContain('pesan pertama');
  });

  it('names the model when only the model changed', () => {
    const headers = { 'x-chat-id': 'chat-1' };
    CacheWatch.observe({ headers, body: body(), usage: usage() });
    CacheWatch.observe({ headers, body: body({ model: 'claude-opus-4-6' }), usage: usage() });

    expect(texts()[1]).toContain('(model berubah)');
  });

  it('keeps the same chat entry over an identical rebuild of the body', () => {
    const headers = { 'x-chat-id': 'chat-1' };
    const at = Date.UTC(2026, 10, 23, 19, 0, 0);
    CacheWatch.observe({ headers, body: body(), usage: usage({ cache_read_input_tokens: 900 }), at });
    // A fresh object with identical content must not look like a prefix change.
    const again = CacheWatch.observe({ headers, body: body(), usage: usage(), at: at + 20 * 60000 });

    expect(again.kind).toBe('break');
    expect(again.prefixChanged).toBe(false);
    expect(texts()[0]).not.toContain('model berubah');
    expect(texts()[0]).not.toContain('pesan pertama berubah');
    expect(texts()[0]).toContain('Jeda: 20m sejak request terakhir');
  });

  it('reports an idle gap when a break has no prefix change to blame', () => {
    const at = Date.UTC(2026, 10, 23, 19, 0, 0);
    CacheWatch.observe({ body: body(), usage: usage(), at });
    CacheWatch.observe({ body: body(), usage: usage({ cache_read_input_tokens: 40000 }), at: at + 60000 });
    CacheWatch.observe({ body: body(), usage: usage(), at: at + 60000 + 20 * 60000 });

    expect(texts()[1]).toContain('Jeda: 20m sejak request terakhir');
  });

  it('does not blame an idle gap when the prefix itself changed', () => {
    const headers = { 'x-chat-id': 'chat-1' };
    CacheWatch.observe({ headers, body: body(), usage: usage() });
    CacheWatch.observe({ headers, body: body({ system: 'be verbose' }), usage: usage() });

    expect(texts()[1]).not.toContain('Jeda:');
  });

  it('groups large token counts instead of rounding them', () => {
    CacheWatch.observe({ body: body(), usage: usage({ cache_creation_input_tokens: 14251 }) });

    expect(texts()[0]).toContain('cache write 14.251');
  });

  it('ignores a response with no cache accounting at all', () => {
    expect(CacheWatch.observe({ body: body(), usage: { input_tokens: 10 } })).toBeNull();
    expect(CacheWatch.observe({ body: body(), usage: null })).toBeNull();
    expect(CacheWatch.observe({ usage: usage() })).toBeNull();

    expect(Telegram.send).not.toHaveBeenCalled();
    expect(CacheWatch.entries.size).toBe(0);
  });

  it('suppresses notifications for a silenced model while still tracking the chat', () => {
    Telegram.isModelSilenced.mockReturnValue(true);

    const first = CacheWatch.observe({
      body: body({ model: 'claude-haiku-5-5' }),
      usage: usage()
    });
    CacheWatch.observe({
      body: body({ model: 'claude-haiku-5-5' }),
      usage: usage({ cache_read_input_tokens: 40000 })
    });
    const broke = CacheWatch.observe({
      body: body({ model: 'claude-haiku-5-5' }),
      usage: usage()
    });

    expect(Telegram.send).not.toHaveBeenCalled();
    expect(first.kind).toBe('new');
    expect(broke.kind).toBe('break');
    expect(broke.requestNumber).toBe(3);
    expect(CacheWatch.entries.has(broke.chatId)).toBe(true);
  });

  it('evicts the least recently seen chat, not the busiest one', () => {
    const ids = [];
    for (let i = 0; i < 1000; i += 1) {
      ids.push(CacheWatch.observe({
        body: body({ messages: [{ role: 'user', content: `chat ${i}` }] }),
        usage: usage({ cache_read_input_tokens: 1000 })
      }).chatId);
    }

    // The first chat is used again, then one more chat overflows the map.
    const hot = CacheWatch.observe({
      body: body({ messages: [{ role: 'user', content: 'chat 0' }] }),
      usage: usage({ cache_read_input_tokens: 1000 })
    });
    CacheWatch.observe({
      body: body({ messages: [{ role: 'user', content: 'brand new chat' }] }),
      usage: usage({ cache_read_input_tokens: 1000 })
    });

    expect(hot.chatId).toBe(ids[0]);
    expect(CacheWatch.entries.size).toBe(1000);
    expect(CacheWatch.entries.has(ids[0])).toBe(true);
    expect(CacheWatch.entries.has(ids[1])).toBe(false);
  });
});
