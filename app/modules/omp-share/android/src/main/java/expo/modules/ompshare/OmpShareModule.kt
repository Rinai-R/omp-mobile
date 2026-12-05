package expo.modules.ompshare

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.FileProvider
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.IOException

/** No app on the phone opens this kind of file. */
class NoAppException : CodedException("ERR_NO_APP", "No app on this phone opens this file", null)

/**
 * What the app does with a file it downloaded into its cache: the system share
 * sheet, the app that opens its type, or a copy in the phone's shared storage
 * (Pictures/OMP for an image, Download/OMP for anything else). A file goes out
 * as a content URI from expo-file-system's FileProvider (which serves the
 * cache directory), readable by the app it goes to.
 */
class OmpShareModule : Module() {
  /** Only what the app itself downloaded: a file under its cache directory. */
  private fun cached(context: Context, uri: String): File {
    val parsed = Uri.parse(uri)
    require(parsed.scheme == "file") { "Not a file URI" }
    val file = File(requireNotNull(parsed.path))
    require(file.canonicalPath.startsWith(context.cacheDir.canonicalPath + File.separator)) { "Not in the cache" }
    check(file.isFile) { "No such file" }
    return file
  }

  private fun contentUri(context: Context, file: File): Uri =
    FileProvider.getUriForFile(context, "${context.packageName}.FileSystemFileProvider", file)

  override fun definition() = ModuleDefinition {
    Name("OmpShare")

    AsyncFunction("shareFile") { uri: String, mimeType: String, title: String ->
      val activity = requireNotNull(appContext.currentActivity)
      val file = cached(activity, uri)
      val content = contentUri(activity, file)
      val send = Intent(Intent.ACTION_SEND)
        .setType(mimeType.ifBlank { "application/octet-stream" })
        .putExtra(Intent.EXTRA_STREAM, content)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      // ClipData carries the read grant through the chooser to the app the user picks.
      send.clipData = ClipData.newRawUri(file.name, content)
      activity.startActivity(Intent.createChooser(send, title).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("openFile") { uri: String, mimeType: String ->
      val activity = requireNotNull(appContext.currentActivity)
      val view = Intent(Intent.ACTION_VIEW)
        .setDataAndType(contentUri(activity, cached(activity, uri)), mimeType.ifBlank { "application/octet-stream" })
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      try {
        activity.startActivity(view)
      } catch (_: ActivityNotFoundException) {
        throw NoAppException()
      }
    }.runOnQueue(Queues.MAIN)

    // Below Android 10 the copy is a plain file in shared storage, which needs WRITE_EXTERNAL_STORAGE:
    // the app asks for it first (the manifest declares it only up to API 28). From 10 on, MediaStore needs nothing.
    AsyncFunction("saveToPhone") { uri: String, mimeType: String, name: String, image: Boolean ->
      val context = requireNotNull(appContext.reactContext)
      val file = cached(context, uri)
      val type = mimeType.ifBlank { "application/octet-stream" }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val resolver = context.contentResolver
        val collection =
          if (image) MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
          else MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        val values = ContentValues().apply {
          put(MediaStore.MediaColumns.DISPLAY_NAME, name)
          put(MediaStore.MediaColumns.MIME_TYPE, type)
          put(MediaStore.MediaColumns.RELATIVE_PATH, "${if (image) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_DOWNLOADS}/OMP")
          put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val item = resolver.insert(collection, values) ?: throw IOException("Could not create the copy")
        try {
          val out = resolver.openOutputStream(item) ?: throw IOException("Could not write the copy")
          out.use { sink -> file.inputStream().use { it.copyTo(sink) } }
          resolver.update(item, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
        } catch (error: Exception) {
          resolver.delete(item, null, null)
          throw error
        }
        item.toString()
      } else {
        @Suppress("DEPRECATION")
        val dir = File(Environment.getExternalStoragePublicDirectory(if (image) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_DOWNLOADS), "OMP")
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("Could not create ${dir.path}")
        val dot = name.lastIndexOf('.')
        val stem = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var target = File(dir, name)
        var n = 1
        while (target.exists()) target = File(dir, "$stem ($n)$ext").also { n += 1 }
        file.copyTo(target)
        MediaScannerConnection.scanFile(context, arrayOf(target.path), arrayOf(type), null)
        target.path
      }
    }
  }
}
