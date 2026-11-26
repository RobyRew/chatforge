/**
 * A live chat, as decrypted on this device, turned into chat-converter's canonical model — so it can be downloaded
 * in any format the converter writes (WhatsApp, Telegram, HTML, Markdown, UniversalChat) or saved to the Vault.
 * Attachments are listed but their bytes are not included: they stay encrypted in object storage.
 *
 * The engine is loaded on demand (a dynamic import), so the chat bundle does not carry it.
 */
import type { Conversation, ConversationSummary, ExportFormatId } from '@chatforge/types';
import type { UiMessage } from './chatClient';
import { plainText } from './markdown';

export interface ExportPerson {
  id: string;
  label: string;
  username?: string | null;
}

function attachmentKind(mime: string, voice?: boolean): 'image' | 'video' | 'audio' | 'voice' | 'file' {
  if (voice) return 'voice';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

/** Build the canonical conversation. Pure: exported for tests. */
export function toCanonical(summary: ConversationSummary, title: string, messages: UiMessage[], me: ExportPerson, people: ExportPerson[]): Conversation {
  const participants = [me, ...people].map((p) => ({ id: p.id, displayName: p.label, ...(p.username ? { handles: [`@${p.username}`] } : {}) }));
  const out: Conversation['messages'] = [];
  for (const m of messages) {
    if (m.seq === null || m.failed) continue;
    const id = `seq-${m.seq}`;
    const base = {
      id,
      senderId: m.senderId,
      ts: Math.round(m.ts),
      ...(m.replyTo ? { replyToId: `seq-${m.replyTo.seq}` } : {}),
      ...(m.editedAt ? { editedAt: Math.round(m.editedAt) } : {}),
      ...(m.forwarded ? { forwardedFrom: { name: 'Forwarded' } } : {}),
      ...(m.reactions?.length ? { reactions: m.reactions.flatMap((r) => r.by.map((senderId) => ({ emoji: r.emoji, senderId }))) } : {}),
    };
    if (m.deleted) {
      out.push({ ...base, kind: 'text', deleted: true });
      continue;
    }
    if (m.service) {
      out.push({ ...base, kind: 'service', service: { action: m.service.kind === 'event' ? m.service.event : m.service.kind, data: { ...m.service } } });
      continue;
    }
    const text = plainText(m.text);
    const content = text ? { content: { text, entities: [] } } : {};
    if (m.poll) {
      const voters = Object.keys(m.votes ?? {});
      out.push({
        ...base,
        kind: 'poll',
        poll: {
          question: m.poll.q,
          options: m.poll.opts.map((t, i) => ({ text: t, votes: voters.filter((v) => m.votes![v]!.includes(i)).length, chosen: !!m.votes?.[me.id]?.includes(i) })),
          totalVoters: voters.length,
          ...(m.poll.closed ? { closed: true } : {}),
        },
      });
    } else if (m.location) {
      out.push({ ...base, kind: 'location', ...content, location: { lat: m.location.lat, lng: m.location.lon, ...(m.location.live ? { live: true } : {}) } });
    } else if (m.contact) {
      out.push({ ...base, kind: 'contact', contact: { firstName: m.contact.name ?? m.contact.handle }, meta: { handle: m.contact.handle } });
    } else if (m.call) {
      out.push({ ...base, kind: 'call', call: { durationSec: m.call.dur, video: m.call.video, label: m.call.status } });
    } else if (m.attachment || m.viewed) {
      const a = m.attachment;
      out.push({
        ...base,
        kind: 'media',
        ...content,
        attachments: [
          a
            ? {
                id: a.blobId,
                kind: attachmentKind(a.mime, a.voice),
                fileName: a.name,
                mimeType: a.mime,
                size: a.size,
                ...(a.w && a.h ? { width: a.w, height: a.h } : {}),
                ...(a.dur ? { durationSec: a.dur } : {}),
                present: false,
                omitted: 'not_included' as const,
              }
            : { id: `${id}-once`, kind: 'image' as const, present: false, omitted: 'unavailable' as const },
        ],
      });
    } else {
      out.push({ ...base, kind: 'text', ...content });
    }
  }
  return {
    schemaVersion: 2,
    id: `chatforge-${summary.id}`,
    kind: summary.kind === 'group' ? (summary.group?.broadcast ? 'channel' : 'group') : 'dm',
    title,
    originPlatform: 'generic',
    selfId: me.id,
    participants,
    messages: out,
    meta: { exportedFrom: 'ChatForge', exportedAt: Date.now() },
  };
}

export interface ExportChoice {
  format: ExportFormatId;
  label: string;
  hint: string;
}

export const EXPORT_CHOICES: ExportChoice[] = [
  { format: 'whatsapp-txt', label: 'WhatsApp (.txt)', hint: 'The text WhatsApp writes when it exports a chat' },
  { format: 'telegram-json', label: 'Telegram (JSON)', hint: 'Telegram Desktop’s machine-readable export' },
  { format: 'html', label: 'Web page (HTML)', hint: 'Readable in any browser, printable' },
  { format: 'markdown', label: 'Markdown', hint: 'Plain text with formatting' },
  { format: 'universalchat', label: 'UniversalChat (JSON)', hint: 'Everything the converter knows, lossless' },
];

/** Write the conversation in a format and hand it to the browser as a download. */
export async function downloadExport(conv: Conversation, format: ExportFormatId): Promise<void> {
  const cc = await import('@robyrew/chat-converter');
  const exporters = [cc.whatsappExporter, cc.telegramExporter, cc.htmlExporter, cc.markdownExporter, cc.jsonExporter, cc.universalchatExporter];
  const exporter = exporters.find((e) => e.format === format);
  if (!exporter) throw new Error(`Unknown format ${format}`);
  const artifact = await exporter.serialize(conv, { media: new cc.MediaStore(), warn: () => undefined }, { includeMedia: false });
  const file = artifact.files[0];
  if (!file) throw new Error('Nothing was written.');
  const url = URL.createObjectURL(new Blob([new Uint8Array(file.bytes)], { type: artifact.mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = artifact.suggestedName || file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
