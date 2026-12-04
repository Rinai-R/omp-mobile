package expo.modules.ompglass

import android.content.Context
import android.graphics.Canvas
import android.view.View
import android.graphics.RenderNode
import android.os.Build
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView

/**
 * The content glass bars blur: its children are recorded on a RenderNode,
 * which is drawn as usual and which a `GlassView` (never inside this view)
 * draws again, blurred. The recording holds references to the children's own
 * display lists, so a scrolling list or an animating child updates the glass
 * without this view recording again. A child added after the first recording
 * is not in it: adding one records again (a page mounted late would otherwise
 * stay blank until something else redrew this view). Below Android 12 (no
 * RenderEffect) it is a plain container.
 */
class GlassTargetView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  internal val node: RenderNode? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) RenderNode("OmpGlassTarget") else null

  override fun onViewAdded(child: View?) {
    super.onViewAdded(child)
    invalidate()
  }

  override fun onDetachedFromWindow() {
    // A closed page's recording would hold its display lists until collected.
    node?.discardDisplayList()
    super.onDetachedFromWindow()
  }

  override fun dispatchDraw(canvas: Canvas) {
    val node = node
    if (node == null || !canvas.isHardwareAccelerated || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      super.dispatchDraw(canvas)
      return
    }
    node.setPosition(0, 0, width, height)
    val recording = node.beginRecording()
    try {
      super.dispatchDraw(recording)
    } finally {
      node.endRecording()
    }
    canvas.drawRenderNode(node)
  }
}
