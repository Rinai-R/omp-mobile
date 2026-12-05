/**
 * The chat's pictures in the order the conversation shows them, for the image
 * viewer to swipe through: images on the user's messages, on replies, on tool
 * results, and the images the agent sent with `send_to_phone`. Each has a key
 * its thumbnail opens the viewer at.
 *
 * Nothing here needs React Native, so node:test loads it.
 */
import { isImageFile, sentFileOf, type SentFile } from "./files.ts";
import type { Row } from "./rows.ts";
import type { ImagePart } from "./types";

export type GalleryItem = { key: string; kind: "part"; part: ImagePart } | { key: string; kind: "sent"; file: SentFile };

/** The key an image part is found by: its data (a short blob reference, or the inline base64 itself). */
export function partKey(part: ImagePart): string {
  return `part:${part.data}`;
}

export function sentKey(path: string): string {
  return `sent:${path}`;
}

/** Every picture of `rows` (oldest first), each once. */
export function galleryOf(rows: readonly Row[]): GalleryItem[] {
  const items: GalleryItem[] = [];
  const seen = new Set<string>();
  const parts = (images: readonly ImagePart[] | undefined) => {
    for (const part of images ?? []) {
      const key = partKey(part);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ key, kind: "part", part });
    }
  };
  for (const row of rows) {
    if (row.kind === "user" || row.kind === "reply") {
      parts(row.item.images);
    } else if (row.kind === "activity") {
      for (const step of row.steps) if (step.kind === "tool") parts(step.tool.images);
    } else if (row.kind === "sent") {
      const file = sentFileOf(row.tool);
      if (file === undefined || !isImageFile(file.name)) continue;
      const key = sentKey(file.path);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ key, kind: "sent", file });
    }
  }
  return items;
}
