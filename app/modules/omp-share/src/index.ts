import { requireOptionalNativeModule, type NativeModule } from "expo";
import { PermissionsAndroid, Platform, Share } from "react-native";

interface ShareModule extends NativeModule {
  shareFile(uri: string, mimeType: string, title: string): Promise<void>;
  openFile(uri: string, mimeType: string): Promise<void>;
  saveToPhone(uri: string, mimeType: string, name: string, image: boolean): Promise<string>;
}

const native = requireOptionalNativeModule<ShareModule>("OmpShare");

/**
 * Open the system share sheet for a downloaded file (a `file://` URI in the
 * app's cache). Android sends it through expo-file-system's FileProvider;
 * iOS shares the file URL with React Native's `Share`.
 */
export async function shareFile(uri: string, mimeType: string, title: string): Promise<void> {
  if (native !== null) {
    await native.shareFile(uri, mimeType, title);
    return;
  }
  if (Platform.OS === "android") throw new Error("The share module is not in this build.");
  await Share.share({ url: uri, title });
}

/** No app on the phone opens the file's type (`openFile`). */
export class NoAppError extends Error {}

/** Open a downloaded file in the app the phone uses for its type. */
export async function openFile(uri: string, mimeType: string): Promise<void> {
  if (native === null) throw new Error("The share module is not in this build.");
  try {
    await native.openFile(uri, mimeType);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ERR_NO_APP") throw new NoAppError();
    throw error;
  }
}

/** The user said no to the storage access an Android before 10 needs to save. */
export class StorageDeniedError extends Error {}

/**
 * Copy a downloaded file into the phone's shared storage: an image into
 * Pictures/OMP (the gallery shows it), anything else into Download/OMP.
 * Android 10 and later need no permission for that; earlier ones ask for
 * storage access now, the first time it is needed.
 */
export async function saveToPhone(uri: string, mimeType: string, name: string, image: boolean): Promise<void> {
  if (native === null) throw new Error("The share module is not in this build.");
  if (Platform.OS === "android" && typeof Platform.Version === "number" && Platform.Version < 29) {
    const answer = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE);
    if (answer !== PermissionsAndroid.RESULTS.GRANTED) throw new StorageDeniedError();
  }
  await native.saveToPhone(uri, mimeType, name, image);
}
