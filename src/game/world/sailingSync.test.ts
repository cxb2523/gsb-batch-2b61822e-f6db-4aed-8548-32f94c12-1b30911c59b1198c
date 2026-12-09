import { describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import createWorldPlayer from './worldPlayer';
import getShipSpeed from './shipSpeed';
import { getStepMotion, vectorToCompassIndex } from './worldUtils';
import { resolveSailingEnvironment } from './sailingEnvironment';
import state from '../../state/state';
import getSailor from '../../data/sailorData';
import { directionMap } from '../../input';
import { START_TIME_PASSED } from '../../constants';
import type { Direction, Position } from '../../types';
import type { Ship } from './fleets';
import type { Velocity } from '../../state/state';

/*
  These tests drive the real WorldPlayer, the real ship-speed formula and the
  real wind/current table through a scripted 20-round campaign that repeatedly
  crosses sea areas, flips seasons and docks/casts off. They lock the
  acceptance invariants:
    - the HUD speed/direction are exactly the displacement the ship makes
    - sea-area and season changes refresh the environment
    - a dead tailwind is never slower than a side/cross wind
    - oared ships keep a positive base speed with no wind
    - dock -> cast off re-synchronizes
    - the same path and time progression yields identical values
*/

const tableBytes = new Uint8Array(
  readFileSync(resolve(process.cwd(), 'src/data/assets/windsCurrent.wasm')),
);

vi.mock('../../assets', () => ({
  default: {
    data: () => tableBytes,
    images: () => undefined,
    indicators: () => '',
  },
}));

const captainSailor = getSailor('1');

vi.mock('../../state/selectors', () => ({
  getCaptain: () => captainSailor,
}));

const hudCalls: { speed: number[]; direction: number[] } = {
  speed: [],
  direction: [],
};

vi.mock('../../state/updateInterface', () => ({
  default: {
    indicators: vi.fn(),
    playerFleetDirection: vi.fn((direction: number) =>
      hudCalls.direction.push(direction),
    ),
    playerFleetSpeed: vi.fn((speed: number) => hudCalls.speed.push(speed)),
    general: vi.fn(),
    dayAtSea: vi.fn(),
    provisions: vi.fn(),
    fade: vi.fn(),
  },
}));

const DAY_MINUTES = 1440;
const ROUNDS = 20;
const STEPS_PER_ROUND = 40;

const GALEAS: Ship = {
  id: '22', // La Reale, an oared galley with sail type 4
  name: 'La Reale',
  crew: 30,
  cargo: [],
  durability: 60,
};

const BALSA: Ship = {
  id: '1', // Balsa, sail type 5
  name: 'Balsa',
  crew: 5,
  cargo: [],
  durability: 30,
};

const OAR_GALLEY: Ship = {
  id: '19', // Light Galley (hasOars => id >= 19)
  name: 'Light Galley',
  crew: 5,
  cargo: [],
  durability: 30,
};

const last = <T>(values: T[]): T => values[values.length - 1];

const seasonTime = (summer: boolean) =>
  (summer ? 30 : 210) * DAY_MINUTES + START_TIME_PASSED;

interface TraceStep {
  round: number;
  step: number;
  seaArea: number;
  isSummer: boolean;
  wind: Velocity;
  current: Velocity;
  heading: Direction;
  moved: Position;
  hudSpeed: number;
  hudDirection: number;
}

/*
  Mirrors WorldCharacters.update one movement boundary at a time: commit the
  previous destination, mirror the live position into fleet state, resolve the
  environment from position+date, recompute speed, then move.
 */
const runCampaign = (flagship: Ship = GALEAS) => {
  state.timePassed = START_TIME_PASSED;
  state.fleets['1'].ships = [flagship];
  state.fleets['1'].position = { x: 200, y: 200 };
  state.mates = [{ sailorId: '1', role: 0 }];
  state.wind = { direction: 0, speed: 0 };
  state.current = { direction: 0, speed: 0 };
  state.playerFleet = { direction: 8, speed: 0 };

  hudCalls.speed.length = 0;
  hudCalls.direction.length = 0;

  const player = createWorldPlayer({ x: 200, y: 200 }, 0, 'n');
  const trace: TraceStep[] = [];

  for (let round = 0; round < ROUNDS; round += 1) {
    const firstHeading: Direction = round % 2 === 0 ? 'e' : 'w';

    // Dock: the world loop clears the heading, the HUD speed drops to 0.
    player.setHeading('');
    player.updateSpeed();
    expect(last(hudCalls.speed)).toEqual(0);

    // Cast off again at the start of every round with a fresh date.
    const startSummer = round % 2 === 0;
    state.timePassed = seasonTime(startSummer);
    player.setHeading(firstHeading);

    for (let step = 0; step < STEPS_PER_ROUND; step += 1) {
      // Mid-round season switch (the round crosses a season boundary).
      if (step === 20) {
        state.timePassed = seasonTime(!startSummer);
      }

      const heading: Direction = step < 30 ? firstHeading : 'n';
      player.setHeading(heading);

      player.update();
      state.fleets['1'].position = player.position();

      const env = resolveSailingEnvironment(
        state.fleets['1'].position,
        state.timePassed,
      );
      state.seaArea = env.seaArea;
      state.wind = env.wind;
      state.current = env.current;

      player.updateSpeed();

      const before = player.position();
      player.move(heading, () => false);
      const after = player.destination() as Position;

      trace.push({
        round,
        step,
        seaArea: env.seaArea,
        isSummer: env.isSummer,
        wind: { ...env.wind },
        current: { ...env.current },
        heading,
        moved: {
          x: after.x - before.x,
          y: after.y - before.y,
        },
        hudSpeed: last(hudCalls.speed),
        hudDirection: last(hudCalls.direction),
      });
    }
  }

  return { player, trace };
};

describe('20-round sailing synchronization campaign', () => {
  test('the HUD is exactly the displacement the ship makes', () => {
    const { trace } = runCampaign();

    expect(trace.length).toEqual(ROUNDS * STEPS_PER_ROUND);

    for (const sample of trace) {
      const movedSpeed = Math.hypot(sample.moved.x, sample.moved.y) * 40;

      expect(Number.isFinite(sample.hudSpeed)).toBe(true);
      expect(Number.isFinite(sample.moved.x)).toBe(true);
      expect(Number.isFinite(sample.moved.y)).toBe(true);

      // The speed readout is exactly the per-step displacement rate.
      expect(sample.hudSpeed).toBeCloseTo(movedSpeed, 10);

      // Direction matches the actual displacement, not just the heading.
      if (movedSpeed > 0) {
        expect(sample.hudDirection).toEqual(vectorToCompassIndex(sample.moved));
      }
    }
  });

  test('crosses multiple sea areas and both seasons', () => {
    const { trace } = runCampaign();

    expect(new Set(trace.map((s) => s.seaArea)).size).toBeGreaterThanOrEqual(3);
    expect(new Set(trace.map((s) => s.isSummer))).toEqual(
      new Set([true, false]),
    );

    // Each round makes real progress instead of stalling.
    for (let round = 0; round < ROUNDS; round += 1) {
      const samples = trace.filter((s) => s.round === round);
      const moved = samples.reduce(
        (total, s) => total + Math.abs(s.moved.x) + Math.abs(s.moved.y),
        0,
      );

      expect(moved).toBeGreaterThan(0);
    }
  });

  test('is fully reproducible: two identical campaigns produce identical traces', () => {
    const first = runCampaign();
    const second = runCampaign();

    expect(second.trace).toEqual(first.trace);
    expect(second.player.position()).toEqual(first.player.position());
  });

  test('dock clears the displayed speed and casting off resumes it', () => {
    const { trace } = runCampaign();

    const stopped = hudCalls.speed.filter((s) => s === 0).length;
    expect(stopped).toBeGreaterThanOrEqual(ROUNDS);

    // Every sailing sample keeps a positive ground speed: no stalls after
    // repeated dock -> sail cycles.
    expect(trace.every((s) => s.hudSpeed > 0)).toBe(true);
  });
});

describe('wind direction consistency (real ship data)', () => {
  const speedForWindDirection = (
    ship: Ship,
    heading: Direction,
    windDirection: number,
    windSpeed: number,
  ) =>
    getShipSpeed(ship, captainSailor, directionMap[heading], {
      direction: windDirection,
      speed: windSpeed,
    });

  test('a dead tailwind is never slower than a side or cross wind', () => {
    // Every sail type in shipData, checked at several wind speeds.
    for (const shipId of ['1', '2', '3', '4', '5', '6', '7', '9']) {
      const ship: Ship = {
        id: shipId,
        name: 'Test',
        crew: 20,
        cargo: [],
        durability: 50,
      };

      for (const windSpeed of [1, 3, 5, 7]) {
        const tailwind = speedForWindDirection(ship, 'n', 0, windSpeed);
        const sideTailwind = speedForWindDirection(ship, 'n', 1, windSpeed);
        const crosswind = speedForWindDirection(ship, 'n', 2, windSpeed);
        const headwind = speedForWindDirection(ship, 'n', 4, windSpeed);

        expect(tailwind).toBeGreaterThanOrEqual(sideTailwind);
        expect(sideTailwind).toBeGreaterThanOrEqual(crosswind);
        expect(crosswind).toBeGreaterThanOrEqual(headwind);
      }
    }
  });

  test('sailing into the wind is slower than running with it', () => {
    const tailwind = speedForWindDirection(BALSA, 'n', 0, 3);
    const headwind = speedForWindDirection(BALSA, 'n', 4, 3);

    expect(tailwind).toBeGreaterThan(headwind);
    expect(tailwind).toBeGreaterThan(0);
  });

  test('the HUD speed tracks the wind-angle formula immediately', () => {
    state.fleets['1'].ships = [BALSA];
    state.mates = [{ sailorId: '1', role: 0 }];
    state.fleets['1'].position = { x: 0, y: 0 };

    const player = createWorldPlayer({ x: 0, y: 0 }, 0, 'n');

    for (const windDirection of [0, 1, 2, 3, 4]) {
      state.wind = { direction: windDirection, speed: 5 };
      state.current = { direction: 0, speed: 0 };

      // Change the heading away and back so previously cached values cannot
      // mask a stale recomputation.
      player.setHeading('e');
      player.setHeading('n');
      player.updateSpeed();

      const expected = getShipSpeed(
        BALSA,
        captainSailor,
        directionMap['n'],
        state.wind,
      );

      expect(last(hudCalls.speed)).toBeCloseTo(expected, 10);
      // With no current, the resultant direction is the heading for every
      // wind direction (wind only changes the speed magnitude).
      expect(last(hudCalls.direction)).toEqual(directionMap['n']);
    }
  });
});

describe('oared ships in zero wind', () => {
  test('an oared galley keeps a positive base speed and moves', () => {
    state.fleets['1'].ships = [OAR_GALLEY];
    state.mates = [{ sailorId: '1', role: 0 }];
    state.fleets['1'].position = { x: 100, y: 100 };
    state.wind = { direction: 0, speed: 0 };
    state.current = { direction: 0, speed: 0 };

    const player = createWorldPlayer({ x: 100, y: 100 }, 0, 'n');
    player.setHeading('n');
    player.updateSpeed();

    const expected = getShipSpeed(OAR_GALLEY, captainSailor, 0, {
      direction: 0,
      speed: 0,
    });

    // shipSpeed applies the oar minimum wind speed of 3.
    expect(expected).toBeGreaterThan(0);
    expect(last(hudCalls.speed)).toBeCloseTo(expected, 10);

    const before = player.position();
    player.move('n', () => false);
    const destination = player.destination() as Position;

    expect(destination.y).toBeLessThan(before.y);
    expect(destination.y - before.y).toBeCloseTo(-expected / 40, 10);

    player.update();
    expect(player.position().y).toBeCloseTo(destination.y, 12);
  });
});

describe('movement and readout share one motion vector', () => {
  test('the destination equals position + propulsion + current drift', () => {
    state.fleets['1'].ships = [GALEAS];
    state.mates = [{ sailorId: '1', role: 0 }];
    state.fleets['1'].position = { x: 500, y: 500 };
    state.wind = { direction: 2, speed: 6 }; // east wind
    state.current = { direction: 1, speed: 3 }; // NE current

    const player = createWorldPlayer({ x: 500, y: 500 }, 0, 'e');
    player.setHeading('e');
    player.updateSpeed();

    const propulsion = getShipSpeed(
      GALEAS,
      captainSailor,
      directionMap['e'],
      state.wind,
    );
    const motion = getStepMotion('e', propulsion, state.current);

    const start = player.position();
    player.move('e', () => false);
    const destination = player.destination() as Position;

    expect(destination.x - start.x).toBeCloseTo(motion.x, 10);
    expect(destination.y - start.y).toBeCloseTo(motion.y, 10);
  });
});
