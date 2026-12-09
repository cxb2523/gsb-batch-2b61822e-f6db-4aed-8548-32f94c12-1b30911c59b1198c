import { describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  resolveSailingEnvironment,
  environmentsEqual,
} from './sailingEnvironment';
import { START_DATE, START_TIME_PASSED } from '../../constants';
import { getIsSummer } from './windCurrent';

const windsCurrentData = new Uint8Array(
  readFileSync(resolve(process.cwd(), 'src/data/assets/windsCurrent.wasm')),
);

vi.mock('../../assets', () => ({
  default: {
    data: () => windsCurrentData,
    images: () => undefined,
    indicators: () => '',
  },
}));

const DAY_MINUTES = 1440;

describe('resolveSailingEnvironment', () => {
  test('resolves Lisbon (area 131) summer wind and current from the table', () => {
    const env = resolveSailingEnvironment(
      { x: 840, y: 358 },
      START_TIME_PASSED,
    );

    expect(env.seaArea).toEqual(131);
    expect(env.isSummer).toEqual(true);
    expect(env.wind).toEqual({ direction: 4, speed: 5 });
    expect(env.current).toEqual({ direction: 4, speed: 2 });
  });

  test('uses the winter wind segment after crossing the season boundary', () => {
    // 137 days after 1522-05-17 is 1522-10-01, when summer ends.
    const winterTimePassed = 137 * DAY_MINUTES + START_TIME_PASSED;

    expect(getIsSummer(START_DATE, winterTimePassed)).toEqual(false);

    const env = resolveSailingEnvironment({ x: 840, y: 358 }, winterTimePassed);

    expect(env.isSummer).toEqual(false);
    expect(env.wind).toEqual({ direction: 1, speed: 5 });
    // Current data has no seasonal segment, so it stays area-based.
    expect(env.current).toEqual({ direction: 4, speed: 2 });
  });

  test('resolves a different sea area after crossing a boundary', () => {
    const env = resolveSailingEnvironment(
      { x: 1000, y: 500 },
      START_TIME_PASSED,
    );

    // floor(1000/72)=13, floor(500/72)=6 -> 13 + 6*30 = 193
    expect(env.seaArea).toEqual(193);
    expect(env.wind.direction).toEqual(windsCurrentData[193]);
    expect(env.wind.speed).toEqual(windsCurrentData[450 + 193]);
    expect(env.current.direction).toEqual(windsCurrentData[1800 + 193]);
    expect(env.current.speed).toEqual(windsCurrentData[2250 + 193]);
  });

  test('is a pure deterministic function of position and time', () => {
    const position = { x: 1234.5, y: 678.9 };
    const timePassed = 50 * DAY_MINUTES + 123;

    const randomSpy = vi.spyOn(Math, 'random');
    const first = resolveSailingEnvironment(position, timePassed);
    const second = resolveSailingEnvironment(position, timePassed);
    const third = resolveSailingEnvironment({ ...position }, timePassed);

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(randomSpy).not.toHaveBeenCalled();
    randomSpy.mockRestore();
  });

  test('every one of the 450 areas yields in-range wind and current values', () => {
    for (let area = 0; area < 450; area += 1) {
      // Place the position inside the area's column/row cell.
      const position = {
        x: (area % 30) * 72 + 10,
        y: Math.floor(area / 30) * 72 + 10,
      };

      const summer = resolveSailingEnvironment(position, START_TIME_PASSED);
      const winter = resolveSailingEnvironment(
        position,
        200 * DAY_MINUTES + START_TIME_PASSED,
      );

      for (const env of [summer, winter]) {
        expect(env.wind.direction).toBeGreaterThanOrEqual(0);
        expect(env.wind.direction).toBeLessThanOrEqual(7);
        expect(env.wind.speed).toBeGreaterThanOrEqual(1);
        expect(env.wind.speed).toBeLessThanOrEqual(7);
        expect(env.current.direction).toBeGreaterThanOrEqual(0);
        expect(env.current.direction).toBeLessThanOrEqual(7);
        expect(env.current.speed).toBeGreaterThanOrEqual(0);
        expect(env.current.speed).toBeLessThanOrEqual(5);
      }

      expect(summer.seaArea).toEqual(area);
      expect(winter.seaArea).toEqual(area);
    }
  });

  test('environmentsEqual compares every synchronized field', () => {
    const env = resolveSailingEnvironment(
      { x: 840, y: 358 },
      START_TIME_PASSED,
    );

    expect(environmentsEqual(undefined, env)).toEqual(false);
    expect(environmentsEqual(env, env)).toEqual(true);

    const changedWind = {
      ...env,
      wind: { ...env.wind, speed: env.wind.speed + 1 },
    };
    expect(environmentsEqual(env, changedWind)).toEqual(false);

    const changedArea = { ...env, seaArea: env.seaArea + 1 };
    expect(environmentsEqual(env, changedArea)).toEqual(false);
  });
});
