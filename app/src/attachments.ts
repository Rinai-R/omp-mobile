import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import * as ImagePicker from "expo-image-picker";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { mimeType } from "./files";
import { t } from "./i18n/index.ts";
import { knownSize, type UploadState } from "./uploads";

/** A photo attached to the message being written: a preview and the bytes that will be sent. */
export interface PhotoAttachment {
  kind: "photo";
  id: string;
  /** A local file for the thumbnail. */
  uri: string;
  /** Base64 JPEG, already downscaled. */
  data: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
}

/** Any other file: sent to the computer as soon as it is picked, and saved there when the message goes. */
export interface FileAttachment {
  kind: "file";
  id: string;
  /** The picker's copy in the app's cache. */
  uri: string;
  name: string;
  size: number;
  mimeType: string;
  upload: UploadState;
}

export type Attachment = PhotoAttachment | FileAttachment;

/** At most this many photos and files per message (the daemon accepts 8 of each). */
export const MAX_ATTACHMENTS = 6;
/** The longest side a photo is sent at: enough for a model to read a screenshot, small enough to send fast. */
const MAX_SIDE = 1600;
const QUALITY = 0.8;

let counter = 0;

/** A picked asset scaled so its longest side is at most MAX_SIDE, as base64 JPEG. */
async function prepare(asset: ImagePicker.ImagePickerAsset): Promise<PhotoAttachment> {
  const context = ImageManipulator.manipulate(asset.uri);
  const longest = Math.max(asset.width, asset.height);
  if (longest > MAX_SIDE) {
    context.resize(asset.width >= asset.height ? { width: MAX_SIDE, height: null } : { width: null, height: MAX_SIDE });
  }
  // The context and the image hold full-size native bitmaps until released; garbage collection is too late.
  let image: Awaited<ReturnType<typeof context.renderAsync>> | undefined;
  let saved;
  try {
    image = await context.renderAsync();
    saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: QUALITY, base64: true });
  } finally {
    image?.release();
    context.release();
  }
  if (saved.base64 === undefined || saved.base64 === "") throw new Error(t("attachments.unreadable"));
  counter += 1;
  return {
    kind: "photo",
    id: `att-${Date.now().toString(36)}-${counter}`,
    uri: saved.uri,
    data: saved.base64,
    mimeType: "image/jpeg",
    width: saved.width,
    height: saved.height,
  };
}

/**
 * Let the user pick photos from the library, or take one with the camera.
 * Resolves to the prepared photos; an empty list when they cancelled. Throws
 * with a readable message when the permission was refused.
 */
export async function pickPhotos(source: "library" | "camera", room: number): Promise<PhotoAttachment[]> {
  if (room <= 0) return [];
  if (source === "camera") {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) throw new Error(t("attachments.cameraOff"));
  }
  const options: ImagePicker.ImagePickerOptions = {
    mediaTypes: ["images"],
    quality: 1,
    allowsMultipleSelection: source === "library" && room > 1,
    selectionLimit: room,
    exif: false,
  };
  const result =
    source === "camera" ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
  if (result.canceled) return [];
  const assets = result.assets.slice(0, room);
  // One at a time: each photo is decoded at full size while it is scaled down.
  const prepared: PhotoAttachment[] = [];
  for (const asset of assets) prepared.push(await prepare(asset));
  return prepared;
}

/**
 * Let the user pick any files on the phone (a PDF, a document, a zip, code)
 * with the system's picker: the ones to send, not yet sent, and the names of
 * those whose size could not be read (not sent: the computer would get them
 * empty). Both empty when they cancelled.
 */
export async function pickFiles(room: number): Promise<{ files: FileAttachment[]; unreadable: string[] }> {
  if (room <= 0) return { files: [], unreadable: [] };
  const result = await DocumentPicker.getDocumentAsync({ type: "*/*", multiple: room > 1, copyToCacheDirectory: true });
  if (result.canceled) return { files: [], unreadable: [] };
  const files: FileAttachment[] = [];
  const unreadable: string[] = [];
  for (const asset of result.assets.slice(0, room)) {
    const info = asset.size === undefined ? await FileSystem.getInfoAsync(asset.uri).catch(() => undefined) : undefined;
    const size = knownSize(asset.size, info);
    if (size === undefined) {
      unreadable.push(asset.name);
      dropCopy(asset.uri);
      continue;
    }
    counter += 1;
    files.push({
      kind: "file",
      id: `att-${Date.now().toString(36)}-${counter}`,
      uri: asset.uri,
      name: asset.name,
      size,
      // The picker's type, else one from the name; the computer is told octet-stream for what neither knows.
      mimeType: asset.mimeType ?? mimeType(asset.name),
      upload: { phase: "uploading", received: 0 },
    });
  }
  return { files, unreadable };
}

/** How `uploadFile` reads a picked file: `length` bytes from `position`, as base64. */
export function filePart(uri: string): (position: number, length: number) => Promise<string> {
  return (position, length) => FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64, position, length });
}

/** The picker's copy of a file, once the computer has it whole or the file was removed: it can be large. */
export function dropCopy(uri: string): void {
  void FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
}
