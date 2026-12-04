package expo.modules.ompglass

/*
 * The AGSL of the liquid glass. The rounded-rect SDF, its gradient and the
 * circle-map refraction profile are adapted from Kyant's AndroidLiquidGlass
 * (backdrop/internal/Shaders.kt, Copyright 2025 Kyant, Apache License 2.0).
 */

private const val ROUNDED_RECT_SDF = """
float sdRoundedRect(float2 coord, float2 halfSize, float radius) {
    float2 cornerCoord = abs(coord) - (halfSize - float2(radius));
    float outside = length(max(cornerCoord, 0.0)) - radius;
    float inside = min(max(cornerCoord.x, cornerCoord.y), 0.0);
    return outside + inside;
}

float2 gradSdRoundedRect(float2 coord, float2 halfSize, float radius) {
    float2 cornerCoord = abs(coord) - (halfSize - float2(radius));
    if (cornerCoord.x >= 0.0 || cornerCoord.y >= 0.0) {
        return sign(coord) * normalize(max(cornerCoord, 0.0));
    }
    float gradX = step(cornerCoord.y, cornerCoord.x);
    return sign(coord) * float2(gradX, 1.0 - gradX);
}
"""

/**
 * The glass body, over the blurred copy (`content`): within `height` of the
 * rim the samples bend inward along the surface normal, so what is under the
 * edge is pulled in and compressed, as through a drop of water; the middle
 * is magnified by `magnify` (1: not at all). `offset` is where the glass
 * starts in the copy (the copy runs past it by a margin).
 */
internal const val LENS_SHADER = """
uniform shader content;
uniform float2 size;
uniform float2 offset;
uniform float radius;
uniform float height;
uniform float amount;
uniform float magnify;

$ROUNDED_RECT_SDF

float circleMap(float x) {
    return 1.0 - sqrt(1.0 - x * x);
}

half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float2 centered = (coord - offset) - halfSize;
    float2 source = offset + halfSize + centered / magnify;
    float sd = sdRoundedRect(centered, halfSize, radius);
    if (-sd >= height) {
        return content.eval(source);
    }
    sd = min(sd, 0.0);
    float d = circleMap(1.0 - -sd / height) * amount;
    float gradRadius = min(radius * 1.5, min(halfSize.x, halfSize.y));
    float2 grad = normalize(gradSdRoundedRect(centered, halfSize, gradRadius));
    return content.eval(source - d * grad);
}
"""

/**
 * The rim light: strongest where the edge faces the light (`angle`, from the
 * top left) and the opposite edge, falling off with `falloff`; drawn as a
 * thin stroke along the rim.
 */
internal const val RIM_SHADER = """
uniform float2 size;
uniform float radius;
uniform float angle;
uniform float falloff;
layout(color) uniform half4 color;

$ROUNDED_RECT_SDF

half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float2 centered = coord - halfSize;
    float gradRadius = min(radius * 1.5, min(halfSize.x, halfSize.y));
    float2 grad = gradSdRoundedRect(centered, halfSize, gradRadius);
    float d = dot(grad, float2(cos(angle), sin(angle)));
    return color * pow(abs(d), falloff);
}
"""
