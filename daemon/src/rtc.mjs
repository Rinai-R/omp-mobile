import { createRequire } from "node:module";

// HostServerConnection advertises WebRTC based on the presence of the provider,
// before it calls it. Resolve the optional native binding before that first hello.
export function loadRtcFactoryProvider(logger, load = createRequire(import.meta.url)) {
  if (process.env.OMP_MOBILE_FORCE_RELAY === "1") return undefined;
  let RTCPeerConnection;
  try {
    ({ RTCPeerConnection } = load("@roamhq/wrtc"));
    if (typeof RTCPeerConnection !== "function") throw new Error("Missing RTCPeerConnection");
  } catch {
    logger.warn("WebRTC unavailable (@roamhq/wrtc), using relay only");
    return undefined;
  }

  const factory = {
    create({ iceServers = [], iceTransportPolicy = "all" }) {
      try {
        return new RTCPeerConnection({ iceServers, iceTransportPolicy });
      } catch (error) {
        if (!iceServers.length) throw error;
        // Some relays return ICE URLs the native backend rejects. Keep host
        // candidates available and leave negotiation/fallback to the host.
        logger.warn("WebRTC rejected server ICE configuration, trying local candidates");
        return new RTCPeerConnection({ iceTransportPolicy });
      }
    },
  };
  return async () => factory;
}
