import {
  CardinalDirection,
  Direction,
  directionToChanges,
  Position,
} from '../../types';
import getShipSpeed from './shipSpeed';
import state, { Velocity } from '../../state/state';
import { directionMap } from '../../input';
import updateInterface from '../../state/updateInterface';
import {
  calculateDestination,
  getCurrentDrift,
  getStepMotion,
  SPEED_STEP_SCALE,
  vectorToCompassIndex,
} from './worldUtils';
import {
  getFromToAccountingForWrapAround,
  getXWrapAround,
} from './sharedUtils';
import { getCaptain } from '../../state/selectors';
import getSailor from '../../data/sailorData';

const ZERO_VELOCITY: Velocity = { direction: 0, speed: 0 };
const NEUTRAL_DIRECTION = directionMap[''];

const createWorldPlayer = (
  startPosition: Position,
  startFrame: number,
  startDirection: CardinalDirection,
) => {
  let position = startPosition;
  let destination: Position | undefined;

  let { frameOffset } = directionToChanges[startDirection];
  let frameAlternate = 0;

  let heading: Direction | '' = '';

  // Propulsion through the water (the wind/crew formula), on the 0..40
  // ship-speed scale. The current is added on top when resolving motion.
  let speed = 0;

  updateInterface.playerFleetDirection(NEUTRAL_DIRECTION);

  /*
    A saved or partially initialized state can lack a mate assigned as the
    flagship captain. The game loop must keep sailing rather than throw and
    freeze requestAnimationFrame, so fall back to the flagship’s sailor.
   */
  const getFlagshipCaptain = () => {
    try {
      return getCaptain(0);
    } catch {
      return getSailor(state.mates[0]?.sailorId ?? '1');
    }
  };

  /*
    Publishes one motion vector as the authoritative state of the player’s
    fleet. The speed and direction readouts are derived from exactly the
    displacement that is (or is about to be) applied, so they cannot disagree
    with what is drawn. A zero vector keeps the heading arrow visible.
   */
  const publishMotion = (delta: Position, fallbackDirection: number) => {
    const groundSpeed = Math.hypot(delta.x, delta.y) * SPEED_STEP_SCALE;
    const direction =
      groundSpeed > 0 ? vectorToCompassIndex(delta) : fallbackDirection;

    state.playerFleet = {
      direction,
      speed: groundSpeed,
    };

    updateInterface.playerFleetSpeed(groundSpeed);
    updateInterface.playerFleetDirection(direction);

    return groundSpeed;
  };

  const animate = () => {
    frameAlternate = frameAlternate === 0 ? 1 : 0;
  };

  return {
    move: (
      direction: Direction,
      collisionAt: (position: Position) => boolean,
    ) => {
      animate();

      const {
        xDelta,
        yDelta,
        frameOffset: newFrameOffset,
      } = directionToChanges[direction];
      frameOffset = newFrameOffset;

      const isDiagonal = Math.abs(xDelta) > 0 && Math.abs(yDelta) > 0;
      const multiplier =
        speed / SPEED_STEP_SCALE / (isDiagonal ? Math.SQRT2 : 1);

      let nextDestination: Position;

      if (!isDiagonal) {
        nextDestination = calculateDestination(
          position,
          xDelta,
          yDelta,
          multiplier,
          collisionAt,
        );
      } else {
        const firstDestination = calculateDestination(
          position,
          xDelta,
          0,
          multiplier,
          collisionAt,
        );

        nextDestination = calculateDestination(
          firstDestination,
          0,
          yDelta,
          multiplier,
          collisionAt,
        );
      }

      /*
        The ocean current adds a deterministic drift to the heading-driven
        destination. It is the same vector used for the speed/direction
        readouts, so the display and the actual displacement stay in sync.
        If the drift would push the ship onto land, it is applied per axis or
        dropped entirely; the readout below then reflects the real motion.
       */
      const drift = getCurrentDrift(state.current ?? ZERO_VELOCITY);

      if (drift.x !== 0 || drift.y !== 0) {
        const candidates: Position[] = [
          {
            x: nextDestination.x + drift.x,
            y: nextDestination.y + drift.y,
          },
          { x: nextDestination.x + drift.x, y: nextDestination.y },
          { x: nextDestination.x, y: nextDestination.y + drift.y },
        ];

        const clear = candidates.find(
          (candidate) =>
            !collisionAt({
              x: Math.floor(candidate.x),
              y: Math.floor(candidate.y),
            }),
        );

        if (clear) {
          nextDestination = clear;
        }
      }

      destination = nextDestination;

      publishMotion(
        {
          x: getFromToAccountingForWrapAround(position.x, destination.x),
          y: destination.y - position.y,
        },
        directionMap[direction],
      );
    },
    update: () => {
      if (destination) {
        position = {
          x: getXWrapAround(destination.x),
          y: destination.y,
        };
      }
    },
    position: (percentNextMove = 0) => {
      if (!destination) {
        return position;
      }

      return {
        x: getXWrapAround(
          position.x + (destination.x - position.x) * percentNextMove,
        ),
        y: position.y + (destination.y - position.y) * percentNextMove,
      };
    },
    destination: () => destination,
    setHeading: (newHeading: Direction | '') => {
      if (newHeading === heading) {
        return;
      }

      heading = newHeading;

      // Immediate steering feedback; updateSpeed() reconciles the arrow with
      // the resultant ground direction once wind and current are accounted for.
      updateInterface.playerFleetDirection(directionMap[heading]);

      if (!heading) {
        speed = 0;
        publishMotion({ x: 0, y: 0 }, NEUTRAL_DIRECTION);
      }
    },
    heading: () => heading,
    updateSpeed: () => {
      const ship = state.fleets[1].ships[0];

      /*
        Recompute on every movement step instead of caching on the heading and
        wind reference. Caching is what left the readout stuck on an old value
        after crossing a sea area, a season boundary or leaving port.
       */
      speed =
        heading && ship
          ? getShipSpeed(
              ship,
              getFlagshipCaptain(),
              directionMap[heading],
              state.wind ?? ZERO_VELOCITY,
            )
          : 0;

      if (!heading) {
        publishMotion({ x: 0, y: 0 }, NEUTRAL_DIRECTION);
        return;
      }

      const motion = getStepMotion(
        heading,
        speed,
        state.current ?? ZERO_VELOCITY,
      );

      publishMotion({ x: motion.x, y: motion.y }, directionMap[heading]);
    },
    frame: () => startFrame + frameOffset + frameAlternate,
    width: 2,
    height: 2,
  };
};

export type WorldPlayer = ReturnType<typeof createWorldPlayer>;

export default createWorldPlayer;
