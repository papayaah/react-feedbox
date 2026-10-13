import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { addressParser, decodeWords } from 'postal-mime';
import { convert } from 'html-to-text';
import type { EmailAttachment, EmailInboundMessage, EmailInboxSource } from '../../email/types';
import { EmailInboxError } from './inbox-error';

export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
interface Header { name: string; value: string }
interface Part {
  mimeType?: string;
  filename?: string;
  headers?: Header[];
  body?: { data?: string; size?: number };
  parts?: Part[];
}
interface GmailMessage { id: string; threadId?: string; internalDate?: string; labelIds?: string[]; payload?: Part }
interface GmailSourceConfig {
  mailbox: string;
  getAccessToken: (request: Request) => Promise<string | null>;
  connect?: (request: Request) => Promise<Response>;
  pageSize?: number;
}
const RECIPIENT_HEADERS = new Set(['to', 'cc', 'bcc', 'delivered-to', 'x-original-to', 'x-forwarded-to', 'envelope-to']);
const validMessageId = /^<[^\s<>]{1,500}>$/;
const header = (part: Part, name: string) => part.headers?.find(item => item.name.toLowerCase() === name)?.value || '';
const ids = (value: string) => value.match(/<[^\s<>]{1,500}>/g) || [];
function addressedTo(message: GmailMessage, mailbox: string) {
  return message.payload?.headers?.some(item => RECIPIENT_HEADERS.has(item.name.toLowerCase()) &&
    addressParser(item.value, { flatten: true }).some(address => address.address?.toLowerCase() === mailbox));
}

function normalize(message: GmailMessage, mailbox: string): EmailInboundMessage | null {
  if (!message.payload || !addressedTo(message, mailbox) || !message.labelIds?.includes('INBOX') || message.labelIds.includes('SENT')) return null;
  const part = message.payload;
  const from = addressParser(header(part, 'from'), { flatten: true }).find(address => address.address);
  if (!from?.address) throw new EmailInboxError('An inbox message has an invalid sender. The other imported messages are kept.');
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: EmailAttachment[] = [];
  function visit(item: Part) {
    if (item.filename || /^attachment\b/i.test(header(item, 'content-disposition'))) {
      attachments.push({ name: item.filename || 'Unnamed attachment', contentType: item.mimeType || 'application/octet-stream', size: item.body?.size || 0 });
      return;
    }
    if (item.body?.data && (item.mimeType === 'text/plain' || item.mimeType === 'text/html')) {
      const charset = /charset\s*=\s*"?([^\s;"]+)/i.exec(header(item, 'content-type'))?.[1] || 'utf-8';
      let decoded: string;
      try { decoded = new TextDecoder(charset).decode(Buffer.from(item.body.data, 'base64url')); }
      catch { decoded = Buffer.from(item.body.data, 'base64url').toString('utf8'); }
      (item.mimeType === 'text/plain' ? plain : html).push(decoded);
    }
    item.parts?.forEach(visit);
  }
  visit(part);
  const text = plain.join('\n').trim() || convert(html.join('\n'), { wordwrap: false }).trim() || '[Email has no text body]';
  const suppliedId = header(part, 'message-id').trim();
  const fallback = createHash('sha256').update(`${mailbox}:${message.id}`).digest('hex');
  const date = Number(message.internalDate);
  return {
    messageId: validMessageId.test(suppliedId) ? suppliedId : `<${fallback}@gmail-engage-inbound>`,
    from: from.address.toLowerCase(), fromName: decodeWords(from.name || ''), to: mailbox,
    subject: decodeWords(header(part, 'subject') || '(No subject)').replace(/[\r\n]/g, ' ').slice(0, 196),
    text: text.length > 100000 ? `${text.slice(0, 99900)}\n[Message truncated; see original in Gmail.]` : text,
    inReplyTo: ids(header(part, 'in-reply-to'))[0], references: ids(header(part, 'references')).slice(-30), attachments,
    ...(Number.isFinite(date) && date > 0 ? { receivedAt: new Date(date).toISOString() } : {}),
    read: !message.labelIds.includes('UNREAD'), threadKey: message.threadId ? `gmail:${message.threadId}` : undefined,
  };
}

/** Pulls only business-addressed inbox messages. Never changes Gmail labels or sends through Gmail. */
export function createGmailInboxSource(config: GmailSourceConfig): EmailInboxSource {
  const mailbox = config.mailbox.trim().toLowerCase();
  if (!/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(mailbox)) throw new Error('Configure a valid business mailbox.');
  const pageSize = Math.max(1, Math.min(100, Math.floor(config.pageSize || 50)));
  async function get<T>(path: string, params: URLSearchParams, token: string): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}?${params}`, {
        headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000),
      });
    } catch { throw new EmailInboxError('Gmail could not be reached. Saved email is still available; refresh to retry.'); }
    if (!response.ok) {
      const result = await response.json().catch(() => null);
      const reason = result?.error?.errors?.[0]?.reason;
      if (reason === 'accessNotConfigured' || result?.error?.details?.some((detail: { reason?: string }) => detail.reason === 'SERVICE_DISABLED')) {
        throw new EmailInboxError('Enable the Gmail API in your Google Cloud project before refreshing the inbox.', 503);
      }
      if (response.status === 401 || response.status === 403) throw new EmailInboxError('Reconnect Gmail and allow read access to import business email.', 409);
      if (response.status === 429) throw new EmailInboxError('Gmail’s request limit was reached. Wait a moment and refresh again.', 429);
      throw new EmailInboxError('Gmail could not load these messages. Saved email is kept; refresh to retry.');
    }
    try { return await response.json() as T; }
    catch { throw new EmailInboxError('Gmail returned an incomplete response. Refresh to retry.'); }
  }
  return {
    async status(request) {
      return { provider: 'gmail', mailbox, connected: Boolean(await config.getAccessToken(request)) };
    },
    connect: config.connect,
    async pull(request, cursor) {
      const token = await config.getAccessToken(request);
      if (!token) throw new EmailInboxError('Connect Gmail and allow read access to import business email.', 409);
      const query = `{to:${mailbox} cc:${mailbox} bcc:${mailbox} deliveredto:${mailbox}}`;
      const params = new URLSearchParams({ q: query, labelIds: 'INBOX', maxResults: String(pageSize), includeSpamTrash: 'false',
        ...(cursor ? { pageToken: cursor } : {}) });
      const page = await get<{ messages?: { id: string }[]; nextPageToken?: string }>('messages', params, token);
      if (page.messages !== undefined && !Array.isArray(page.messages)) throw new EmailInboxError('Gmail returned an incomplete message list. Refresh to retry.');
      const messages: EmailInboundMessage[] = [];
      let skipped = 0;
      const entries = (page.messages || []).slice(0, pageSize);
      for (let offset = 0; offset < entries.length; offset += 5) {
        const chunk = await Promise.all(entries.slice(offset, offset + 5).map(async item => {
          if (typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(item.id)) throw new EmailInboxError('Gmail returned an invalid message ID. Refresh to retry.');
          // Check recipient headers before retrieving any body, including search false positives.
          const path = `messages/${item.id}`;
          const metadata = await get<GmailMessage>(path, new URLSearchParams({ format: 'metadata', fields: 'id,labelIds,payload(headers)' }), token);
          if (!addressedTo(metadata, mailbox) || !metadata.labelIds?.includes('INBOX') || metadata.labelIds.includes('SENT')) return null;
          const full = await get<GmailMessage>(path, new URLSearchParams({ format: 'full', fields: 'id,threadId,internalDate,labelIds,payload' }), token);
          return normalize(full, mailbox);
        }));
        for (const item of chunk) { if (item) messages.push(item); else skipped++; }
      }
      return { messages, skipped, nextCursor: page.nextPageToken };
    },
  };
}
