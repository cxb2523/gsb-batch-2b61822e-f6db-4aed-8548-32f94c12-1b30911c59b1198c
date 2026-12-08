import { coordKey, parseCoordKey } from '../data/map';
import { dungeonsById, monstersById } from '../data/monsters';
import type { GameState, LogEntry, MapTile } from '../types/game';
import { finishMonster, setActiveMonster, stopCombat } from './combatSystem';
import { addLog } from './stateUtils';

type LogTone = LogEntry['tone'];

export interface RecoveryReport {
  /** Player-facing lines describing what was repaired, if anything. */
  notes: string[];
}

function logRecovery(state: GameState, tone: LogTone, message: string, mapRelated = false): void {
  addLog(state, tone, message);
  if (mapRelated) {
    state.map.mapLog = [
      { id: `map-${Date.now()}-${Math.random().toString(16).slice(2)}`, time: Date.now(), tone, message },
      ...state.map.mapLog,
    ].slice(0, 24);
  }
}

function isEncounterTile(tile: MapTile | undefined): boolean {
  return Boolean(tile && (tile.type === 'encounter' || tile.type === 'boss'));
}

/**
 * Repairs mismatches between combat, map and save state that can arise after a
 * reload or an offline period. Mutates `state` in place and returns a short list
 * of notes for the caller to surface.
 *
 * Guiding rules:
 * - A fight whose data is intact resumes from exactly the persisted progress.
 * - A fight that cannot be resumed is closed cleanly (no fabricated rewards and
 *   no tile marked complete without an actual kill).
 * - Map encounters always agree with the map run: no live map fight on a
 *   finished or already-cleared run, and no victory claimed while the boss
 *   encounter is still running.
 * - Dungeons and training fights are independent of the map run and are only
 *   repaired when their own data is inconsistent.
 */
export function reconcileCombatAndMap(state: GameState): RecoveryReport {
  const notes: string[] = [];
  const record = (tone: LogTone, message: string, mapRelated = false) => {
    logRecovery(state, tone, message, mapRelated);
    notes.push(message);
  };

  sanitizeFlags(state);
  separateActionFromCombat(state, record);
  repairMapEncounter(state, record);
  repairDungeon(state, record);
  repairTrainingFight(state, record);
  repairRunStatus(state, record);
  clearIdleCombatResidue(state, record);
  repairPuzzlePrompt(state, record);

  return { notes };
}

function sanitizeFlags(state: GameState): void {
  if (!['idle', 'monster', 'dungeon'].includes(state.combat.mode)) {
    state.combat.mode = 'idle';
  }
  if (!['active', 'victory', 'defeated', 'retired'].includes(state.map.runStatus)) {
    state.map.runStatus = 'active';
  }
  if (!Number.isFinite(state.map.position.x) || !Number.isFinite(state.map.position.y)) {
    state.map.position = { ...state.map.origin };
  }
}

function separateActionFromCombat(state: GameState, record: (tone: LogTone, message: string, mapRelated?: boolean) => void): void {
  if (state.activeActionId && state.combat.mode !== 'idle') {
    state.activeActionId = null;
    state.actionProgressMs = 0;
    record('warning', 'An in-progress encounter took priority; the running skill action was stopped.');
  }

  if (state.map.destination && state.combat.mode !== 'idle') {
    state.map.destination = null;
    state.map.travelProgressMs = 0;
    record('warning', 'Pending travel was cancelled because an encounter is still in progress.', true);
  }
}

/**
 * Repairs a map encounter. The encounter tile is authoritative for where the
 * fight happens and which monster belongs there. Possible outcomes:
 * - the fight resumes at its saved progress;
 * - the kill had already landed, so it is settled once and the tile completes;
 * - the monster or tile data is gone, so the fight closes safely and the room
 *   stays open for another attempt.
 */
function repairMapEncounter(state: GameState, record: (tone: LogTone, message: string, mapRelated?: boolean) => void): void {
  const combat = state.combat;
  const map = state.map;
  if (combat.mode !== 'monster' || !combat.mapTileKey) return;

  const tileKey = combat.mapTileKey;
  const tile = map.knownTiles[tileKey];

  const closeEncounter = (reason: string) => {
    const name = tile?.name ?? 'the room';
    stopCombat(state);
    record('warning', `The encounter at ${name} could not be resumed (${reason}); it was closed safely and the room stays open.`, true);
  };

  if (!tile) {
    closeEncounter('the map room no longer exists');
    return;
  }

  if (!isEncounterTile(tile)) {
    closeEncounter('the room is no longer an encounter');
    return;
  }

  if (map.completed[tileKey]) {
    stopCombat(state);
    record('info', `${tile.name} was already cleared; the leftover encounter was closed.`, true);
    return;
  }

  // The fight belongs on its tile: snap the position there rather than dropping
  // a fight the player was actively in.
  if (coordKey(map.position) !== tileKey) {
    map.position = parseCoordKey(tileKey);
    map.revealed[tileKey] = true;
    map.explored[tileKey] = true;
    record('info', `Position restored to ${tile.name} so the encounter can continue.`, true);
  }
  map.activeTileKey = tileKey;
  if (!map.selectedTileKey || !map.knownTiles[map.selectedTileKey]) map.selectedTileKey = tileKey;

  if (combat.monsterHp <= 0 && combat.activeMonsterId && monstersById[combat.activeMonsterId]) {
    // The monster had already fallen but the kill was not settled. Settle it
    // once; map-fight settlement closes combat and completes the tile.
    let guard = 0;
    while (state.combat.mode === 'monster' && state.combat.mapTileKey && state.combat.monsterHp <= 0 && guard < 4) {
      finishMonster(state);
      guard += 1;
    }
    record('info', `The encounter at ${tile.name} had already been won; the kill was settled.`, true);
    return;
  }

  const tileMonster = tile.monsterId ? monstersById[tile.monsterId] : undefined;
  const activeMonster = combat.activeMonsterId ? monstersById[combat.activeMonsterId] : undefined;

  if (!activeMonster) {
    if (tileMonster) {
      setActiveMonster(state, tileMonster.id);
      record('warning', `The encounter at ${tile.name} lost its monster record; ${tileMonster.name} was restored at full health.`, true);
      return;
    }
    closeEncounter('the monster data is missing');
    return;
  }

  if (tileMonster && tileMonster.id !== activeMonster.id) {
    setActiveMonster(state, tileMonster.id);
    record('warning', `The encounter at ${tile.name} pointed at ${activeMonster.name}; it was restored to ${tileMonster.name}.`, true);
    return;
  }

  if (!Number.isFinite(combat.monsterHp) || combat.monsterHp > activeMonster.maxHp) {
    combat.monsterHp = activeMonster.maxHp;
  }
  if (!Number.isFinite(combat.playerHp) || combat.playerHp <= 0) {
    combat.playerHp = 1;
  }
}

/**
 * A dungeon fight must reference a real dungeon and a valid step. A monster
 * that already died advances the chain; a broken chain closes safely.
 */
function repairDungeon(state: GameState, record: (tone: LogTone, message: string, mapRelated?: boolean) => void): void {
  const combat = state.combat;
  if (combat.mode !== 'dungeon') return;

  if (combat.mapTileKey) {
    combat.mapTileKey = null;
    record('warning', 'A dungeon fight carried a map tile reference; the reference was cleared.');
  }

  const dungeon = combat.dungeonId ? dungeonsById[combat.dungeonId] : undefined;
  if (!dungeon || !dungeon.monsters.length) {
    stopCombat(state);
    record('warning', 'The dungeon could not be resumed because its data is missing; the fight was closed safely.');
    return;
  }

  let guard = 0;
  while (state.combat.mode === 'dungeon' && state.combat.monsterHp <= 0 && guard < dungeon.monsters.length + 2) {
    const beforeStep = state.combat.dungeonStep;
    const beforeMode = state.combat.mode;
    finishMonster(state);
    if (state.combat.mode === beforeMode && state.combat.dungeonStep === beforeStep) break;
    guard += 1;
  }

  if (state.combat.mode !== 'dungeon') {
    record('info', `${dungeon.name} had already been completed; clears and rewards were settled.`);
    return;
  }

  const step = Math.max(0, Math.min(state.combat.dungeonStep, dungeon.monsters.length - 1));
  if (state.combat.dungeonStep !== step) {
    state.combat.dungeonStep = step;
    record('warning', `Dungeon step was out of range; it was clamped to ${step + 1} of ${dungeon.monsters.length}.`);
  }

  const expectedId = dungeon.monsters[step];
  const expectedMonster = monstersById[expectedId];
  const active = state.combat.activeMonsterId ? monstersById[state.combat.activeMonsterId] : undefined;

  if (active && active.id === expectedId) {
    if (state.combat.monsterHp > active.maxHp || !Number.isFinite(state.combat.monsterHp)) {
      state.combat.monsterHp = active.maxHp;
    }
    if (state.combat.monsterHp <= 0) state.combat.monsterHp = active.maxHp;
    return;
  }

  if (!expectedMonster) {
    // The step's monster is absent from game data. Fall back to a monster that
    // does exist in this dungeon, otherwise close cleanly.
    const fallback = dungeon.monsters.find((monsterId) => Boolean(monstersById[monsterId]));
    if (!fallback) {
      stopCombat(state);
      record('warning', `${dungeon.name} could not be resumed because its monster data is missing; it was closed safely.`);
      return;
    }
    const fallbackIndex = dungeon.monsters.indexOf(fallback);
    state.combat.dungeonStep = fallbackIndex >= 0 ? fallbackIndex : step;
    setActiveMonster(state, fallback);
    record('warning', `${dungeon.name} was restored to ${monstersById[fallback]?.name ?? fallback} because the saved step pointed at missing data.`);
    return;
  }

  state.combat.dungeonStep = step;
  setActiveMonster(state, expectedId);
  record('warning', `${dungeon.name} progress was restored to ${expectedMonster.name} (step ${step + 1} of ${dungeon.monsters.length}).`);
}

/**
 * Standalone training fights loop the same monster. A dead monster on load
 * means the kill was not settled; settle it exactly once and respawn the
 * monster, mirroring the live combat loop.
 */
function repairTrainingFight(state: GameState, record: (tone: LogTone, message: string, mapRelated?: boolean) => void): void {
  const combat = state.combat;
  if (combat.mode !== 'monster' || combat.mapTileKey) return;

  const monster = combat.activeMonsterId ? monstersById[combat.activeMonsterId] : undefined;
  if (!monster) {
    stopCombat(state);
    record('warning', 'A training fight referenced a missing monster; the fight was closed safely.');
    return;
  }

  if (combat.monsterHp <= 0) {
    // `finishMonster` for a training fight respawns the same monster, which is
    // why this is allowed to run only once.
    finishMonster(state);
    record('info', 'A training fight had already been won; the kill was settled and the dummy reset.');
    return;
  }

  if (!Number.isFinite(combat.monsterHp) || combat.monsterHp > monster.maxHp) {
    combat.monsterHp = monster.maxHp;
  }
  if (!Number.isFinite(combat.playerHp) || combat.playerHp <= 0) {
    combat.playerHp = 1;
  }
}

/**
 * Keeps `runStatus` consistent with the map. A finished run cannot hold travel,
 * puzzles or a live map encounter; a cleared boss tile implies victory.
 */
function repairRunStatus(state: GameState, record: (tone: LogTone, message: string, mapRelated?: boolean) => void): void {
  const map = state.map;

  if (map.runStatus !== 'active') {
    const hadPending = Boolean(map.destination) || Boolean(map.activePuzzleId) || Boolean(state.combat.mapTileKey);
    map.destination = null;
    map.travelProgressMs = 0;
    map.activePuzzleId = null;

    // Only map encounters must agree with the run; a dungeon or training fight
    // is a separate activity and is left alone.
    if (state.combat.mode === 'monster' && state.combat.mapTileKey) {
      const tile = map.knownTiles[state.combat.mapTileKey];
      stopCombat(state);
      record('info', `Run ${map.runId} was already over, so the leftover encounter${tile ? ` at ${tile.name}` : ''} was closed cleanly.`, true);
      return;
    }

    if (hadPending) {
      record('info', `Run ${map.runId} is finished; pending travel and puzzles were cleared.`, true);
    }
    return;
  }

  const clearedBossKey = Object.keys(map.completed).find((tileKey) => {
    const tile = map.knownTiles[tileKey];
    return Boolean(tile && (tile.type === 'boss' || tileKey === map.bossTileKey));
  });

  if (!clearedBossKey) return;

  // A cleared boss means the run is won. A map encounter still flagged on the
  // map cannot coexist with that, so close any leftover map fight first.
  if (state.combat.mode === 'monster' && state.combat.mapTileKey) {
    const tile = map.knownTiles[state.combat.mapTileKey];
    stopCombat(state);
    record('warning', `Run ${map.runId} was already won; the leftover encounter${tile ? ` at ${tile.name}` : ''} was closed cleanly.`, true);
  }

  map.runStatus = 'victory';
  map.runCompletedAt = map.runCompletedAt ?? Date.now();
  map.destination = null;
  map.travelProgressMs = 0;
  map.activePuzzleId = null;
  map.bossesDefeated = Math.max(map.bossesDefeated, 1);
  record('success', `Run ${map.runId} was already cleared; run status restored to victory.`, true);
}

/** Idle combat must not retain residue that makes the UI look mid-fight. */
function clearIdleCombatResidue(state: GameState, record: (tone: LogTone, message: string, mapRelated?: boolean) => void): void {
  const combat = state.combat;
  if (combat.mode !== 'idle') return;

  const stale = combat.activeMonsterId !== null
    || combat.dungeonId !== null
    || combat.dungeonStep !== 0
    || combat.monsterHp > 0
    || combat.mapTileKey !== null
    || combat.playerProgressMs !== 0
    || combat.monsterProgressMs !== 0;

  if (!stale) return;

  combat.activeMonsterId = null;
  combat.dungeonId = null;
  combat.dungeonStep = 0;
  combat.monsterHp = 0;
  combat.mapTileKey = null;
  combat.playerProgressMs = 0;
  combat.monsterProgressMs = 0;
  record('info', 'Stale combat residue was cleared; the hero is ready for a new encounter.');
}

/** A puzzle prompt is valid only while standing on its unsolved puzzle tile. */
function repairPuzzlePrompt(state: GameState, record: (tone: LogTone, message: string, mapRelated?: boolean) => void): void {
  const map = state.map;
  if (!map.activePuzzleId) return;

  const currentTile = map.knownTiles[coordKey(map.position)];
  if (!currentTile || currentTile.type !== 'puzzle' || map.completed[currentTile.key]) {
    map.activePuzzleId = null;
    record('warning', 'A pending puzzle no longer matched the current room and was cleared.', true);
  }
}
