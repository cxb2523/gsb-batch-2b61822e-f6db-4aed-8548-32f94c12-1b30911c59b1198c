import { START_DATE } from '../../constants';
import type { Velocity } from '../../state/state';
import type { Position } from '../../types';
import {
  getBaseWind,
  getCurrent,
  getIsSummer,
  getSeaArea,
} from './windCurrent';

/*
  The single source of truth for the environment around the player’s ship.

  Every sync point (crossing a sea area, a season change, leaving port) resolves
  the environment from the ship’s current tile position and the current game
  date. The result is a pure function of those two inputs, so repeating the same
  path and time progression always yields the same wind and current.

  The random drift in getWind() is deliberately not used here: a wind that
  changes on every read would make the speed readout disagree with the
  displacement it was computed from.
 */
export interface SailingEnvironment {
  seaArea: number;
  isSummer: boolean;
  wind: Velocity;
  current: Velocity;
}

export const resolveSailingEnvironment = (
  position: Position,
  timePassed: number,
): SailingEnvironment => {
  const seaArea = getSeaArea(position);
  const isSummer = getIsSummer(START_DATE, timePassed);

  return {
    seaArea,
    isSummer,
    wind: getBaseWind(seaArea, isSummer),
    current: getCurrent(seaArea),
  };
};

export const environmentsEqual = (
  a: SailingEnvironment | undefined,
  b: SailingEnvironment,
): boolean =>
  !!a &&
  a.seaArea === b.seaArea &&
  a.isSummer === b.isSummer &&
  a.wind.direction === b.wind.direction &&
  a.wind.speed === b.wind.speed &&
  a.current.direction === b.current.direction &&
  a.current.speed === b.current.speed;
