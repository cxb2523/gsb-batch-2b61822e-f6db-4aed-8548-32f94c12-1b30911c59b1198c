import type { ElementObserver } from '../utils/element-observer';

/**
 * Minimal surface the visibility controller needs from a Rive instance.
 */
export interface RenderToggle {
  startRendering(): void;
  stopRendering(): void;
}

export interface CanvasVisibilityControllerOptions {
  canvas: HTMLCanvasElement;
  elementObserver: Pick<ElementObserver, 'registerCallback' | 'removeCallback'>;
  /** Returns the current Rive instance, or null when nothing is loaded. */
  getRive: () => RenderToggle | null;
}

/**
 * Pauses rendering while the canvas is outside the viewport and resumes it
 * when it becomes visible again.
 *
 * The controller keeps an explicit suspension flag so that:
 * - every render stop is paired with exactly one render start (and vice versa);
 * - a Rive instance created while the canvas is off-screen starts suspended,
 *   instead of rendering until its first intersection notification;
 * - replacing the Rive instance never leaves rendering in an unknown state.
 */
export class CanvasVisibilityController {
  readonly #canvas: HTMLCanvasElement;
  readonly #elementObserver: CanvasVisibilityControllerOptions['elementObserver'];
  readonly #getRive: () => RenderToggle | null;

  #started = false;
  /** True while the canvas is known to be outside the viewport. */
  #suspended = false;
  #retestTimeoutId: ReturnType<typeof setTimeout> | null = null;

  constructor(options: CanvasVisibilityControllerOptions) {
    this.#canvas = options.canvas;
    this.#elementObserver = options.elementObserver;
    this.#getRive = options.getRive;
  }

  /** Start observing. No-op if already started. */
  public start(): void {
    if (this.#started) return;
    this.#started = true;

    this.#elementObserver.registerCallback(this.#canvas, (entry) =>
      this.#onIntersectionChange(entry),
    );
  }

  /**
   * Stop observing. If the observer had paused rendering, rendering resumes
   * so disabling the feature never leaves an animation frozen.
   */
  public stop(): void {
    this.#clearRetest();

    if (this.#started) {
      this.#started = false;
      this.#elementObserver.removeCallback(this.#canvas);
    }

    if (this.#suspended) {
      this.#suspended = false;
      this.#getRive()?.startRendering();
    }
  }

  /**
   * Whether rendering is currently suspended because the canvas is off-screen.
   */
  public get isSuspended(): boolean {
    return this.#suspended;
  }

  /**
   * Re-apply the current suspension state against the live Rive instance
   * (resolved through {@link CanvasVisibilityControllerOptions.getRive}).
   *
   * Called whenever the host swaps its Rive instance: an instance created
   * while the canvas is off-screen must stay suspended until the canvas
   * becomes visible again. While visible this is a no-op.
   */
  public reapplyToInstance(): void {
    if (this.#suspended) {
      this.#getRive()?.stopRendering();
    }
  }

  #onIntersectionChange(entry: IntersectionObserverEntry): void {
    if (entry.isIntersecting) {
      // Canvas is visible - start rendering (only if we had paused it)
      if (this.#suspended) {
        this.#suspended = false;
        this.#getRive()?.startRendering();
      }
      return;
    }

    // Canvas is not visible - stop rendering (only once per hidden phase)
    if (!this.#suspended) {
      this.#suspended = true;
      this.#getRive()?.stopRendering();
    }

    // Workaround for Chrome bug with insertBefore:
    // retest after 10ms if boundingClientRect.width is 0
    this.#clearRetest();
    if (entry.boundingClientRect.width === 0) {
      this.#retestTimeoutId = setTimeout(() => this.#retest(), 10);
    }
  }

  #retest(): void {
    this.#retestTimeoutId = null;
    if (!this.#suspended) return;

    const rect = this.#canvas.getBoundingClientRect();
    const isIntersecting =
      rect.width > 0 &&
      rect.height > 0 &&
      rect.top <
        (window.innerHeight || document.documentElement.clientHeight) &&
      rect.bottom > 0 &&
      rect.left < (window.innerWidth || document.documentElement.clientWidth) &&
      rect.right > 0;

    if (isIntersecting) {
      this.#suspended = false;
      this.#getRive()?.startRendering();
    }
  }

  #clearRetest(): void {
    if (this.#retestTimeoutId !== null) {
      clearTimeout(this.#retestTimeoutId);
      this.#retestTimeoutId = null;
    }
  }
}
