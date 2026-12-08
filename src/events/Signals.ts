import { GameEvent } from './GameEvent';
import { Listener } from '../structs/Listener';

/**
 * @group Game Events
 */
export class Signals {
  listeners: Array<Listener>;

  constructor() {
    this.listeners = [];
  }

  emit(channel: string, event: GameEvent) {
    // Iterate over a snapshot so listeners added or removed while
    // emitting do not cause skipped or duplicated callbacks.
    const snapshot = this.listeners.slice();
    for (const listener of snapshot) {
      if (channel !== listener.channel) continue;
      if (listener.once) {
        const index = this.listeners.indexOf(listener);
        if (index === -1) continue; // already consumed
        this.listeners.splice(index, 1);
      }
      listener.callback(event);
    }
  }
  on(channel: string, callback: (event: GameEvent) => void) {
    this.listeners.push({
      channel: channel,
      callback: callback,
    });
  }
  /**
   * Appends listener that is automatically removed after first signal.
   */
  once(channel: string, callback: (event: GameEvent) => void) {
    this.listeners.push({
      channel: channel,
      callback: callback,
      once: true,
    });
  }
  /**
   * Removes listener(s) matching given channel and callback.
   */
  off(channel: string, callback: (event: GameEvent) => void) {
    for (let i = this.listeners.length - 1; i >= 0; i -= 1) {
      const listener = this.listeners[i];
      if (listener.channel === channel && listener.callback === callback) {
        this.listeners.splice(i, 1);
      }
    }
  }
}
