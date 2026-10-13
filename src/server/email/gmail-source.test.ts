import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGmailInboxSource, createEngageEmailHandler, createMemoryEmailStore } from '@reactkits.dev/react-engage/email-server';
import type { EmailInboundMessage } from '../../email/types';

const mailbox = 'hello@example.app';
const token = 'test-only-google-token';
const request = new Request('https://example.app/api/engage');
const headers = [
  { name: 'To', value: `Support <${mailbox}>` }, { name: 'From', value: 'Customer <customer@example.com>' },
  { name: 'Subject', value: 'Import question' }, { name: 'Message-ID', value: '<gmail-message@example.com>' },
];
const full = { id: 'gmail123', threadId: 'thread123', internalDate: String(Date.parse('2026-10-01T00:00:00Z')),
  labelIds: ['INBOX', 'UNREAD'], payload: { mimeType: 'text/plain', headers,
    body: { data: Buffer.from('Can you help with imports?').toString('base64url') } } };
function source() { return createGmailInboxSource({ mailbox, getAccessToken: async () => token }); }
function mockGmail(items = [full], nextPageToken?: string) {
  const fetchMock = vi.fn(async (url: string, options: RequestInit) => {
    expect(options.headers).toEqual({ authorization: `Bearer ${token}` });
    expect(options.method).toBeUndefined(); // GET only; never marks Gmail read or modifies labels.
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/messages')) return Response.json({ messages: items.map(item => ({ id: item.id })), nextPageToken });
    const item = items.find(item => parsed.pathname.endsWith(`/${item.id}`));
    if (!item) return Response.json({}, { status: 404 });
    return Response.json(parsed.searchParams.get('format') === 'metadata' ? { id: item.id, labelIds: item.labelIds, payload: { headers: item.payload.headers } } : item);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
afterEach(() => vi.unstubAllGlobals());

describe('Gmail business inbox source', () => {
  it('filters on the server, checks headers before fetching a body, preserves dates, and carries pagination', async () => {
    const fetchMock = mockGmail([full], 'older-page');
    const batch = await source().pull(request, 'requested-page');
    const query = new URL(fetchMock.mock.calls[0][0]).searchParams;
    expect(query.get('q')).toBe(`{to:${mailbox} cc:${mailbox} bcc:${mailbox} deliveredto:${mailbox}}`);
    expect(query.get('labelIds')).toBe('INBOX'); expect(query.get('pageToken')).toBe('requested-page');
    expect(fetchMock.mock.calls.map(call => new URL(call[0]).searchParams.get('format'))).toEqual([null, 'metadata', 'full']);
    expect(batch).toMatchObject({ nextCursor: 'older-page', skipped: 0, messages: [{
      messageId: '<gmail-message@example.com>', to: mailbox, from: 'customer@example.com',
      receivedAt: '2026-10-01T00:00:00.000Z', text: 'Can you help with imports?', read: false, threadKey: 'gmail:thread123',
    }] });
  });
  it('never downloads personal bodies, similarly named aliases, or sent/archived messages', async () => {
    const items = [
      { ...full, id: 'personal', payload: { ...full.payload, headers: [{ name: 'To', value: 'personal@example.com' }] } },
      { ...full, id: 'suffix', payload: { ...full.payload, headers: [{ name: 'To', value: 'xhello@example.app' }] } },
      { ...full, id: 'sent', labelIds: ['INBOX', 'SENT'] }, { ...full, id: 'archived', labelIds: [] },
    ];
    const fetchMock = mockGmail(items);
    expect(await source().pull(request)).toMatchObject({ messages: [], skipped: 4 });
    expect(fetchMock.mock.calls.some(call => new URL(call[0]).searchParams.get('format') === 'full')).toBe(false);
  });
  it('accepts forwarding/Bcc recipient headers and handles HTML, encoded subjects, and attachment metadata', async () => {
    const item = { ...full, labelIds: ['INBOX'], payload: { mimeType: 'multipart/mixed', headers: [
      ...headers.filter(item => item.name !== 'To' && item.name !== 'Subject'),
      { name: 'To', value: 'personal@example.com' }, { name: 'X-Original-To', value: mailbox },
      { name: 'Subject', value: '=?UTF-8?B?SGVsbG8g8J+Yig==?=' },
    ], parts: [
      { mimeType: 'text/html', body: { data: Buffer.from('<p>Hello <b>customer</b>.</p><script>secret()</script>').toString('base64url') } },
      { filename: 'report.txt', mimeType: 'text/plain', body: { data: Buffer.from('Do not use attachment as body').toString('base64url'), size: 12 } },
    ] } };
    mockGmail([item] as unknown as typeof full[]);
    const message = (await source().pull(request)).messages[0];
    expect(message.subject).toBe('Hello 😊'); expect(message.text).toBe('Hello customer.'); expect(message.read).toBe(true);
    expect(message.attachments).toEqual([{ name: 'report.txt', contentType: 'text/plain', size: 12 }]);
  });
  it('assigns a stable fallback Message-ID and rechecks recipients on the full response', async () => {
    const item = { ...full, payload: { ...full.payload, headers: headers.filter(item => item.name !== 'Message-ID') } };
    mockGmail([item]);
    const id = (await source().pull(request)).messages[0].messageId;
    expect((await source().pull(request)).messages[0].messageId).toBe(id);
    expect(id).toMatch(/^<[a-f0-9]+@gmail-engage-inbound>$/);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ messages: [{ id: full.id }] }))
      .mockResolvedValueOnce(Response.json(full)).mockResolvedValueOnce(Response.json({ ...full, payload: { headers: [] } })));
    expect((await source().pull(request)).messages).toEqual([]);
  });
  it('does not call Gmail without consent or expose a token in status', async () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    const disconnected = createGmailInboxSource({ mailbox, getAccessToken: async () => null });
    expect(await disconnected.status(request)).toEqual({ provider: 'gmail', connected: false, mailbox });
    await expect(disconnected.pull(request)).rejects.toMatchObject({ status: 409 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.stringify(await source().status(request))).not.toContain(token);
  });
  it.each([
    [401, {}, 409, 'Reconnect Gmail'], [403, { error: { errors: [{ reason: 'accessNotConfigured' }] } }, 503, 'Enable the Gmail API'],
    [429, {}, 429, 'request limit'], [500, { sensitive: token }, 502, 'Saved email is kept'],
  ])('reports Gmail error %i without provider details', async (status, body, expected, message) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(body, { status: status as number })));
    await expect(source().pull(request)).rejects.toMatchObject({ status: expected, message: expect.stringContaining(message as string) });
  });
});

describe('authenticated inbox import', () => {
  function routes(authorized = true, messages: EmailInboundMessage[] = [{ messageId: '<one@example.com>', from: 'customer@example.com', to: mailbox,
    subject: 'Hello', text: 'Business email', receivedAt: '2026-10-01T00:00:00Z', threadKey: 'gmail:thread123' }]) {
    const store = createMemoryEmailStore();
    const pull = vi.fn().mockResolvedValue({ messages, skipped: 0, nextCursor: 'older-page' });
    const connect = vi.fn().mockResolvedValue(Response.json({ url: 'https://accounts.google.com/test' }, { headers: { 'set-cookie': 'oauth-state=test; HttpOnly' } }));
    const handler = createEngageEmailHandler({ store, sender: { email: mailbox }, getApiKey: () => undefined, authorize: () => authorized,
      inboxSource: { status: async () => ({ provider: 'gmail', mailbox, connected: true }), pull, connect } });
    return { handler, store, pull, connect };
  }
  const post = (body: unknown = {}) => new Request(request.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  it('requires admin access before connecting, querying status, or reading provider data', async () => {
    const f = routes(false);
    for (const action of ['sync_email_inbox', 'connect_email_inbox']) expect((await f.handler.handle(post(), action)).status).toBe(403);
    expect((await f.handler.handle(request, 'email_status')).status).toBe(403);
    expect(f.pull).not.toHaveBeenCalled(); expect(f.connect).not.toHaveBeenCalled();
  });
  it('imports once, keeps original dates/read state, forwards cursors, and deduplicates concurrent refreshes', async () => {
    const f = routes();
    await Promise.all([f.handler.handle(post({ cursor: 'next' }), 'sync_email_inbox'), f.handler.handle(post(), 'sync_email_inbox')]);
    expect(f.pull.mock.calls[0][1]).toBe('next');
    const thread = (await f.store.listThreads('inbox'))[0];
    expect(thread.unread).toBe(true);
    const conversation = await f.store.getConversation(thread.id);
    expect(conversation?.messages).toHaveLength(1); expect(conversation?.messages[0].createdAt).toBe('2026-10-01T00:00:00.000Z');
    await f.store.markRead(thread.id, conversation!.messages.map(item => item.id));
    const refresh = await (await f.handler.handle(post(), 'sync_email_inbox')).json();
    expect(refresh).toMatchObject({ imported: 0, duplicates: 1, nextCursor: 'older-page' });
    expect((await f.store.listThreads('inbox'))[0].unread).toBe(false);
  });
  it('groups historical messages using provider threads while keeping different contacts separate', async () => {
    const f = routes(true, [
      { messageId: '<newer@example.com>', from: 'customer@example.com', to: mailbox, subject: 'Re: Hello', text: 'Newer', receivedAt: '2026-10-02T00:00:00Z', threadKey: 'gmail:thread123' },
      { messageId: '<older@example.com>', from: 'customer@example.com', to: mailbox, subject: 'Hello', text: 'Older', receivedAt: '2026-10-01T00:00:00Z', threadKey: 'gmail:thread123' },
      { messageId: '<other@example.com>', from: 'another@example.com', to: mailbox, subject: 'Hello', text: 'Other contact', threadKey: 'gmail:thread123' },
    ]);
    expect((await f.handler.handle(post(), 'sync_email_inbox')).status).toBe(200);
    const threads = await f.store.listThreads('inbox'); expect(threads).toHaveLength(2);
    const thread = threads.find(item => item.contactEmail === 'customer@example.com')!;
    expect((await f.store.getConversation(thread.id))?.messages.map(item => item.text)).toEqual(['Older', 'Newer']);
  });
  it('preserves OAuth state cookies when starting a connection and rejects malformed cursors', async () => {
    const f = routes();
    expect((await f.handler.handle(post(), 'connect_email_inbox')).headers.get('set-cookie')).toContain('oauth-state');
    expect((await f.handler.handle(post({ cursor: {} }), 'sync_email_inbox')).status).toBe(400);
    expect(f.pull).not.toHaveBeenCalled();
  });
});
