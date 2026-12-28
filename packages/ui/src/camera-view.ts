import { type Camera, cameraMatrix, IDENTITY, interpolate } from "./camera.ts";

/**
 * Puts the camera on the camera container. The transform is applied through Web Animations, so
 * Chrome's compositor runs a zoom's smoothing, even while the main thread is busy; the smoothing
 * is a function of time, not of frames, so it is the same at any refresh rate. A new target
 * replaces the running animation from where it is now. Nothing outside the container changes.
 */
export type CameraView = {
  /** The camera shown now: mid-way through an animation, where it is at this frame. */
  current(): Camera;
  /** Where the camera is going, or is. */
  target(): Camera;
  /** Goes to `camera` in `durationMs` (0: at once). */
  set(camera: Camera, durationMs: number): void;
  /** Milliseconds left before the camera reaches its target. */
  remaining(): number;
  destroy(): void;
};

/** Above this zoom, images render with `image-rendering: pixelated`, to show crisp pixels. */
export const PIXELATED_ZOOM = 1.5;
/** The attribute that turns pixelated images on, on the camera container. */
export const PIXELATED_ATTRIBUTE = "data-od-pixelated";

/** The smoothing curve: a cubic ease-out. */
const ease = (t: number) => 1 - (1 - t) ** 3;
const SAMPLES = 16;
const EASE_SAMPLES = Array.from({ length: SAMPLES + 1 }, (_, i) => ease(i / SAMPLES));
/** The same curve for the compositor, as the piecewise linear function `sampled` computes. */
const EASING = `linear(${EASE_SAMPLES.map((value) => value.toFixed(5)).join(", ")})`;

/** The curve exactly as the compositor runs it: linear between the samples of `EASING`. */
function sampled(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const at = t * SAMPLES;
  const i = Math.floor(at);
  const a = Number(EASE_SAMPLES[i]!.toFixed(5));
  const b = Number(EASE_SAMPLES[i + 1]!.toFixed(5));
  return a + (b - a) * (at - i);
}

export function createCameraView(layer: HTMLElement): CameraView {
  const dom = layer.ownerDocument;
  let from: Camera = IDENTITY;
  let to: Camera = IDENTITY;
  let start = 0;
  let duration = 0;
  let animation: Animation | null = null;

  /** The time animations run on this frame: the document timeline's. */
  function now(): number {
    const time = dom.timeline?.currentTime;
    return typeof time === "number" ? time : performance.now();
  }

  function valueAt(time: number): Camera {
    if (duration <= 0 || time >= start + duration) return to;
    return interpolate(from, to, sampled((time - start) / duration));
  }

  function apply(): void {
    animation?.cancel();
    animation = null;
    if (typeof layer.animate !== "function") {
      // No Web Animations (tests): the final transform as a style.
      layer.style.transform = cameraMatrix(to);
      return;
    }
    animation = layer.animate(
      [{ transform: cameraMatrix(from) }, { transform: cameraMatrix(to) }],
      { duration, easing: EASING, fill: "forwards" },
    );
    // Started now rather than at the next frame, so `current` and the compositor agree.
    animation.startTime = start;
    // Replacing an animation cancels it, which rejects its `finished`: expected, not an error.
    animation.finished.catch(() => {});
  }

  function markPixelated(camera: Camera): void {
    const pixelated = camera.zoom > PIXELATED_ZOOM;
    if (layer.hasAttribute(PIXELATED_ATTRIBUTE) !== pixelated) {
      layer.toggleAttribute(PIXELATED_ATTRIBUTE, pixelated);
    }
  }

  apply();

  return {
    current: () => valueAt(now()),
    target: () => to,
    set(camera, durationMs) {
      const time = now();
      from = valueAt(time);
      to = camera;
      start = time;
      duration = Math.max(0, durationMs);
      markPixelated(camera);
      apply();
    },
    remaining: () => Math.max(0, start + duration - now()),
    destroy() {
      animation?.cancel();
      animation = null;
    },
  };
}
