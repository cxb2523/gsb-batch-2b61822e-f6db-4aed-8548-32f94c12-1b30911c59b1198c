import state from './state';
import { portAdjacentAt } from '../game/port/portUtils';
import createPort from '../game/port/port';
import Input from '../input';
import updateInterface from './updateInterface';
import { updateGeneral } from './actionsPort';
import {
  environmentsEqual,
  resolveSailingEnvironment,
  SailingEnvironment,
} from '../game/world/sailingEnvironment';
import { getTimeOfDay, positionAdjacentToPort } from './selectors';
import { Position } from '../types';

export const dock = (position: Position) => {
  const portId = portAdjacentAt(position);

  if (!portId) {
    return false; // TODO show message
  }

  // TODO NPC fleet positions need to be saved as well
  const playerFleet = state.fleets[1];

  if (playerFleet.position) {
    playerFleet.position = position;
  }

  state.port = createPort(portId);
  state.portId = portId;

  Input.reset();

  updateGeneral();

  state.dayAtSea = 0;
  updateInterface.dayAtSea(state.dayAtSea);

  return true;
};

const updateProvisions = () => {
  const provisions = {
    water: 0,
    food: 0,
    lumber: 0,
    shot: 0,
  };

  const playerFleet = state.fleets[1];

  playerFleet.ships.forEach((ship) => {
    ship.cargo.forEach((item) => {
      if (item.type in provisions) {
        provisions[item.type] += item.quantity;
      }
    });
  });

  updateInterface.provisions(provisions);
};

/*
  The last environment pushed to the indicators. The resolver is
  deterministic, so the HUD only needs updating when the sea area, season or a
  wind/current value actually changes. `force` is for explicit sync points
  such as casting off, where the readout must be refreshed even if the numbers
  happen to match the previous snapshot.
 */
let lastEmittedEnvironment: SailingEnvironment | undefined;

export const updateWorldStatus = (force = false) => {
  const { position } = state.fleets['1'];

  if (!position) {
    throw Error('Player fleet position is not set');
  }

  const environment = resolveSailingEnvironment(position, state.timePassed);

  state.seaArea = environment.seaArea;
  state.wind = environment.wind;
  state.current = environment.current;

  if (force || !environmentsEqual(lastEmittedEnvironment, environment)) {
    lastEmittedEnvironment = environment;

    updateInterface.indicators({
      wind: environment.wind,
      current: environment.current,
    });
  }
};

export const worldTimeTick = () => {
  state.timePassed += 20;

  if (getTimeOfDay() === 0) {
    updateGeneral();

    state.dayAtSea += 1;
    updateInterface.dayAtSea(state.dayAtSea);
  }
};

/*
  While fleets under normal circumstances always have a position even when
  docked, there are two exceptions:
    - The player at the start of the game
    - NPC sailors who have respawned
 */
export const setDockedFleetPositions = () => {
  const playerFleet = state.fleets[1];

  if (!playerFleet.position) {
    if (state.portId === null) {
      throw Error('Player fleet must start with a position if not in port');
    }

    playerFleet.position = positionAdjacentToPort(state.portId);
  }
};

export const setSail = () => {
  state.portId = null;
  state.buildingId = null;

  // Wind and current are re-resolved from the departure position and the
  // current date, and pushed to the HUD immediately.
  updateWorldStatus(true);

  /*
    Discard the previous world so the sailing player is recreated from the
    fleet’s stored position with the current ship state (crew, flagship, oars).
    Otherwise a stale player keeps its old position and speed model across
    dock -> sail cycles, which shows up as speed disagreeing with displacement.
   */
  state.world = undefined;

  Input.reset();

  updateGeneral();
  updateProvisions();
};
