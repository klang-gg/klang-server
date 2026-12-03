/**
 * Everything that can be tuned in the 3D pass, in one place (docs/11, Overture Pass, the
 * 3D pass). Measurements are in world units: the plate is 0.72 × 1 and the scene is fit
 * into the page so the plate at rest lands where the image was.
 *
 * With `?debug` in development, depurar.ts shows a panel (lil-gui) that changes these same
 * values live; in production that panel doesn't exist.
 */
export const PASS_SETTINGS = {
  plate: {
    width: 0.72,
    height: 1,
    /** The card's thickness, rounded edges included: rigid silicone. */
    thickness: 0.032,
    /** The corner radius, in plan view. */
    radius: 0.085,
    /** The slot at the top, where the strap goes through (centre from the top edge). */
    slot: { width: 0.2, height: 0.048, fromTop: 0.074 },
    /** The image's indigo, which is the brand violet (`--brand`, docs/08). */
    color: '#5f5ffc',
    roughness: 0.62,
    /** The silicone's soft sheen on the edges (MeshPhysicalMaterial's `sheen`). */
    sheen: 0.2,
    /** How much of the image box's width the plate at rest takes up. */
    widthInBox: 0.84,
    /** How much is left between the plate's bottom edge and the box's, in pixels. */
    bottomMargin: 8,
  },
  strap: {
    /** The tube's radius: thick, round silicone. */
    radius: 0.021,
    /** The same blue, a bit lighter. */
    color: '#6f72ff',
    roughness: 0.75,
    /** How far apart the two strands spread as they leave the slot (half, in units). */
    separation: 0.052,
    /** Above the canvas edge: the point it hangs from is never seen. */
    anchorAboveEdge: 0.35,
    /** How much longer than the distance at rest (1 = taut when hanging). */
    slack: 1,
    /** Bodies of the rope (more, smoother and more expensive). */
    ropeSegments: 5,
    /** Tube points along and around. */
    tubeSegments: 140,
    sides: 12,
  },
  physics: {
    gravity: 18,
    /** Damping of the plate and the rope: how long it takes to stop. */
    linearDamping: 1.6,
    angularDamping: 2.2,
    /**
     * Rope elasticity (0-1). With 0 the rope is rigid and the bounce on falling is the one
     * from the Vercel article: the plate pulls on the rope as it goes taut and rises a bit.
     * Above that, each segment carries a spring and stretches: it bounces more and takes
     * longer to stop.
     */
    bounce: 0,
    /** The force with which it turns back to the front (rad/s² per radian). */
    returnToFront: 7,
    /** Brake on the spin around the vertical axis, on top of the damping. */
    spinBrake: 1.1,
    /** How much it spins when thrown sideways (rad/s per unit/s). */
    throwSpin: 3.2,
    /** The maximum velocity on release, in units/s. */
    maxThrowSpeed: 6,
    /**
     * On load, the whole plate starts above the canvas's top edge: you don't see it appear,
     * it comes in already falling. This is how far above that edge, in units.
     */
    dropHeight: 0.25,
    /** A bit to the side, so it arrives swaying. */
    dropSide: 0.28,
  },
  simple: {
    /** The sway: amplitude (rad) and period (s). */
    sway: 0.035,
    period: 4.2,
    /** How much it turns per dragged pixel. */
    turnPerPixel: 0.012,
    maxTilt: 0.35,
    /** The spring that brings it back to the front on release. */
    stiffness: 18,
    damping: 4.5,
  },
  light: {
    /** The environment light (RoomEnvironment, generated here: nothing external). */
    environment: 0.32,
    /** A close light at the top left: the edge reads and the face gets a soft gradient. */
    key: 0.42,
    /** The text's and the K's own light, so they read white (0, without it). */
    textGlow: 0.35,
  },
  shadow: {
    /** The fake shadow behind the plate: opacity in dark and in light. */
    dark: 0.5,
    light: 0.2,
    offset: 0.06,
  },
  performance: {
    /** Below this, sustained, it switches to simple mode. */
    minFps: 45,
    /** How long to wait for it to settle before measuring, and the measurement window (ms). */
    warmupBeforeMeasuring: 2500,
    window: 3000,
  },
};

export type PassSettings = typeof PASS_SETTINGS;

/** A copy that can be touched without changing the one above (the debug panel writes to it). */
export function copySettings(): PassSettings {
  return structuredClone(PASS_SETTINGS);
}
