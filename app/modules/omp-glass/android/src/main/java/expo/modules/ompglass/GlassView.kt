package expo.modules.ompglass

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.util.Log
import android.view.ViewTreeObserver
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

private const val TAG = "OmpGlass"

/** How the glass is drawn now: the bar picks its tint and rim from it. */
private enum class Level(val wire: String) { NONE("none"), BLUR("blur"), LIQUID("liquid") }

/**
 * Liquid glass over what a `GlassTargetView` shows behind this view's bounds.
 *
 * The copy of the target is drawn on a node larger than this view by a margin
 * (blur and refraction never reach an edge or a transparent pixel: it is
 * filled with `fill`, the page colour, first), then, in order:
 * 1. blurred by `radius`;
 * 2. (Android 13+) bent by the lens shader: within `refraction` of the rim
 *    the samples move inward by up to `refractionAmount`, the middle is
 *    magnified by `magnify`;
 * 3. saturated by `saturation` (1: unchanged), so colour under the glass
 *    reads richer;
 * then clipped to the rounded rect, and (Android 13+) a rim light is stroked
 * along the edge in `rimColor`, brightest where the edge faces the top left.
 * With `fade` (`top` or `bottom`) the glass is fully there at that side and
 * gone at the other: a scroll edge, where content dissolves under chrome as
 * the blurred copy over it takes over.
 * `onGlassState` reports `none` (no blur: before Android 12, a software
 * canvas, no target, the target not drawn yet), `blur` (Android 12: blur and
 * saturation only) or `liquid`: the bar draws its own tint and rim to match.
 */
class GlassView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onGlassState by EventDispatcher()
  private val density = resources.displayMetrics.density
  private val node: RenderNode? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) RenderNode("OmpGlass") else null
  private val lens: RuntimeShader? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) RuntimeShader(LENS_SHADER) else null
  private val rim: RuntimeShader? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) RuntimeShader(RIM_SHADER) else null
  private val rimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
  private var targetId: Int? = null
  private var target: GlassTargetView? = null
  private var blurPx = 24f * density
  private var cornerPx = 0f
  private var refractionPx = 0f
  private var refractionAmountPx = 0f
  private var magnify = 1f
  private var saturation = 1f
  private var rimColor = Color.TRANSPARENT
  private var rimWidthPx = 1f * density
  private var fill = Color.TRANSPARENT
  private var level: Level? = null
  private val here = IntArray(2)
  private val there = IntArray(2)
  private var offsetX = 0
  private var offsetY = 0
  private val clip = Path()
  /** 0: none; 1: opaque at the top; 2: opaque at the bottom. */
  private var fade = 0
  private val fadePaint = Paint().apply { xfermode = android.graphics.PorterDuffXfermode(android.graphics.PorterDuff.Mode.DST_IN) }

  /** The bar or the target moved (a layout, an animation): draw the copy from where they are now. */
  private val preDraw = ViewTreeObserver.OnPreDrawListener {
    if (measureOffset()) invalidate()
    true
  }

  init {
    setWillNotDraw(false)
  }

  fun setTargetId(id: Int?) {
    targetId = id
    resolveTarget()
    invalidate()
  }

  fun setRadius(dp: Float) {
    blurPx = dp.coerceAtLeast(0f) * density
    invalidate()
  }

  fun setCornerRadius(dp: Float) {
    cornerPx = dp.coerceAtLeast(0f) * density
    invalidate()
  }

  fun setRefraction(dp: Float) {
    refractionPx = dp.coerceAtLeast(0f) * density
    invalidate()
  }

  fun setRefractionAmount(dp: Float) {
    refractionAmountPx = dp.coerceAtLeast(0f) * density
    invalidate()
  }

  fun setMagnify(value: Float) {
    magnify = value.coerceIn(0.5f, 2f)
    invalidate()
  }

  fun setSaturation(value: Float) {
    saturation = value.coerceIn(0f, 3f)
    invalidate()
  }

  fun setRimColor(value: String?) {
    rimColor = parseColor(value) ?: Color.TRANSPARENT
    invalidate()
  }

  fun setRimWidth(dp: Float) {
    rimWidthPx = dp.coerceAtLeast(0f) * density
    invalidate()
  }

  /** `#rrggbb` or `#rrggbbaa`, as the app's palette writes colours. */
  fun setFill(value: String?) {
    fill = parseColor(value) ?: Color.TRANSPARENT
    invalidate()
  }

  fun setFade(value: String?) {
    fade = when (value) { "top" -> 1; "bottom" -> 2; else -> 0 }
    invalidate()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    viewTreeObserver.addOnPreDrawListener(preDraw)
    resolveTarget()
  }

  override fun onDetachedFromWindow() {
    viewTreeObserver.removeOnPreDrawListener(preDraw)
    node?.discardDisplayList()
    super.onDetachedFromWindow()
  }

  private fun resolveTarget() {
    val id = targetId
    target = if (id == null) null else runCatching { appContext.findView<GlassTargetView>(id) }.getOrNull()
  }

  /** Where the target is relative to this view (transforms included); true when that changed. */
  private fun measureOffset(): Boolean {
    val target = target ?: return false
    target.getLocationInWindow(there)
    getLocationInWindow(here)
    val x = there[0] - here[0]
    val y = there[1] - here[1]
    if (x == offsetX && y == offsetY) return false
    offsetX = x
    offsetY = y
    return true
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    if (target == null && targetId != null) resolveTarget()
    val node = node
    val source = target?.node
    if (node == null || source == null || !canvas.isHardwareAccelerated || width == 0 || height == 0) {
      report(Level.NONE, if (node == null) "below Android 12" else if (source == null) "no target" else "software canvas")
      return
    }
    if (!source.hasDisplayList()) {
      // The target has not drawn yet this frame: draw again once it has.
      report(Level.NONE, "target not drawn yet")
      postInvalidateOnAnimation()
      return
    }
    measureOffset()
    val margin = (blurPx * 3f + refractionAmountPx).toInt()
    node.setPosition(0, 0, width + 2 * margin, height + 2 * margin)
    val recording = node.beginRecording()
    try {
      recording.drawColor(fill)
      recording.translate((offsetX + margin).toFloat(), (offsetY + margin).toFloat())
      recording.drawRenderNode(source)
    } finally {
      node.endRecording()
    }
    // Set on every draw: on Android 12 (API 31) a node does not re-render on its own otherwise.
    node.setRenderEffect(effect(margin.toFloat()))
    val w = width.toFloat()
    val h = height.toFloat()
    if (fade != 0) canvas.saveLayer(0f, 0f, w, h, null)
    canvas.save()
    clip.rewind()
    clip.addRoundRect(0f, 0f, width.toFloat(), height.toFloat(), cornerPx, cornerPx, Path.Direction.CW)
    canvas.clipPath(clip)
    canvas.translate(-margin.toFloat(), -margin.toFloat())
    canvas.drawRenderNode(node)
    canvas.restore()
    drawRim(canvas)
    if (fade != 0) {
      val solid = Color.BLACK
      val clear = Color.TRANSPARENT
      fadePaint.shader = android.graphics.LinearGradient(0f, 0f, 0f, h, if (fade == 1) solid else clear, if (fade == 1) clear else solid, Shader.TileMode.CLAMP)
      canvas.drawRect(0f, 0f, w, h, fadePaint)
      canvas.restore()
    }
    report(if (lens != null) Level.LIQUID else Level.BLUR, if (lens != null) "liquid glass" else "blur only")
  }

  /** Blur, then the lens (Android 13+), then saturation: a chain applies its inner effect first. */
  private fun effect(margin: Float): RenderEffect? {
    var effect: RenderEffect? = if (blurPx > 0f) RenderEffect.createBlurEffect(blurPx, blurPx, Shader.TileMode.CLAMP) else null
    val lens = lens
    if (lens != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && (refractionPx > 0f || magnify != 1f)) {
      lens.setFloatUniform("size", width.toFloat(), height.toFloat())
      lens.setFloatUniform("offset", margin, margin)
      lens.setFloatUniform("radius", cornerPx.coerceAtMost(minOf(width, height) / 2f))
      lens.setFloatUniform("height", refractionPx.coerceAtLeast(1f))
      lens.setFloatUniform("amount", refractionAmountPx)
      lens.setFloatUniform("magnify", magnify)
      val bend = RenderEffect.createRuntimeShaderEffect(lens, "content")
      effect = if (effect == null) bend else RenderEffect.createChainEffect(bend, effect)
    }
    if (saturation != 1f) {
      val matrix = ColorMatrix().apply { setSaturation(saturation) }
      val vivid = RenderEffect.createColorFilterEffect(ColorMatrixColorFilter(matrix))
      effect = if (effect == null) vivid else RenderEffect.createChainEffect(vivid, effect)
    }
    return effect
  }

  private fun drawRim(canvas: Canvas) {
    val rim = rim
    if (rim == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || Color.alpha(rimColor) == 0 || rimWidthPx <= 0f) return
    rim.setFloatUniform("size", width.toFloat(), height.toFloat())
    rim.setFloatUniform("radius", cornerPx.coerceAtMost(minOf(width, height) / 2f))
    // Light from the top left.
    rim.setFloatUniform("angle", (Math.PI * 1.25).toFloat())
    rim.setFloatUniform("falloff", 2f)
    rim.setColorUniform("color", rimColor)
    rimPaint.shader = rim
    rimPaint.strokeWidth = rimWidthPx
    val inset = rimWidthPx / 2f
    canvas.drawRoundRect(inset, inset, width - inset, height - inset, cornerPx - inset, cornerPx - inset, rimPaint)
  }

  private fun report(now: Level, why: String) {
    if (level == now) return
    level = now
    Log.i(TAG, "glass ${now.wire}: $why (API ${Build.VERSION.SDK_INT}, ${Build.MANUFACTURER} ${Build.MODEL})")
    onGlassState(mapOf("level" to now.wire))
  }
}

/** `#rrggbb` / `#rrggbbaa` to an Android colour (`#aarrggbb`); null for anything else. */
internal fun parseColor(value: String?): Int? {
  if (value == null || !value.startsWith("#")) return null
  val hex = value.substring(1)
  if (hex.length != 6 && hex.length != 8 || !hex.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }) return null
  val rgb = hex.substring(0, 6).toLong(16).toInt()
  val alpha = if (hex.length == 8) hex.substring(6, 8).toInt(16) else 0xff
  return (alpha shl 24) or (rgb and 0xffffff)
}
