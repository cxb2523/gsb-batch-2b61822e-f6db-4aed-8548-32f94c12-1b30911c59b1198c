import { SAVED_STATE_KEY, START_TIME_PASSED } from '../constants';
import { Provisions, fleets, Fleets } from '../game/world/fleets';
import type { Port } from '../game/port/port';
import type { World } from '../game/world/world';
import type { QuestId } from '../interface/quest/questData';
import { ItemId } from '../data/itemData';

export type Stage = 'world' | 'port' | 'building';

export type Velocity = {
  direction: number;
  speed: number;
};

export type ProvisionsType = {
  [key in Provisions]: number;
};

type UsedShipsAtPort = { [key: string]: UsedShips };
export type UsedShips = { [key: string]: string };

export type Role =
  number | 'firstMate' | 'bookKeeper' | 'chiefNavigator' | null;

type Mate = {
  sailorId: string;
  role: Role;
};

export interface State {
  portId: string | null;
  buildingId: string | null;
  timePassed: number;
  world: World | undefined;
  fleets: Fleets;
  seaArea: number | undefined;
  wind: Velocity;
  current: Velocity;
  // Resultant ground velocity of the player’s flagship. Direction is a
  // compass index (0 = N … 7 = NW, 8 = neutral) and speed is on the 0..40
  // ship-speed scale, matching the actual per-step displacement.
  playerFleet: Velocity;
  port: Port;
  dayAtSea: number;
  gold: number;
  quests: QuestId[];
  usedShipsAtPort: UsedShipsAtPort;
  savings: number;
  debt: number;
  items: ItemId[];
  mates: Mate[];
}

const savedState = JSON.parse(
  window.localStorage.getItem(SAVED_STATE_KEY) || '{}',
) as Partial<State>;

const state = {
  portId: '1',
  buildingId: null,
  timePassed: START_TIME_PASSED,
  fleets,
  seaArea: undefined,
  wind: { direction: 0, speed: 0 },
  current: { direction: 0, speed: 0 },
  playerFleet: { direction: 8, speed: 0 },
  dayAtSea: 0,
  gold: 0,
  quests: [] as QuestId[],
  usedShipsAtPort: {},
  savings: 0,
  debt: 0,
  items: [],
  mates: [
    {
      sailorId: '1',
      role: null,
    },
  ] as Mate[],
  ...savedState,
} as State;

export default state;
