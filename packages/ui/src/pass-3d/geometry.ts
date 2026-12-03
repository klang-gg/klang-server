/**
 * The pass's shape: the plate (a rectangle with very round corners, with rounded edges
 * along its thickness and the slot at the top) and the strap (a tube of uniform thickness
 * rebuilt every frame along a smooth curve).
 */
import {
  BufferAttribute,
  BufferGeometry,
  CatmullRomCurve3,
  DynamicDrawUsage,
  ExtrudeGeometry,
  Path,
  Shape,
  Vector3,
} from 'three';

import type { PassSettings } from './settings.js';

/** A rounded rectangle centred on the origin, as an outline or as a hole. */
function roundedRect<T extends Path>(
  shape: T,
  cx: number,
  cy: number,
  width: number,
  height: number,
  radius: number,
): T {
  const r = Math.min(radius, width / 2, height / 2);
  const x = cx - width / 2;
  const y = cy - height / 2;
  shape.moveTo(x + r, y);
  shape.lineTo(x + width - r, y);
  shape.absarc(x + width - r, y + r, r, -Math.PI / 2, 0, false);
  shape.lineTo(x + width, y + height - r);
  shape.absarc(x + width - r, y + height - r, r, 0, Math.PI / 2, false);
  shape.lineTo(x + r, y + height);
  shape.absarc(x + r, y + height - r, r, Math.PI / 2, Math.PI, false);
  shape.lineTo(x, y + r);
  shape.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5, false);
  return shape;
}

/** An element that must be there: the index is computed within the list. */
export function at<T>(list: readonly T[], i: number): T {
  const value = list[i];
  if (value === undefined) throw new RangeError(`missing element ${String(i)}`);
  return value;
}

/** Where the slot is, in the plate's coordinates (plate centre at the origin). */
export function slotHeight(a: PassSettings): number {
  return a.plate.height / 2 - a.plate.slot.fromTop;
}

/**
 * The plate, with three material groups: 0 the back, 1 the front and 2 the edge. The
 * faces carry planar UVs over the plate's whole rectangle (the back mirrored, because
 * it's seen from behind), so the textures are drawn with their measurements and nothing
 * more.
 */
export function createPlate(a: PassSettings): BufferGeometry {
  const { width, height, thickness, radius, slot } = a.plate;
  // The bevel is the round edge: it grows outwards from the outline and inwards from the hole.
  const bevel = thickness * 0.42;
  const depth = Math.max(thickness - 2 * bevel, 0.001);
  const shape = roundedRect(
    new Shape(),
    0,
    0,
    width - 2 * bevel,
    height - 2 * bevel,
    radius - bevel,
  );
  shape.holes.push(
    roundedRect(
      new Path(),
      0,
      slotHeight(a),
      slot.width + 2 * bevel,
      slot.height + 2 * bevel,
      (slot.height + 2 * bevel) / 2,
    ),
  );
  const geometry = new ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 6,
    curveSegments: 18,
  });
  geometry.translate(0, 0, -depth / 2);

  const positions = geometry.getAttribute('position');
  const uv = new Float32Array(positions.count * 2);
  for (let i = 0; i < positions.count; i++) {
    const u = (positions.getX(i) + width / 2) / width;
    uv[i * 2] = positions.getZ(i) < 0 ? 1 - u : u;
    uv[i * 2 + 1] = (positions.getY(i) + height / 2) / height;
  }
  geometry.setAttribute('uv', new BufferAttribute(uv, 2));

  // ExtrudeGeometry puts both caps in group 0 (the back one first) and the edge in 1.
  const [caps, edge] = geometry.groups;
  if (caps && edge) {
    const half = caps.count / 2;
    geometry.clearGroups();
    const firstZ = positions.getZ(caps.start);
    const [back, front] = firstZ < 0 ? [0, 1] : [1, 0];
    geometry.addGroup(caps.start, half, back);
    geometry.addGroup(caps.start + half, half, front);
    geometry.addGroup(edge.start, edge.count, 2);
  }
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * The strap: a tube following a Catmull-Rom curve through the points it's given. The
 * geometry is created once with its size and every frame only positions and normals are
 * rewritten (parallel-transport frames, so the tube doesn't twist).
 */
export class Strap {
  readonly geometry = new BufferGeometry();
  private readonly curve = new CatmullRomCurve3([], false, 'centripetal');
  private readonly positions: Float32Array;
  private readonly normals: Float32Array;
  private readonly points: Vector3[];
  private readonly t = new Vector3();
  private readonly n = new Vector3();
  private readonly b = new Vector3();
  private readonly helper = new Vector3();

  constructor(
    private readonly segments: number,
    private readonly sides: number,
    public radius: number,
  ) {
    const vertices = (segments + 1) * (sides + 1);
    this.positions = new Float32Array(vertices * 3);
    this.normals = new Float32Array(vertices * 3);
    this.points = Array.from({ length: segments + 1 }, () => new Vector3());
    const indices: number[] = [];
    for (let i = 0; i < segments; i++) {
      for (let j = 0; j < sides; j++) {
        const a = i * (sides + 1) + j;
        const b = (i + 1) * (sides + 1) + j;
        // Counter-clockwise seen from outside (the normal pointing outwards).
        indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
    this.geometry.setIndex(indices);
    this.geometry.setAttribute(
      'position',
      new BufferAttribute(this.positions, 3).setUsage(DynamicDrawUsage),
    );
    this.geometry.setAttribute(
      'normal',
      new BufferAttribute(this.normals, 3).setUsage(DynamicDrawUsage),
    );
  }

  /** Rebuilds the tube through these control points (in world space). */
  update(control: readonly Vector3[]): void {
    this.curve.points = control as Vector3[];
    this.curve.updateArcLengths();
    const { segments, sides, points, t, n, b, helper } = this;
    for (let i = 0; i <= segments; i++) this.curve.getPointAt(i / segments, points[i]);

    for (let i = 0; i <= segments; i++) {
      const previous = at(points, Math.max(i - 1, 0));
      const next = at(points, Math.min(i + 1, segments));
      t.subVectors(next, previous);
      if (t.lengthSq() < 1e-12) t.set(0, 1, 0);
      t.normalize();
      if (i === 0) {
        // Any normal perpendicular to the tangent to start with.
        helper.set(0, 0, 1);
        if (Math.abs(t.z) > 0.9) helper.set(1, 0, 0);
        n.crossVectors(t, helper).normalize();
      } else {
        // Parallel transport: the previous normal, minus its component along the tangent.
        n.addScaledVector(t, -n.dot(t));
        if (n.lengthSq() < 1e-12) n.crossVectors(t, helper.set(0, 0, 1));
        n.normalize();
      }
      b.crossVectors(t, n);
      const centre = at(points, i);
      for (let j = 0; j <= sides; j++) {
        const angle = (j / sides) * Math.PI * 2;
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        const k = (i * (sides + 1) + j) * 3;
        const nx = c * n.x + s * b.x;
        const ny = c * n.y + s * b.y;
        const nz = c * n.z + s * b.z;
        this.normals[k] = nx;
        this.normals[k + 1] = ny;
        this.normals[k + 2] = nz;
        this.positions[k] = centre.x + this.radius * nx;
        this.positions[k + 1] = centre.y + this.radius * ny;
        this.positions[k + 2] = centre.z + this.radius * nz;
      }
    }
    const position = this.geometry.getAttribute('position');
    const normal = this.geometry.getAttribute('normal');
    position.needsUpdate = true;
    normal.needsUpdate = true;
    this.geometry.computeBoundingSphere();
  }

  dispose(): void {
    this.geometry.dispose();
  }
}
