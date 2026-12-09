import Assets from '../../assets';
import { random } from '../../utils';
import type { Velocity } from '../../state/state';

export const getSeaArea = (position: { x: number; y: number }) => {
  const areaColumn = Math.floor(position.x / 72);
  const areaRow = Math.floor(position.y / 72);

  return areaColumn + areaRow * 30;
};

/*
  Guesswork through observing the game.
  The original direction seems to rarely change between updates.
 */
const randomDirection = (direction: number) => {
  const roll = random(1, 100);

  if (roll <= 80) {
    return direction;
  }

  if (roll <= 90) {
    return direction === 7 ? 0 : direction + 1;
  }

  return direction === 0 ? 7 : direction - 1;
};

/*
  The raw, deterministic wind table value for a sea area and season.

  Sailing state has to be reproducible: the same position and date must always
  resolve to the same wind, otherwise the speed readout can disagree with the
  actual displacement after the environment is refreshed. getWind()'s random
  drift is kept as an explicitly sampled variant, but the authoritative sailing
  environment uses these table values.
 */
export const getBaseWind = (seaArea: number, isSummer: boolean): Velocity => {
  const data = Assets.data('windsCurrent');

  return {
    direction: data[isSummer ? seaArea : seaArea + 900],
    speed: data[isSummer ? seaArea + 450 : seaArea + 1350],
  };
};

export const getWind = (seaArea: number, isSummer: boolean) => {
  const baseWind = getBaseWind(seaArea, isSummer);
  const { direction: baseDirection, speed: baseSpeed } = baseWind;

  return {
    direction: randomDirection(baseDirection),
    speed: baseSpeed === 7 ? baseSpeed : baseSpeed + random(0, 1),
  };
};

export const getIsSummer = (startDate: Date, timePassed: number) => {
  const date = new Date(startDate);
  date.setMinutes(date.getMinutes() + timePassed);
  const currentMonth = date.getMonth();

  return currentMonth >= 3 && currentMonth < 9;
};

export const getCurrent = (seaArea: number): Velocity => ({
  direction: Assets.data('windsCurrent')[seaArea + 1800],
  speed: Assets.data('windsCurrent')[seaArea + 2250],
});
