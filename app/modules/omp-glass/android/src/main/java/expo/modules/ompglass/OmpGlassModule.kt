package expo.modules.ompglass

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Liquid glass chrome on Android 12+: `OmpGlassTargetView` records the
 * content under the chrome, `OmpGlassView` draws that recording blurred,
 * bent at the rim and lit (Android 13+), behind a bar. Our own small
 * implementation instead of expo-blur's BlurView 3.1.0, so every step is ours
 * to fix, and it reports how it draws (`onGlassState`): the bar falls back
 * to an opaque tint when it cannot blur.
 */
class OmpGlassModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OmpGlass")

    View(GlassTargetView::class) {
      Name("OmpGlassTargetView")
    }

    View(GlassView::class) {
      Name("OmpGlassView")
      Events("onGlassState")

      Prop("targetId") { view: GlassView, id: Int? -> view.setTargetId(id) }
      Prop("radius") { view: GlassView, radius: Float -> view.setRadius(radius) }
      Prop("cornerRadius") { view: GlassView, radius: Float -> view.setCornerRadius(radius) }
      Prop("fill") { view: GlassView, fill: String? -> view.setFill(fill) }
      Prop("refraction") { view: GlassView, dp: Float -> view.setRefraction(dp) }
      Prop("refractionAmount") { view: GlassView, dp: Float -> view.setRefractionAmount(dp) }
      Prop("magnify") { view: GlassView, value: Float -> view.setMagnify(value) }
      Prop("saturation") { view: GlassView, value: Float -> view.setSaturation(value) }
      Prop("rimColor") { view: GlassView, color: String? -> view.setRimColor(color) }
      Prop("rimWidth") { view: GlassView, dp: Float -> view.setRimWidth(dp) }
      Prop("fade") { view: GlassView, fade: String? -> view.setFade(fade) }
    }
  }
}
