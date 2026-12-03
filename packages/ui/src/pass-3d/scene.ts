/**
 * The 3D pass (docs/11, the 3D pass): the plate hanging from its strap, which drops on
 * load, is dragged with the mouse or finger, swings when released and, if thrown, spins
 * and shows its back before slowly turning to the front again. Used by the landing (the
 * header of `/overture/`) and the app, when buying the pass (docs/08, purchase
 * celebration).
 *
 * - **Where**: a transparent canvas inside the zone (the header of `/overture/`), with no
 *   events of its own (`pointer-events: none`): the zone listens and only keeps the gesture
 *   if it starts on the plate (a ray on press). Outside it you select text, click a link or
 *   scroll the page as always.
 * - **Fit**: the plate at rest lands where the image was (the `[data-pass]` box), with the
 *   same width, so swapping one for the other moves nothing. The camera is placed facing the
 *   plate and the canvas is a piece of its view (`setViewOffset`): a pixel on the plate's
 *   plane is a pixel of the page.
 * - **Two modes**: with physics (Rapier, `physics.ts`) or simple (no physics: it turns when
 *   dragged and sways). The simple one is for touch-only screens and for when it can't
 *   sustain 45 fps.
 * - **Saving**: it stops off-screen, with the tab hidden and, with physics, when the plate
 *   comes to rest. Pixel ratio between 1 and 2, no real shadows (a fake one behind) and the
 *   light of a RoomEnvironment generated here.
 */
import {
  CanvasTexture,
  Color,
  NoToneMapping,
  Euler,
  Group,
  LinearMipmapLinearFilter,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  PointLight,
  PerspectiveCamera,
  Plane,
  PlaneGeometry,
  PMREMGenerator,
  Quaternion,
  Raycaster,
  Scene,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
  type Texture,
} from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

import { at, createPlate, slotHeight, Strap } from './geometry.js';
import { sameNumber, type PassNumber } from './number.js';
import type * as PhysicsModuleNs from './physics.js';
import { copySettings, type PassSettings } from './settings.js';
import { createFaces, drawBack, drawFront, NO_GLOW, waitForFonts, type Faces } from './texture.js';

export type PassMode = 'physics' | 'simple';
type PhysicsModule = typeof PhysicsModuleNs;
type Physics = PhysicsModuleNs.Physics;

export interface PassOptions {
  /** Where the canvas goes and where gestures are listened to (relative position). */
  zone: HTMLElement;
  /** The image's box: the plate at rest lands here, with its width. */
  box: HTMLElement;
  mode: PassMode;
  /** With `?modo=`: it stays in that mode even if it runs slow. */
  fixedMode: boolean;
  number: PassNumber;
  /** Drops from above when mounted (by default). When remounting it after losing the context, no. */
  drop?: boolean;
  /**
   * Always hangs from the top of the zone, also on narrow screens (the app, when buying
   * it). Without this, in a single column it hangs from a bit above the box (the landing).
   */
  fromTop?: boolean;
  /** No WebGL when mounting it: the scene has already been removed, the image comes back. */
  onFail: () => void;
  /**
   * The browser took the context away (a tab in the background for a long time, the GPU
   * restarting): the scene has already been removed and it has to be mounted again. Without
   * this, like `alFallar`.
   */
  onContextLost?: () => void;
  /** When the first frame has been painted: the image can be hidden. */
  onReady: () => void;
}

export interface Pass3d {
  readonly settings: PassSettings;
  mode: () => PassMode;
  setNumber: (number: PassNumber) => void;
  /** Where it turns back to: facing front (0) or facing back (π, to check the back). */
  orient: (yaw: number) => void;
  /** Rebuilds everything with the current settings; with `caer`, it drops from above again. */
  rebuild: (drop?: boolean) => void;
  destroy: () => void;
}

interface Fit {
  /** The canvas, in CSS pixels relative to the zone. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Pixels per world unit on the plate's plane. */
  ppu: number;
  /** The canvas edges in the world (the plate at rest, at the origin). */
  left: number;
  right: number;
  top: number;
  bottom: number;
  singleColumn: boolean;
  anchor: Vector3;
  length: number;
}

const DISTANCE = 8;
const INTERACTIVE_SELECTOR =
  'a, button, input, select, textarea, label, summary, [contenteditable]';

/** The fake shadow: a blurred rounded rectangle on a small canvas. */
function shadowTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 320;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // It's drawn outside and only the shadow falls inside: `shadowBlur` works in every browser.
    ctx.shadowColor = '#fff';
    ctx.shadowBlur = 40;
    ctx.shadowOffsetX = 1000;
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.roundRect(52 - 1000, 52, 152, 216, 24);
    ctx.fill();
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

export async function mountPass3d(op: PassOptions): Promise<Pass3d | null> {
  const { zone, box } = op;
  const settings = copySettings();
  const canvas = document.createElement('canvas');
  canvas.className = 'pass-3d__canvas';
  canvas.setAttribute('aria-hidden', 'true');

  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({
      canvas,
      alpha: true,
      antialias: window.devicePixelRatio < 1.5,
      powerPreference: 'low-power',
    });
  } catch {
    return null;
  }
  renderer.setClearColor(0x000000, 0);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = NoToneMapping;
  renderer.setPixelRatio(Math.min(Math.max(window.devicePixelRatio, 1), 2));

  let mode: PassMode = op.mode;
  let physics: Physics | null = null;
  let physicsModule: PhysicsModule | null = null;
  if (mode === 'physics') {
    try {
      physicsModule = await import('./physics.js');
      await physicsModule.initPhysics();
    } catch {
      // No wasm (an old CSP, an odd browser): no physics, but still 3D.
      mode = 'simple';
      physicsModule = null;
    }
  }

  // Fonts before drawing the faces; if they take too long, carry on (they show up when the number changes).
  await Promise.race([waitForFonts(), new Promise((r) => setTimeout(r, 2500))]);

  // --- The scene ---
  const scene = new Scene();
  const pmrem = new PMREMGenerator(renderer);
  const environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();
  scene.environment = environment;
  const camera = new PerspectiveCamera(20, 1, 0.1, 50);
  camera.position.set(0, 0, DISTANCE);
  const keyLight = new PointLight(0xffffff, 1, 0, 2);
  keyLight.position.set(-1.6, 2.2, 3.2);
  scene.add(keyLight);

  const plateGroup = new Group();
  scene.add(plateGroup);
  let faces: Faces | null = null;
  let textures: Record<keyof Faces, CanvasTexture> | null = null;
  let mesh: Mesh | null = null;
  let strap: Strap | null = null;
  let strapMesh: Mesh | null = null;
  const shadowTex = shadowTexture();
  const shadowMaterial = new MeshBasicMaterial({
    map: shadowTex,
    color: 0x000000,
    transparent: true,
    depthWrite: false,
  });
  const shadow = new Mesh(new PlaneGeometry(1, 1), shadowMaterial);
  shadow.renderOrder = -1;
  scene.add(shadow);
  let number = op.number;

  function textureHeight(fit: Fit): number {
    // ~2048 px tall; with a small plate (mobile) half is enough.
    const onScreen = fit.ppu * settings.plate.height * renderer.getPixelRatio();
    return onScreen * 2.2 > 1100 ? 2048 : 1024;
  }

  function siliconeMaterial(
    color: string,
    map: Texture | null,
    glow: Texture | null,
  ): MeshPhysicalMaterial {
    return new MeshPhysicalMaterial({
      color: map ? 0xffffff : color,
      map,
      emissive: glow ? 0xffffff : 0x000000,
      emissiveMap: glow,
      emissiveIntensity: settings.light.textGlow,
      roughness: settings.plate.roughness,
      metalness: 0,
      specularIntensity: 0.35,
      sheen: settings.plate.sheen,
      sheenRoughness: 0.75,
      sheenColor: new Color(0xffffff),
    });
  }

  function buildObjects(fit: Fit): void {
    removeObjects();
    const aspectRatio = settings.plate.width / settings.plate.height;
    faces = createFaces(textureHeight(fit), aspectRatio);
    drawFront(faces.front, settings.plate.color, number);
    drawFront(faces.frontGlow, NO_GLOW, number);
    drawBack(faces.back, settings.plate.color);
    drawBack(faces.backGlow, NO_GLOW);
    const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const texture = (source: HTMLCanvasElement): CanvasTexture => {
      const t = new CanvasTexture(source);
      t.colorSpace = SRGBColorSpace;
      t.anisotropy = anisotropy;
      t.minFilter = LinearMipmapLinearFilter;
      return t;
    };
    textures = {
      front: texture(faces.front),
      back: texture(faces.back),
      frontGlow: texture(faces.frontGlow),
      backGlow: texture(faces.backGlow),
    };
    mesh = new Mesh(createPlate(settings), [
      siliconeMaterial(settings.plate.color, textures.back, textures.backGlow),
      siliconeMaterial(settings.plate.color, textures.front, textures.frontGlow),
      siliconeMaterial(settings.plate.color, null, null),
    ]);
    plateGroup.add(mesh);

    strap = new Strap(
      Math.round(settings.strap.tubeSegments),
      Math.round(settings.strap.sides),
      settings.strap.radius,
    );
    const strapMaterial = new MeshPhysicalMaterial({
      color: settings.strap.color,
      roughness: settings.strap.roughness,
      metalness: 0,
      specularIntensity: 0.35,
      sheen: settings.plate.sheen * 0.4,
      sheenRoughness: 0.7,
      sheenColor: new Color(0xffffff),
    });
    strapMesh = new Mesh(strap.geometry, strapMaterial);
    strapMesh.frustumCulled = false;
    scene.add(strapMesh);
    applyLight();
  }

  function removeObjects(): void {
    if (mesh) {
      plateGroup.remove(mesh);
      mesh.geometry.dispose();
      for (const m of mesh.material as MeshPhysicalMaterial[]) m.dispose();
      mesh = null;
    }
    if (textures) for (const t of Object.values(textures)) t.dispose();
    textures = null;
    if (strapMesh) {
      scene.remove(strapMesh);
      (strapMesh.material as MeshPhysicalMaterial).dispose();
      strapMesh = null;
    }
    strap?.dispose();
    strap = null;
  }

  function applyLight(): void {
    scene.environmentIntensity = settings.light.environment;
    keyLight.intensity = settings.light.key * 18;
    renderer.toneMapping = NoToneMapping;
    const dark = document.documentElement.dataset['theme'] !== 'light';
    shadowMaterial.opacity = dark ? settings.shadow.dark : settings.shadow.light;
    shadowMaterial.color.set(dark ? 0x000000 : 0x1e1e50);
  }

  // --- The fit in the page ---
  let fit: Fit = measure();

  function measure(): Fit {
    const zr = zone.getBoundingClientRect();
    // The image, not the box: the box is the whole column and the image is centred inside.
    const cr = (box.querySelector('img') ?? box).getBoundingClientRect();
    const cx = cr.left - zr.left;
    const cy = cr.top - zr.top;
    const singleColumn = !op.fromTop && window.matchMedia('(max-width: 860px)').matches;
    const ppu = (cr.width * settings.plate.widthInBox) / settings.plate.width;
    const restX = cx + cr.width / 2;
    const restY = cy + cr.height - settings.plate.bottomMargin - (ppu * settings.plate.height) / 2;
    // In two columns, from the top of the zone (just below the header, without crossing it); in
    // one, from a bit above the box. The strap comes in from the top fading in
    // (`pass-3d__canvas` in PaseDeOverture.astro).
    const y = singleColumn ? Math.max(0, cy - 28) : 0;
    const top = (restY - y) / ppu;
    const anchor = new Vector3(0, top + settings.strap.anchorAboveEdge, 0);
    const length = (anchor.y - slotHeight(settings)) * settings.strap.slack;
    // Horizontally, as far as the plate reaches when swinging all the way (the rope plus the
    // plate), so it isn't cut at the canvas edge; in a single column, the whole zone.
    const reach = (length + settings.plate.height) * ppu + 16;
    const x = singleColumn ? 0 : Math.max(0, restX - reach);
    const width = Math.max(1, zr.width - x);
    const height = Math.max(1, cy + cr.height + 56 - y);
    const left = (x - restX) / ppu;
    const right = (x + width - restX) / ppu;
    const bottom = (restY - (y + height)) / ppu;
    return { x, y, width, height, ppu, left, right, top, bottom, singleColumn, anchor, length };
  }

  function applyFit(): void {
    const e = fit;
    canvas.style.left = `${String(e.x)}px`;
    canvas.style.top = `${String(e.y)}px`;
    renderer.setSize(e.width, e.height);
    const halfWidth = Math.max(-e.left, e.right);
    const halfHeight = Math.max(e.top, -e.bottom);
    camera.fov = (2 * Math.atan(halfHeight / DISTANCE) * 180) / Math.PI;
    camera.aspect = halfWidth / halfHeight;
    camera.setViewOffset(
      2 * halfWidth * e.ppu,
      2 * halfHeight * e.ppu,
      (e.left + halfWidth) * e.ppu,
      (halfHeight - e.top) * e.ppu,
      e.width,
      e.height,
    );
    camera.updateProjectionMatrix();
  }

  // --- Each mode's state ---
  const plate = { position: new Vector3(), rotation: new Quaternion() };
  let targetYaw = 0;
  const simple = {
    yaw: 0,
    velocity: 0,
    tilt: 0,
    tiltVelocity: 0,
    /** The entrance: it comes down from above with a spring. */
    height: 0,
    heightVelocity: 0,
    clock: 0,
  };

  function startPhysics(drop: boolean): void {
    physics?.dispose();
    physics = null;
    if (mode !== 'physics' || !physicsModule) return;
    physics = new physicsModule.Physics(settings, {
      anchor: fit.anchor.clone(),
      length: fit.length,
      drop,
    });
    physics.setTargetYaw(targetYaw);
  }

  function startSimple(drop: boolean): void {
    simple.height = drop ? 0.6 : 0;
    simple.heightVelocity = 0;
  }

  function switchToSimple(): void {
    if (mode === 'simple') return;
    // From wherever it was: the yaw it had, and hanging in its place.
    const forward = new Vector3(0, 0, 1).applyQuaternion(plate.rotation);
    simple.yaw = Math.atan2(forward.x, forward.z);
    simple.velocity = 0;
    simple.height = plate.position.y;
    simple.heightVelocity = 0;
    physics?.dispose();
    physics = null;
    mode = 'simple';
    wake();
  }

  // --- The strap: the control points of both strands ---
  const segments = (): number => Math.max(2, Math.round(settings.strap.ropeSegments));
  let control: Vector3[] = [];
  const straightNodes: Vector3[] = [];
  const matrix = new Matrix4();
  const axisX = new Vector3();
  const axisZ = new Vector3();
  const sideways = new Vector3();
  const depth = new Vector3();
  const slotInWorld = new Vector3();

  function strapPoints(nodes: readonly Vector3[]): Vector3[] {
    const k = nodes.length;
    const total = 2 * k + 5;
    if (control.length !== total) control = Array.from({ length: total }, () => new Vector3());
    matrix.compose(plate.position, plate.rotation, new Vector3(1, 1, 1));
    axisX.set(1, 0, 0).applyQuaternion(plate.rotation);
    axisZ.set(0, 0, 1).applyQuaternion(plate.rotation);
    const { separation, radius } = settings.strap;
    const ys = slotHeight(settings);
    const edge = settings.plate.height / 2;
    const front = settings.plate.thickness / 2 + radius * 1.05;
    const local = (target: Vector3, x: number, y: number, z: number): void => {
      target.set(x, y, z).applyMatrix4(matrix);
    };

    let i = 0;
    const next = (): Vector3 => at(control, i++);
    next().copy(fit.anchor);
    // Front strand, on the left: top to bottom. They spread apart as they near the slot.
    for (let j = 0; j < k - 1; j++) {
      const t = (j + 1) / k;
      sideways
        .set(1, 0, 0)
        .lerp(axisX, t)
        .normalize()
        .multiplyScalar(-separation * t);
      depth
        .set(0, 0, 1)
        .lerp(axisZ, t)
        .normalize()
        .multiplyScalar(front * t);
      next().copy(at(nodes, j)).add(sideways).add(depth);
    }
    local(next(), -separation, edge + 0.06, front);
    local(next(), -separation * 0.8, ys + 0.004, front * 0.9);
    // Through the slot, from front to back.
    local(next(), 0, ys - 0.002, 0);
    local(next(), separation * 0.8, ys + 0.004, -front * 0.9);
    local(next(), separation, edge + 0.06, -front);
    // Back strand, on the right: bottom to top.
    for (let j = k - 2; j >= 0; j--) {
      const t = (j + 1) / k;
      sideways
        .set(1, 0, 0)
        .lerp(axisX, t)
        .normalize()
        .multiplyScalar(separation * t);
      depth
        .set(0, 0, 1)
        .lerp(axisZ, t)
        .normalize()
        .multiplyScalar(-front * t);
      next().copy(at(nodes, j)).add(sideways).add(depth);
    }
    next().copy(fit.anchor);
    return control;
  }

  /** Without physics, the rope goes straight from the anchor to the slot. */
  function straightRope(): Vector3[] {
    const k = segments();
    while (straightNodes.length < k) straightNodes.push(new Vector3());
    straightNodes.length = k;
    slotInWorld
      .set(0, slotHeight(settings), 0)
      .applyMatrix4(matrix.compose(plate.position, plate.rotation, new Vector3(1, 1, 1)));
    straightNodes.forEach((node, i) => node.lerpVectors(fit.anchor, slotInWorld, (i + 1) / k));
    return straightNodes;
  }

  // --- Every frame ---
  const euler = new Euler(0, 0, 0, 'YXZ');
  const pivot = new Vector3();
  const forward = new Vector3();

  function advanceSimple(dt: number): void {
    const s = simple;
    const a = settings.simple;
    s.clock += dt;
    if (!drag) {
      // Always towards the nearest front (or the back, if requested).
      const delta = Math.atan2(Math.sin(s.yaw - targetYaw), Math.cos(s.yaw - targetYaw));
      s.yaw = targetYaw + delta;
      s.velocity += (-a.stiffness * delta - a.damping * s.velocity) * dt;
      s.yaw += s.velocity * dt;
      s.tiltVelocity += (-a.stiffness * 1.5 * s.tilt - a.damping * 1.4 * s.tiltVelocity) * dt;
      s.tilt += s.tiltVelocity * dt;
    }
    s.heightVelocity += (-60 * s.height - 9 * s.heightVelocity) * dt;
    s.height += s.heightVelocity * dt;
    const sway = a.sway * Math.sin((s.clock * Math.PI * 2) / a.period);
    euler.set(s.tilt, s.yaw, sway);
    plate.rotation.setFromEuler(euler);
    // It turns around the slot, which hangs in its place.
    const ys = slotHeight(settings);
    pivot.set(0, ys + s.height, 0);
    plate.position.set(0, -ys, 0).applyQuaternion(plate.rotation).add(pivot);
  }

  function paint(): void {
    plateGroup.position.copy(plate.position);
    plateGroup.quaternion.copy(plate.rotation);
    const nodes = physics ? physics.nodes : straightRope();
    strap?.update(strapPoints(nodes));
    // The shadow, behind and a bit lower; narrower if the plate is edge-on.
    forward.set(0, 0, 1).applyQuaternion(plate.rotation);
    const facing = Math.abs(forward.z);
    shadow.position.set(plate.position.x, plate.position.y - settings.shadow.offset, -0.45);
    shadow.scale.set(
      settings.plate.width * 1.5 * (0.25 + 0.75 * facing),
      settings.plate.height * 1.45,
      1,
    );
    renderer.render(scene, camera);
  }

  // --- Loop, pause and measurement ---
  let onScreen = true;
  let visible = document.visibilityState === 'visible';
  let asleep = false;
  let requested = 0;
  let last = 0;
  let destroyed = false;
  let ready = false;
  const startTime = performance.now();
  const sample = { since: 0, frames: 0, previous: 0 };

  function canRun(): boolean {
    return !destroyed && onScreen && visible && !asleep;
  }

  function frame(now: number): void {
    requested = 0;
    if (!canRun()) return;
    const dt = last === 0 ? 1 / 60 : Math.min((now - last) / 1000, 1 / 20);
    last = now;
    if (physics) {
      if (drag) physics.drag(drag.target);
      physics.advance(dt);
      plate.position.copy(physics.plate.position);
      plate.rotation.copy(physics.plate.rotation);
    } else {
      advanceSimple(dt);
    }
    paint();
    if (!ready) {
      ready = true;
      op.onReady();
    }
    measure45(now);
    if (physics && !drag && physics.isAtRest()) {
      asleep = true;
      return;
    }
    requested = requestAnimationFrame(frame);
  }

  /**
   * Below a sustained 45 fps, to simple mode (except with `?modo=`). Only what's painted
   * continuously counts: when the plate comes to rest it stops being painted (and off-screen
   * or with the tab hidden, too), and that time isn't slow frames. It used to count, and when
   * touching it again it thought the machine was slow and switched to simple mode for no
   * reason.
   */
  function measure45(now: number): void {
    if (op.fixedMode || mode !== 'physics') return;
    if (now - startTime < settings.performance.warmupBeforeMeasuring) return;
    const gap = sample.previous === 0 ? 0 : now - sample.previous;
    sample.previous = now;
    // A pause of more than a quarter of a second means it wasn't being painted: start from zero.
    if (gap > 250) sample.since = 0;
    if (sample.since === 0) {
      sample.since = now;
      sample.frames = 0;
      return;
    }
    sample.frames++;
    const elapsed = now - sample.since;
    if (elapsed < settings.performance.window) return;
    const fps = (sample.frames * 1000) / elapsed;
    sample.since = 0;
    if (fps < settings.performance.minFps) switchToSimple();
  }

  function resume(): void {
    if (requested !== 0 || !canRun()) return;
    last = 0;
    sample.since = 0;
    requested = requestAnimationFrame(frame);
  }

  function wake(): void {
    asleep = false;
    resume();
  }

  /** A single frame (the number, the theme or the size changed), even if it's asleep. */
  function repaint(): void {
    if (destroyed) return;
    if (requested === 0) paint();
  }

  // --- Gestures ---
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  const dragPlane = new Plane(new Vector3(0, 0, 1), 0);
  const point = new Vector3();
  let drag: {
    id: number;
    offset: Vector3;
    target: Vector3;
    velocity: Vector3;
    last: Vector3;
    time: number;
    x: number;
    y: number;
    yaw: number;
    tilt: number;
    moved: boolean;
  } | null = null;

  function ray(event: { clientX: number; clientY: number }): boolean {
    const r = canvas.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    ndc.set(
      ((event.clientX - r.left) / r.width) * 2 - 1,
      -((event.clientY - r.top) / r.height) * 2 + 1,
    );
    raycaster.setFromCamera(ndc, camera);
    return true;
  }

  function hitsPlate(event: { clientX: number; clientY: number }): boolean {
    if (!mesh || !ray(event)) return false;
    return raycaster.intersectObject(mesh, false).length > 0;
  }

  function onPlane(event: { clientX: number; clientY: number }, target: Vector3): boolean {
    return ray(event) && raycaster.ray.intersectPlane(dragPlane, target) !== null;
  }

  function clamp(target: Vector3): void {
    // So it can't be taken out of the canvas: half a plate width of margin.
    const e = fit;
    const mx = settings.plate.width / 2;
    const my = settings.plate.height / 2;
    target.x = Math.min(Math.max(target.x, e.left + mx), e.right - mx);
    target.y = Math.min(Math.max(target.y, e.bottom + my), e.top - my);
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (destroyed || drag) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!hitsPlate(event) || !onPlane(event, point)) return;
    event.preventDefault();
    zone.setPointerCapture(event.pointerId);
    drag = {
      id: event.pointerId,
      offset: point.clone().sub(plate.position).setZ(0),
      target: plate.position.clone(),
      velocity: new Vector3(),
      last: point.clone(),
      time: performance.now(),
      x: event.clientX,
      y: event.clientY,
      yaw: simple.yaw,
      tilt: simple.tilt,
      moved: false,
    };
    zone.classList.add('pass-3d--dragging');
    physics?.grab();
    wake();
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (destroyed) return;
    if (!drag) {
      if (event.pointerType === 'mouse') zone.classList.toggle('pass-3d--hover', hitsPlate(event));
      return;
    }
    if (event.pointerId !== drag.id) return;
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 3) drag.moved = true;
    const now = performance.now();
    if (mode === 'physics') {
      if (!onPlane(event, point)) return;
      const dt = Math.max((now - drag.time) / 1000, 1 / 240);
      // The velocity, smoothed: the one it has on release is the throw's.
      const instant = point.clone().sub(drag.last).divideScalar(dt);
      drag.velocity.lerp(instant, 0.5);
      drag.last.copy(point);
      drag.target.copy(point).sub(drag.offset).setZ(0);
      clamp(drag.target);
    } else {
      const dt = Math.max((now - drag.time) / 1000, 1 / 240);
      const a = settings.simple;
      const yaw = drag.yaw + (event.clientX - drag.x) * a.turnPerPixel;
      simple.velocity = simple.velocity * 0.5 + ((yaw - simple.yaw) / dt) * 0.5;
      simple.yaw = yaw;
      simple.tilt = Math.min(
        Math.max(drag.tilt + (event.clientY - drag.y) * a.turnPerPixel * 0.4, -a.maxTilt),
        a.maxTilt,
      );
    }
    drag.time = now;
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (drag?.id !== event.pointerId) return;
    const { moved, velocity } = drag;
    // If the pointer stopped before releasing, there's no throw.
    if (performance.now() - drag.time > 80) velocity.set(0, 0, 0);
    if (mode === 'simple' && performance.now() - drag.time > 80) simple.velocity = 0;
    drag = null;
    zone.classList.remove('pass-3d--dragging');
    if (zone.hasPointerCapture(event.pointerId)) zone.releasePointerCapture(event.pointerId);
    physics?.release(velocity);
    wake();
    if (moved) {
      // The click that comes next isn't for whatever is below (a link, the text).
      zone.addEventListener('click', cancelClick, { capture: true, once: true });
      setTimeout(() => {
        zone.removeEventListener('click', cancelClick, { capture: true });
      }, 0);
    }
  };

  function cancelClick(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
  }

  /** On touch, the gesture is only kept if it starts on the plate; otherwise the page scrolls. */
  const onTouchStart = (event: TouchEvent): void => {
    const touch = event.touches[0];
    if (destroyed || event.touches.length !== 1 || !touch) return;
    if (hitsPlate(touch)) event.preventDefault();
  };

  const onPointerDownOverLink = (event: PointerEvent): void => {
    // On a link or a button that doesn't cover the plate, nothing to do.
    if (
      event.target instanceof Element &&
      event.target.closest(INTERACTIVE_SELECTOR) &&
      !hitsPlate(event)
    )
      return;
    onPointerDown(event);
  };

  zone.addEventListener('pointerdown', onPointerDownOverLink);
  zone.addEventListener('pointermove', onPointerMove);
  zone.addEventListener('pointerup', onPointerUp);
  zone.addEventListener('pointercancel', onPointerUp);
  zone.addEventListener('touchstart', onTouchStart, { passive: false });
  const onPointerLeave = (): void => {
    zone.classList.remove('pass-3d--hover');
  };
  zone.addEventListener('pointerleave', onPointerLeave);

  // --- Observers ---
  const screenObserver = new IntersectionObserver((entries) => {
    onScreen = entries.some((e) => e.isIntersecting);
    resume();
  });
  screenObserver.observe(canvas);

  const onVisibilityChange = (): void => {
    visible = document.visibilityState === 'visible';
    resume();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);

  const themeObserver = new MutationObserver(() => {
    applyLight();
    repaint();
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });

  const sizeObserver = new ResizeObserver(() => {
    const next = measure();
    const changed =
      Math.abs(next.length - fit.length) > 0.01 ||
      Math.abs(next.ppu - fit.ppu) > 0.5 ||
      Math.abs(next.width - fit.width) > 1 ||
      Math.abs(next.height - fit.height) > 1;
    if (!changed) return;
    const rebuildPhysics = Math.abs(next.length - fit.length) > 0.01;
    fit = next;
    applyFit();
    if (rebuildPhysics) startPhysics(false);
    repaint();
    wake();
  });
  sizeObserver.observe(zone);
  sizeObserver.observe(box);

  const onContextLost = (event: Event): void => {
    event.preventDefault();
    destroy();
    (op.onContextLost ?? op.onFail)();
  };
  canvas.addEventListener('webglcontextlost', onContextLost);

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    if (requested !== 0) cancelAnimationFrame(requested);
    requested = 0;
    zone.removeEventListener('pointerdown', onPointerDownOverLink);
    zone.removeEventListener('pointermove', onPointerMove);
    zone.removeEventListener('pointerup', onPointerUp);
    zone.removeEventListener('pointercancel', onPointerUp);
    zone.removeEventListener('pointerleave', onPointerLeave);
    zone.removeEventListener('touchstart', onTouchStart);
    zone.classList.remove('pass-3d--hover', 'pass-3d--dragging');
    document.removeEventListener('visibilitychange', onVisibilityChange);
    screenObserver.disconnect();
    themeObserver.disconnect();
    sizeObserver.disconnect();
    physics?.dispose();
    physics = null;
    removeObjects();
    shadowTex.dispose();
    shadowMaterial.dispose();
    shadow.geometry.dispose();
    environment.dispose();
    renderer.dispose();
    canvas.remove();
  }

  // --- Start ---
  zone.append(canvas);
  applyFit();
  buildObjects(fit);
  const drop = op.drop ?? true;
  startPhysics(drop);
  startSimple(drop);
  if (mode === 'simple') advanceSimple(0);
  resume();

  return {
    settings,
    mode: () => mode,
    setNumber(next) {
      if (sameNumber(next, number)) return;
      number = next;
      if (!faces || !textures) return;
      void waitForFonts().then(() => {
        if (!faces || !textures || destroyed) return;
        drawFront(faces.front, settings.plate.color, number);
        drawFront(faces.frontGlow, NO_GLOW, number);
        textures.front.needsUpdate = true;
        textures.frontGlow.needsUpdate = true;
        repaint();
      });
    },
    orient(yaw) {
      targetYaw = yaw;
      physics?.setTargetYaw(yaw);
      wake();
    },
    rebuild(drop = false) {
      if (destroyed) return;
      fit = measure();
      applyFit();
      buildObjects(fit);
      startPhysics(drop);
      startSimple(drop);
      wake();
    },
    destroy,
  };
}
