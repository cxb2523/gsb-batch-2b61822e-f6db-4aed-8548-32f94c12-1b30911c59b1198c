import { CanvasVisibilityController } from './canvas-visibility.controller';

describe('CanvasVisibilityController', () => {
  let canvas: HTMLCanvasElement;
  let rive: { startRendering: jest.Mock; stopRendering: jest.Mock };
  let observer: { registerCallback: jest.Mock; removeCallback: jest.Mock };
  let controller: CanvasVisibilityController;

  const emit = (isIntersecting: boolean, width = 100): void => {
    const callback = observer.registerCallback.mock.calls[0][1] as (
      entry: IntersectionObserverEntry,
    ) => void;
    callback({
      isIntersecting,
      boundingClientRect: { width },
    } as IntersectionObserverEntry);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    canvas = document.createElement('canvas');
    rive = { startRendering: jest.fn(), stopRendering: jest.fn() };
    observer = { registerCallback: jest.fn(), removeCallback: jest.fn() };
    controller = new CanvasVisibilityController({
      canvas,
      elementObserver: observer,
      getRive: () => rive,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('registers once even when started twice', () => {
    controller.start();
    controller.start();

    expect(observer.registerCallback).toHaveBeenCalledTimes(1);
    expect(observer.registerCallback.mock.calls[0][0]).toBe(canvas);
  });

  it('stops rendering when hidden and starts it when visible', () => {
    controller.start();

    emit(false);
    expect(rive.stopRendering).toHaveBeenCalledTimes(1);
    expect(controller.isSuspended).toBe(true);

    emit(true);
    expect(rive.startRendering).toHaveBeenCalledTimes(1);
    expect(controller.isSuspended).toBe(false);
  });

  it('keeps stop/start calls balanced across repeated off-screen/on-screen rounds', () => {
    controller.start();

    for (let round = 0; round < 50; round++) {
      // Duplicate hidden notifications (IntersectionObserver can redeliver)
      emit(false);
      emit(false);
      emit(true);
    }

    expect(rive.stopRendering).toHaveBeenCalledTimes(50);
    expect(rive.startRendering).toHaveBeenCalledTimes(50);
  });

  it('does not stop rendering twice for consecutive hidden notifications', () => {
    controller.start();

    emit(false);
    emit(false);
    emit(false);

    expect(rive.stopRendering).toHaveBeenCalledTimes(1);
  });

  it('does not start rendering twice for consecutive visible notifications', () => {
    controller.start();

    emit(true);
    emit(true);
    emit(true);

    expect(rive.startRendering).not.toHaveBeenCalled();

    emit(false);
    emit(true);
    emit(true);

    expect(rive.startRendering).toHaveBeenCalledTimes(1);
  });

  it('suspends a fresh instance created while off-screen and resumes it once', () => {
    // Host swaps the live Rive instance through the getRive closure
    let current = rive;
    controller = new CanvasVisibilityController({
      canvas,
      elementObserver: observer,
      getRive: () => current,
    });
    controller.start();
    emit(false);
    expect(rive.stopRendering).toHaveBeenCalledTimes(1);

    // A brand-new Rive instance replaces the old one during the hidden phase
    const freshRive = {
      startRendering: jest.fn(),
      stopRendering: jest.fn(),
    };
    current = freshRive;
    controller.reapplyToInstance();
    expect(freshRive.stopRendering).toHaveBeenCalledTimes(1);
    expect(freshRive.startRendering).not.toHaveBeenCalled();

    // A second reapplication stays balanced (still one suspension phase)
    controller.reapplyToInstance();
    expect(freshRive.stopRendering).toHaveBeenCalledTimes(2);

    // Becoming visible resumes exactly once
    emit(true);
    expect(freshRive.startRendering).toHaveBeenCalledTimes(1);
    emit(true);
    expect(freshRive.startRendering).toHaveBeenCalledTimes(1);
  });

  it('does not touch a fresh instance created while visible', () => {
    let current = rive;
    controller = new CanvasVisibilityController({
      canvas,
      elementObserver: observer,
      getRive: () => current,
    });
    controller.start();
    const freshRive = {
      startRendering: jest.fn(),
      stopRendering: jest.fn(),
    };
    current = freshRive;

    controller.reapplyToInstance();

    expect(freshRive.stopRendering).not.toHaveBeenCalled();
    expect(freshRive.startRendering).not.toHaveBeenCalled();
  });

  it('retests a zero-width hidden canvas and resumes if it is on screen', () => {
    controller.start();
    jest.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      width: 100,
      height: 100,
      top: 0,
      bottom: 100,
      left: 0,
      right: 100,
    } as DOMRect);

    emit(false, 0);
    expect(rive.startRendering).not.toHaveBeenCalled();

    jest.advanceTimersByTime(10);
    expect(rive.startRendering).toHaveBeenCalledTimes(1);
    expect(controller.isSuspended).toBe(false);
  });

  it('does not retest when the canvas has a real size', () => {
    controller.start();
    emit(false, 100);

    jest.advanceTimersByTime(50);
    expect(rive.startRendering).not.toHaveBeenCalled();
  });

  it('stop() unregisters and resumes rendering it had paused', () => {
    controller.start();
    emit(false);

    controller.stop();

    expect(observer.removeCallback).toHaveBeenCalledWith(canvas);
    expect(rive.startRendering).toHaveBeenCalledTimes(1);
    expect(controller.isSuspended).toBe(false);
  });

  it('stop() does not touch rendering when it never paused it', () => {
    controller.start();

    controller.stop();

    expect(rive.startRendering).not.toHaveBeenCalled();
  });

  it('stop() cancels a pending retest', () => {
    controller.start();
    emit(false, 0);

    controller.stop();
    rive.startRendering.mockClear();
    jest.advanceTimersByTime(50);

    expect(rive.startRendering).not.toHaveBeenCalled();
  });

  it('ignores a missing Rive instance', () => {
    controller = new CanvasVisibilityController({
      canvas,
      elementObserver: observer,
      getRive: () => null,
    });
    controller.start();

    expect(() => emit(false)).not.toThrow();
    expect(() => controller.stop()).not.toThrow();
    expect(() => controller.reapplyToInstance()).not.toThrow();
  });

  it('can be restarted after stop()', () => {
    controller.start();
    controller.stop();
    controller.start();

    expect(observer.registerCallback).toHaveBeenCalledTimes(2);
  });
});
