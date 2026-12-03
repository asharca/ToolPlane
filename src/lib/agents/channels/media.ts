import { fileTypeFromBuffer } from "file-type";
import type {
  ChannelMessageEvent,
  ChannelPendingMedia,
} from "./ChannelAdapter";
import { MAX_INBOUND_PAYLOAD_BYTES } from "./constants";
import { channelFetch, MAX_FILE_SIZE_BYTES } from "./http";

export { MAX_FILE_SIZE_BYTES };
export type ImageAttachment = { data: string; media_type: string };
export type FileAttachment = ImageAttachment & {
  filename: string;
  size: number;
};

export async function downloadImageAsBase64(
  url: string,
  init?: RequestInit,
): Promise<ImageAttachment | null> {
  const response = await channelFetch(url, init);
  if (!response.ok) return null;
  const data = Buffer.from(await response.arrayBuffer());
  const type = await fileTypeFromBuffer(data);
  if (!type?.mime.startsWith("image/")) return null;
  return { data: data.toString("base64"), media_type: type.mime };
}

export async function downloadFileAsBase64(
  url: string,
  filename: string,
  init?: RequestInit,
): Promise<FileAttachment | null> {
  const response = await channelFetch(url, init);
  if (!response.ok) return null;
  const data = Buffer.from(await response.arrayBuffer());
  return {
    data: data.toString("base64"),
    filename,
    size: data.length,
    media_type:
      response.headers.get("content-type")?.split(";")[0] ||
      "application/octet-stream",
  };
}

/**
 * Download an admitted event's pending media into `images`/`files` within the
 * inbound payload limit. `download` returns null to skip an unavailable item.
 */
export async function hydratePendingMedia(
  event: ChannelMessageEvent,
  download: (
    media: ChannelPendingMedia,
  ) => Promise<ImageAttachment | FileAttachment | null>,
): Promise<ChannelMessageEvent> {
  const { pendingMedia, ...rest } = event;
  if (!pendingMedia?.length) return rest;
  const images = [...(rest.images ?? [])];
  const files = [...(rest.files ?? [])];
  let bytes = Buffer.byteLength(JSON.stringify(rest));
  for (const media of pendingMedia) {
    if (
      media.size !== undefined &&
      bytes + 4 * Math.ceil(media.size / 3) > MAX_INBOUND_PAYLOAD_BYTES
    )
      throw new Error("Channel inbound payload exceeds the attachment limit.");
    const attachment = await download(media);
    if (!attachment) continue;
    bytes += attachment.data.length;
    if (bytes > MAX_INBOUND_PAYLOAD_BYTES)
      throw new Error("Channel inbound payload exceeds the attachment limit.");
    if ("filename" in attachment) files.push(attachment);
    else images.push(attachment);
  }
  if (!rest.text.trim() && !images.length && !files.length)
    throw new Error("Channel attachment download failed.");
  return {
    ...rest,
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
  };
}
