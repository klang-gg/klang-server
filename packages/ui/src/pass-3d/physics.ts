/**
 * The pass's physics with Rapier (the idea from the Vercel article, without React): a
 * fixed point above the canvas, a rope of small bodies joined with rope joints and the
 * plate hanging from the last one by a spherical joint at the slot. While dragging, the
 * plate is kinematic and follows the pointer; on release it becomes dynamic again with
 * the velocity it had and a spin if thrown sideways. A gentle torque turns it back to the
 * front.
 *
 * Loaded only in the physics mode (`import()` from scene.ts): Rapier is the heaviest part
 * (the wasm goes inside the JavaScript in the `-compat` package).
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { Quaternion, Vector3 } from 'three';

import { at, slotHeight } from './geometry.js';
import type { PassSettings } from './settings.js';

let initialised: Promise<void> | null = null;

/** Rapier is initialised once (it decodes and compiles the wasm). */
export function initPhysics(): Promise<void> {
  initialised ??= RAPIER.init();
  return initialised;
}

/** What the scene tells the physics: where the anchor is and how long the rope is. */
export interface PhysicsSetup {
  anchor: Vector3;
  length: number;
  /** Whether the plate drops from above (on load) or starts already hanging (on resize). */
  drop: boolean;
}

const STEP = 1 / 120;
const NO_COLLISIONS = 0;

interface BodyState {
  position: Vector3;
  rotation: Quaternion;
}

export class Physics {
  /** What gets painted: the plate and the rope nodes (top to bottom), interpolated. */
  readonly plate: BodyState = { position: new Vector3(), rotation: new Quaternion() };
  readonly nodes: Vector3[];

  private readonly world: RAPIER.World;
  private readonly plateBody: RAPIER.RigidBody;
  private readonly rope: RAPIER.RigidBody[] = [];
  private readonly previous: { plate: BodyState; nodes: Vector3[] };
  private readonly current: { plate: BodyState; nodes: Vector3[] };
  private accumulated = 0;
  private dragging = false;
  private target = new Vector3();
  private stillSince = 0;
  private clock = 0;
  /** Where it turns back to (0, facing front; π, facing back to check the back face). */
  private targetYaw = 0;

  constructor(
    private readonly settings: PassSettings,
    private readonly setup: PhysicsSetup,
  ) {
    const { physics, strap, plate } = settings;
    this.world = new RAPIER.World({ x: 0, y: -physics.gravity, z: 0 });
    this.world.timestep = STEP;
    this.world.numSolverIterations = 8;

    const segments = Math.max(2, Math.round(strap.ropeSegments));
    const segment = setup.length / segments;
    const slot = slotHeight(settings);
    // When dropping, how much the plate needs to go up so all of it is above the top edge of
    // the canvas (which is `anchorAboveEdge` below the anchor): it comes in falling.
    const lift = setup.drop
      ? setup.length + slot + plate.height / 2 - strap.anchorAboveEdge + physics.dropHeight
      : 0;
    const side = setup.drop ? physics.dropSide : 0;

    const anchor = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(setup.anchor.x, setup.anchor.y, 0),
    );
    let previous = anchor;
    for (let i = 1; i <= segments; i++) {
      const f = i / segments;
      // When dropping, the rope starts gathered up: it stretches as it goes taut.
      const y = setup.anchor.y - f * (setup.length - lift);
      const body = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(setup.anchor.x + side * f, y, 0)
          .setLinearDamping(physics.linearDamping)
          .setAngularDamping(physics.angularDamping),
      );
      this.world.createCollider(
        RAPIER.ColliderDesc.ball(0.03).setDensity(12).setCollisionGroups(NO_COLLISIONS),
        body,
      );
      this.join(previous, body, segment);
      this.rope.push(body);
      previous = body;
    }

    const last = at(this.rope, this.rope.length - 1);
    const start = last.translation();
    this.plateBody = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(start.x, start.y - slot, 0)
        .setRotation(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), setup.drop ? 0.35 : 0))
        .setLinearDamping(physics.linearDamping)
        .setAngularDamping(physics.angularDamping),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(plate.width / 2, plate.height / 2, plate.thickness / 2)
        .setDensity(1)
        .setCollisionGroups(NO_COLLISIONS),
      this.plateBody,
    );
    this.world.createImpulseJoint(
      RAPIER.JointData.spherical({ x: 0, y: 0, z: 0 }, { x: 0, y: slot, z: 0 }),
      last,
      this.plateBody,
      true,
    );

    this.nodes = this.rope.map(() => new Vector3());
    const snapshot = (): { plate: BodyState; nodes: Vector3[] } => ({
      plate: { position: new Vector3(), rotation: new Quaternion() },
      nodes: this.rope.map(() => new Vector3()),
    });
    this.previous = snapshot();
    this.current = snapshot();
    this.read(this.current);
    this.read(this.previous);
    this.interpolate(1);
  }

  /** Rope between two bodies: rigid, with a spring if there's bounce (it stretches a bit when falling). */
  private join(a: RAPIER.RigidBody, b: RAPIER.RigidBody, segment: number): void {
    const { bounce } = this.settings.physics;
    const centre = { x: 0, y: 0, z: 0 };
    if (bounce <= 0) {
      this.world.createImpulseJoint(RAPIER.JointData.rope(segment, centre, centre), a, b, true);
      return;
    }
    this.world.createImpulseJoint(
      RAPIER.JointData.rope(segment * (1 + 0.1 * bounce), centre, centre),
      a,
      b,
      true,
    );
    this.world.createImpulseJoint(
      RAPIER.JointData.spring(segment, 260 * (1.2 - bounce), 2.5, centre, centre),
      a,
      b,
      true,
    );
  }

  private read(target: { plate: BodyState; nodes: Vector3[] }): void {
    const t = this.plateBody.translation();
    const r = this.plateBody.rotation();
    target.plate.position.set(t.x, t.y, t.z);
    target.plate.rotation.set(r.x, r.y, r.z, r.w);
    this.rope.forEach((body, i) => {
      const p = body.translation();
      target.nodes[i]?.set(p.x, p.y, p.z);
    });
  }

  private interpolate(alpha: number): void {
    this.plate.position.lerpVectors(
      this.previous.plate.position,
      this.current.plate.position,
      alpha,
    );
    this.plate.rotation.slerpQuaternions(
      this.previous.plate.rotation,
      this.current.plate.rotation,
      alpha,
    );
    this.nodes.forEach((node, i) => {
      node.lerpVectors(at(this.previous.nodes, i), at(this.current.nodes, i), alpha);
    });
  }

  /** Advances `dt` seconds in fixed steps and interpolates what gets painted. */
  advance(dt: number): void {
    this.accumulated = Math.min(this.accumulated + dt, STEP * 8);
    while (this.accumulated >= STEP) {
      this.accumulated -= STEP;
      this.clock += STEP;
      this.read(this.previous);
      this.beforeStep();
      this.world.step();
      this.read(this.current);
    }
    this.interpolate(this.accumulated / STEP);
  }

  private readonly forward = new Vector3();
  private readonly spin = new Quaternion();

  private beforeStep(): void {
    const plate = this.plateBody;
    if (this.dragging) {
      plate.setNextKinematicTranslation(this.target);
      return;
    }
    // Back to the front: a torque around the vertical axis depending on how turned it is.
    const r = plate.rotation();
    this.spin.set(r.x, r.y, r.z, r.w);
    this.forward.set(0, 0, 1).applyQuaternion(this.spin);
    const raw = Math.atan2(this.forward.x, this.forward.z) - this.targetYaw;
    const yaw = Math.atan2(Math.sin(raw), Math.cos(raw));
    const w = plate.angvel();
    const { returnToFront, spinBrake } = this.settings.physics;
    const still =
      Math.abs(yaw) < 1e-3 &&
      Math.abs(w.y) < 1e-3 &&
      plate.linvel().y ** 2 + plate.linvel().x ** 2 < 1e-6;
    if (!still) {
      const acceleration = -returnToFront * yaw - spinBrake * w.y;
      plate.setAngvel({ x: w.x, y: w.y + acceleration * STEP, z: w.z }, true);
      this.stillSince = this.clock;
    }
  }

  /** Whether it's been still for a while: the scene stops painting until something moves it. */
  isAtRest(): boolean {
    if (this.dragging) return false;
    const v = this.plateBody.linvel();
    const w = this.plateBody.angvel();
    const slow = v.x ** 2 + v.y ** 2 + v.z ** 2 < 1e-4 && w.x ** 2 + w.y ** 2 + w.z ** 2 < 1e-4;
    if (!slow) this.stillSince = this.clock;
    return this.clock - this.stillSince > 0.8;
  }

  setTargetYaw(yaw: number): void {
    this.targetYaw = yaw;
    this.stillSince = this.clock;
    this.plateBody.wakeUp();
  }

  grab(): void {
    this.dragging = true;
    const t = this.plateBody.translation();
    this.target.set(t.x, t.y, t.z);
    this.plateBody.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
  }

  /** Moves the plate (its centre) towards here, without exceeding the rope's length. */
  drag(target: Vector3): void {
    const slot = slotHeight(this.settings);
    const { anchor, length } = this.setup;
    // The slot can't get further from the anchor than the rope.
    const dx = target.x - anchor.x;
    const dy = target.y + slot - anchor.y;
    const distance = Math.hypot(dx, dy);
    const max = length * 0.995;
    const scale = distance > max ? max / distance : 1;
    this.target.set(anchor.x + dx * scale, anchor.y + dy * scale - slot, 0);
  }

  release(velocity: Vector3): void {
    if (!this.dragging) return;
    this.dragging = false;
    const { maxThrowSpeed: maxThrow, throwSpin } = this.settings.physics;
    const v = velocity.clone();
    if (v.length() > maxThrow) v.setLength(maxThrow);
    this.plateBody.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    this.plateBody.setLinvel({ x: v.x, y: v.y, z: 0 }, true);
    const w = this.plateBody.angvel();
    this.plateBody.setAngvel({ x: w.x, y: w.y + v.x * throwSpin, z: w.z }, true);
    this.stillSince = this.clock;
  }

  dispose(): void {
    this.world.free();
  }
}
