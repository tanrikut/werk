import type {Attachment} from '@n8n-werk/protocol';
import {attachmentUrl, fileView} from '@n8n-werk/protocol/host-api/preview';
import {useCallback, useEffect, useState} from 'react';

import {
  AttachmentChip,
  type AttachmentView,
  ImageViewer,
} from '@/components/attachment-chip';
import {Dialog} from '@/components/ui/dialog';
import {host, local, previewSrc} from '@/lib/host';
import {LruMap} from '@/lib/lru-map';

const previewCache = new LruMap<string, string | null>(100);

/** An attachment's thumbnail: undefined while it loads, null when there is none. */
function useAttachmentPreview(threadId: string, attachment: Attachment) {
  const key = `${threadId}/${attachment.id}`;
  const kind = fileView(attachment.id)?.kind;
  // An SVG is its own thumbnail, served with scripts blocked (and an <img> runs none anyway).
  const svg =
    kind === 'svg' ? previewSrc(attachmentUrl(threadId, attachment.id)) : null;

  const isImage = attachment.mediaType.startsWith('image/') && !svg;
  const hasCached = isImage && previewCache.has(key);
  const cached = hasCached ? previewCache.get(key) : undefined;
  const [loaded, setLoaded] = useState<{
    key: string;
    url: string | null | undefined;
  }>({key, url: undefined});

  useEffect(() => {
    if (!isImage || hasCached) return;

    let live = true;
    host
      .attachmentPreview(threadId, attachment.id)
      .then(url => {
        previewCache.set(key, url);
        if (live) setLoaded({key, url});
      })
      .catch(() => live && setLoaded({key, url: null}));

    return () => {
      live = false;
    };
  }, [key, isImage, hasCached, threadId, attachment.id]);

  const preview =
    svg ?? (hasCached ? cached : loaded.key === key ? loaded.url : undefined);

  return {kind, svg, isImage, preview};
}

/** `[Image n]` in a sent message, drawn as the composer's image chip: thumbnail and label; copies as `[Image n]`. */
export function SentImageChip({
  threadId,
  attachment,
  n,
}: {
  threadId: string;
  attachment: Attachment;
  n: number;
}) {
  const {svg, preview} = useAttachmentPreview(threadId, attachment);
  const [open, setOpen] = useState(false);
  const full = useCallback(
    () => host.attachmentImage(threadId, attachment.id),
    [threadId, attachment.id],
  );

  return (
    <span
      data-image-text={`[Image ${n}]`}
      title={attachment.name}
      role="button"
      tabIndex={0}
      onClick={() => preview && setOpen(true)}
      onKeyDown={e => {
        if ((e.key === 'Enter' || e.key === ' ') && preview) {
          e.preventDefault();
          setOpen(true);
        }
      }}
      className="mx-px inline cursor-zoom-in rounded-[6px] transition-colors duration-(--duration-fast) hover:bg-ink/10 box-decoration-clone bg-ink/[0.06] py-px pr-1.5 pl-[3px] align-baseline text-ink selection:bg-transparent data-selected:bg-(--color-selection)"
    >
      {preview ? (
        <img
          src={preview}
          alt=""
          className="mr-1 inline-block size-[15px] -translate-y-px rounded-[3px] bg-ink/10 object-cover align-middle ring-1 ring-hairline"
        />
      ) : (
        <span className="mr-1 inline-block size-[15px] -translate-y-px rounded-[3px] bg-ink/10 align-middle ring-1 ring-hairline" />
      )}
      <span>Image {n}</span>
      {preview && (
        <Dialog open={open} onOpenChange={setOpen}>
          {open && (
            <ImageViewer
              name={attachment.name}
              preview={preview}
              full={svg ?? full}
            />
          )}
        </Dialog>
      )}
    </span>
  );
}

export function SentAttachment({
  threadId,
  attachment,
}: {
  threadId: string;
  attachment: Attachment;
}) {
  const {kind, svg, isImage, preview} = useAttachmentPreview(
    threadId,
    attachment,
  );

  const full = useCallback(
    () => host.attachmentImage(threadId, attachment.id),
    [threadId, attachment.id],
  );

  const loadText = useCallback(
    () => host.attachmentText(threadId, attachment.id),
    [threadId, attachment.id],
  );

  const view: AttachmentView | undefined =
    kind === 'page' || kind === 'pdf' || kind === 'video' || kind === 'audio'
      ? {kind, src: previewSrc(attachmentUrl(threadId, attachment.id))}
      : kind === 'text' || /\.(docx|xlsx)$/i.test(attachment.id)
        ? {kind: 'text', load: loadText}
        : undefined;

  const openExternal = useCallback(
    () =>
      void local()
        ?.openAttachment(threadId, attachment.id)
        .catch(() => {}),
    [threadId, attachment.id],
  );

  // Hold a thumbnail-sized slot while the preview loads, rather than flashing the wider file-name chip.
  if (isImage && preview === undefined) {
    return (
      <div className="size-12 shrink-0 rounded-lg border border-hairline bg-surface-soft" />
    );
  }

  return (
    <AttachmentChip
      name={attachment.name}
      preview={svg ?? preview ?? null}
      full={svg ?? full}
      view={view}
      onOpenExternal={
        attachment.mediaType.startsWith('image/') || !local()
          ? undefined
          : openExternal
      }
    />
  );
}
