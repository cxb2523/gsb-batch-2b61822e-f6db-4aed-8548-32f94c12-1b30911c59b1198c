import { directionToChanges } from '../../types';
import type { Direction, Position } from '../../types';
import type { Velocity } from '../../state/state';

export const getHeadingWindDelta = (d1: number, d2: number) => {
  const delta = Math.abs(d1 - d2);

  if (delta > 4) {
    return 8 - delta;
  }

  return delta;
};

export const hasOars = (shipId: string) => Number(shipId) >= 19;

/*
  Compass index convention shared by the wind/current tables, directionMap in
  src/input.ts and the indicator sprite sheet: 0 = north, then clockwise
  (1 = NE, 2 = east, 3 = SE, 4 = south, 5 = SW, 6 = west, 7 = NW).
  Map tiles use a y axis that grows southwards, hence the negated cosine.
 */
export const compassIndexToVector = (direction: number): Position => {
  const angle = (direction * Math.PI) / 4;
  const snap = (value: number) => (Math.abs(value) < 1e-12 ? 0 : value);

  return { x: snap(Math.sin(angle)), y: snap(-Math.cos(angle)) };
};

export const vectorToCompassIndex = (vector: Position): number => {
  if (vector.x === 0 && vector.y === 0) {
    return 0;
  }

  const index = Math.round((Math.atan2(vector.x, -vector.y) * 4) / Math.PI);

  return ((index % 8) + 8) % 8;
};

/*
  A speed of 40 moves the ship a full tile during one movement step, which is
  the scale getShipSpeed() returns. Currents are converted to that same scale
  so the speed readout equals the magnitude of the displacement the movement
  code actually applies.
 */
export const SPEED_STEP_SCALE = 40;

export const getCurrentDrift = (current: Velocity | undefined): Position => {
  if (!current || current.speed <= 0) {
    return { x: 0, y: 0 };
  }

  const unit = compassIndexToVector(current.direction);
  const magnitude = current.speed / SPEED_STEP_SCALE;

  return { x: unit.x * magnitude, y: unit.y * magnitude };
};

export interface StepMotion {
  x: number;
  y: number;
  // Resultant ground speed on the 0..40 ship-speed scale.
  groundSpeed: number;
  // Nearest compass index of the resultant vector, or the neutral index.
  direction: number;
}

/*
  The ideal displacement of one movement step: propulsion along the heading
  plus the ocean-current drift. It is the vector the movement code integrates,
  and the basis for the speed/direction readouts, so wind, current, heading,
  displayed speed and actual displacement stay consistent.
 */
export const getStepMotion = (
  heading: Direction,
  speed: number,
  current: Velocity | undefined,
): StepMotion => {
  const { xDelta, yDelta } = directionToChanges[heading];
  const isDiagonal = Math.abs(xDelta) > 0 && Math.abs(yDelta) > 0;
  const magnitude = speed / SPEED_STEP_SCALE / (isDiagonal ? Math.SQRT2 : 1);
  const drift = getCurrentDrift(current);

  const x = xDelta * magnitude + drift.x;
  const y = yDelta * magnitude + drift.y;

  return {
    x,
    y,
    groundSpeed: Math.hypot(x, y) * SPEED_STEP_SCALE,
    direction: vectorToCompassIndex({ x, y }),
  };
};

export const calculateDestination = (
  position: Position,
  xDelta: number,
  yDelta: number,
  multiplier: number,
  collisionAt: (position: Position) => boolean,
) => {
  const destination = {
    x: position.x + xDelta * multiplier,
    y: position.y + yDelta * multiplier,
  };

  if (xDelta === 1) {
    const xNext = Math.ceil(destination.x);
    const y = Math.floor(position.y);

    const upperOrMiddleCollision = collisionAt({ x: xNext, y });
    const lowerCollision =
      position.y % 1 === 0 ? false : collisionAt({ x: xNext, y: y + 1 });
    const collision = upperOrMiddleCollision || lowerCollision;

    if (!collision) {
      return destination;
    }

    const yNextUpper = Math.ceil(position.y) - 1;
    const yNextLower = Math.floor(position.y) + 1;

    const upperAlternativeDestination = !collisionAt({
      x: xNext,
      y: yNextUpper,
    });
    const lowerAlternativeDestination = !collisionAt({
      x: xNext,
      y: yNextLower,
    });

    if (upperAlternativeDestination) {
      const xNextExcess = destination.x - (xNext - 1);
      const yNextNeed = position.y - yNextUpper;
      const remainingMovement = xNextExcess - yNextNeed;

      if (remainingMovement >= 0) {
        destination.y = yNextUpper;
        destination.x = xNext - 1 + remainingMovement;
      } else {
        destination.y -= xNextExcess;
        destination.x -= xNextExcess;
      }
    } else if (lowerAlternativeDestination) {
      const xNextExcess = destination.x - (xNext - 1);
      const yNextNeed = yNextLower - position.y;
      const remainingMovement = xNextExcess - yNextNeed;

      if (remainingMovement >= 0) {
        destination.y = yNextLower;
        destination.x = xNext - 1 + remainingMovement;
      } else {
        destination.y += xNextExcess;
        destination.x -= xNextExcess;
      }
    } else {
      destination.x = Math.min(destination.x, xNext - 1);
    }
  } else if (xDelta === -1) {
    const xNext = Math.floor(destination.x);
    const y = Math.floor(position.y);

    const upperOrMiddleCollision = collisionAt({ x: xNext, y });
    const lowerCollision =
      position.y % 1 === 0 ? false : collisionAt({ x: xNext, y: y + 1 });
    const collision = upperOrMiddleCollision || lowerCollision;

    if (!collision) {
      return destination;
    }

    const yNextUpper = Math.ceil(position.y) - 1;
    const yNextLower = Math.floor(position.y) + 1;

    const upperAlternativeDestination = !collisionAt({
      x: xNext,
      y: yNextUpper,
    });
    const lowerAlternativeDestination = !collisionAt({
      x: xNext,
      y: yNextLower,
    });

    if (upperAlternativeDestination) {
      const xNextExcess = xNext + 1 - destination.x;
      const yNextNeed = position.y - yNextUpper;
      const remainingMovement = xNextExcess - yNextNeed;

      if (remainingMovement >= 0) {
        destination.y = yNextUpper;
        destination.x = xNext + 1 - remainingMovement;
      } else {
        destination.y -= xNextExcess;
        destination.x += xNextExcess;
      }
    } else if (lowerAlternativeDestination) {
      const xNextExcess = xNext + 1 - destination.x;
      const yNextNeed = yNextLower - position.y;
      const remainingMovement = xNextExcess - yNextNeed;

      if (remainingMovement >= 0) {
        destination.y = yNextLower;
        destination.x = xNext + 1 - remainingMovement;
      } else {
        destination.y += xNextExcess;
        destination.x += xNextExcess;
      }
    } else {
      destination.x = Math.max(destination.x, xNext + 1);
    }
  } else if (yDelta === -1) {
    const yNext = Math.floor(destination.y);
    const x = Math.floor(position.x);

    const leftOrMiddleCollision = collisionAt({ x, y: yNext });
    const rightCollision =
      position.x % 1 === 0 ? false : collisionAt({ x: x + 1, y: yNext });
    const collision = leftOrMiddleCollision || rightCollision;

    if (!collision) {
      return destination;
    }

    const xNextLeft = Math.ceil(position.x) - 1;
    const xNextRight = Math.floor(position.x) + 1;

    const leftAlternativeDestination = !collisionAt({ x: xNextLeft, y: yNext });
    const rightAlternativeDestination = !collisionAt({
      x: xNextRight,
      y: yNext,
    });

    if (leftAlternativeDestination) {
      const yNextExcess = yNext + 1 - destination.y;
      const xNextNeed = position.x - xNextLeft;
      const remainingMovement = yNextExcess - xNextNeed;

      if (remainingMovement >= 0) {
        destination.x = xNextLeft;
        destination.y = yNext + 1 - remainingMovement;
      } else {
        destination.x -= yNextExcess;
        destination.y += yNextExcess;
      }
    } else if (rightAlternativeDestination) {
      const yNextExcess = yNext + 1 - destination.y;
      const xNextNeed = xNextRight - position.x;
      const remainingMovement = yNextExcess - xNextNeed;

      if (remainingMovement >= 0) {
        destination.x = xNextRight;
        destination.y = yNext + 1 - remainingMovement;
      } else {
        destination.x += yNextExcess;
        destination.y += yNextExcess;
      }
    } else {
      destination.y = Math.max(destination.y, yNext + 1);
    }
  } else if (yDelta === 1) {
    const yNext = Math.ceil(destination.y);
    const x = Math.floor(position.x);

    const leftOrMiddleCollision = collisionAt({ x, y: yNext });
    const rightCollision =
      position.x % 1 === 0 ? false : collisionAt({ x: x + 1, y: yNext });
    const collision = leftOrMiddleCollision || rightCollision;

    if (!collision) {
      return destination;
    }

    const xNextLeft = Math.ceil(position.x) - 1;
    const xNextRight = Math.floor(position.x) + 1;

    const leftAlternativeDestination = !collisionAt({ x: xNextLeft, y: yNext });
    const rightAlternativeDestination = !collisionAt({
      x: xNextRight,
      y: yNext,
    });

    if (leftAlternativeDestination) {
      const yNextExcess = destination.y - (yNext - 1);
      const xNextNeed = position.x - xNextLeft;
      const remainingMovement = yNextExcess - xNextNeed;

      if (remainingMovement >= 0) {
        destination.x = xNextLeft;
        destination.y = yNext - 1 + remainingMovement;
      } else {
        destination.x -= yNextExcess;
        destination.y -= yNextExcess;
      }
    } else if (rightAlternativeDestination) {
      const yNextExcess = destination.y - (yNext - 1);
      const xNextNeed = xNextRight - position.x;
      const remainingMovement = yNextExcess - xNextNeed;

      if (remainingMovement >= 0) {
        destination.x = xNextRight;
        destination.y = yNext - 1 + remainingMovement;
      } else {
        destination.x += yNextExcess;
        destination.y -= yNextExcess;
      }
    } else {
      destination.y = Math.min(destination.y, yNext - 1);
    }
  }

  return destination;
};
