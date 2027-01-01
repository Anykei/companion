import { ref, shallowRef } from 'vue';
import { checkImageSize, cropRectangle } from './image';
import type { Point, Rectangle } from './image';
import { errorText, ipc } from './ipc';
import type { GameDiagnostic, GamePreview, GameProfile, GameSessionStatus, GameZone } from './types';

const calibrationKey = 'companion-lab.game-calibration.v1';
type Calibration = { language: 'ru'; aspect: number; zone: GameZone };

function validZone(zone: GameZone): boolean {
  return [zone.x, zone.y, zone.width, zone.height].every(Number.isFinite)
    && zone.x >= 0 && zone.y >= 0 && zone.width > 0 && zone.height > 0
    && zone.x + zone.width <= 1.00000001 && zone.y + zone.height <= 1.00000001;
}

function loadCalibrations(): Partial<Record<GameProfile, Calibration>> {
  try {
    const saved = JSON.parse(localStorage.getItem(calibrationKey) ?? '{}') as Partial<Record<GameProfile, Calibration>>;
    const result: Partial<Record<GameProfile, Calibration>> = {};
    for (const profile of ['synthetic', 'war_thunder'] as const) {
      const item = saved?.[profile];
      if (item?.language === 'ru' && Number.isFinite(item.aspect) && item.aspect > 0 && item.zone && validZone(item.zone)) {
        const { x, y, width, height } = item.zone;
        result[profile] = { language: 'ru', aspect: item.aspect, zone: { x, y, width, height } };
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function useGameSession(receive: (status: GameSessionStatus) => void) {
  const profile = ref<GameProfile>('synthetic');
  const preview = shallowRef<GamePreview>();
  const selection = ref<Rectangle>();
  const probe = shallowRef<GameDiagnostic>();
  const choices = shallowRef<Awaited<ReturnType<typeof ipc.gameSessionSources>>>();
  const busy = ref(false);
  const error = ref('');
  const saved = ref(false);
  let generation = 0;
  let ownsSetup = false;
  let disposed = false;

  function clearPreview() {
    preview.value = undefined;
    selection.value = undefined;
    probe.value = undefined;
    choices.value = undefined;
    saved.value = false;
  }

  function run<T>(request: () => Promise<T>, apply: (result: T) => void, interrupt = false) {
    if (disposed || (busy.value && !interrupt)) return;
    const attempt = ++generation;
    busy.value = true;
    error.value = '';
    return request().then((result) => {
      if (attempt === generation) apply(result);
    }).catch((reason) => {
      if (attempt === generation) error.value = errorText(reason);
    }).finally(() => {
      if (attempt === generation) busy.value = false;
    });
  }

  function useCalibration() {
    const frame = preview.value;
    if (!frame) return;
    const stored = loadCalibrations()[profile.value];
    if (!stored || Math.abs(frame.width / frame.height / stored.aspect - 1) > 0.01) {
      selection.value = cropRectangle(
        { x: frame.width * 0.2, y: frame.height * 0.4 },
        { x: frame.width * 0.8, y: frame.height * 0.6 },
        frame,
      );
      return;
    }
    const { x, y, width, height } = stored.zone;
    selection.value = cropRectangle(
      { x: Math.round(x * frame.width), y: Math.round(y * frame.height) },
      { x: Math.round((x + width) * frame.width), y: Math.round((y + height) * frame.height) },
      frame,
    );
  }

  function changeProfile(next: GameProfile) {
    profile.value = next;
    probe.value = undefined;
    saved.value = false;
    useCalibration();
  }

  function chooseWindow() {
    if (busy.value) return;
    clearPreview();
    ownsSetup = true;
    return run(ipc.gameSessionSources, (items) => {
      choices.value = items;
    });
  }

  function selectWindow(id: string) {
    if (!choices.value?.some((choice) => choice.id === id)) return;
    clearPreview();
    ownsSetup = true;
    return run(() => ipc.gameSessionSelect(id), (frame) => {
      checkImageSize(frame.width, frame.height);
      preview.value = frame;
      useCalibration();
    });
  }

  function selectZone(start: Point, end: Point) {
    if (!preview.value || busy.value) return;
    selection.value = cropRectangle(start, end, preview.value);
    probe.value = undefined;
    saved.value = false;
  }

  function normalizedZone(): GameZone | undefined {
    const frame = preview.value;
    const rect = selection.value;
    if (!frame || !rect) return;
    const x = rect.x / frame.width;
    const y = rect.y / frame.height;
    const zone = { x, y, width: Math.min(rect.width / frame.width, 1 - x), height: Math.min(rect.height / frame.height, 1 - y) };
    if (validZone(zone)) return zone;
  }

  function checkZone() {
    const zone = normalizedZone();
    if (zone) return run(() => ipc.gameSessionProbe(zone, profile.value), (diagnostic) => {
      probe.value = diagnostic;
    });
  }

  function saveCalibration() {
    const frame = preview.value;
    const zone = normalizedZone();
    if (!frame || !zone || !probe.value) return;
    try {
      localStorage.setItem(calibrationKey, JSON.stringify({
        ...loadCalibrations(),
        [profile.value]: { language: 'ru', aspect: frame.width / frame.height, zone },
      }));
      saved.value = true;
    } catch (reason) { error.value = errorText(reason); }
  }

  function start() {
    const zone = normalizedZone();
    if (!zone || !probe.value) return;
    return run(() => ipc.gameSessionStart(zone, profile.value), (status) => {
      if (status.phase === 'watching' || status.phase === 'paused') {
        ownsSetup = false;
        clearPreview();
      }
      receive(status);
    });
  }

  function pause(paused: boolean) {
    return run(paused ? ipc.gameSessionPause : ipc.gameSessionResume, receive);
  }

  function stop() {
    clearPreview();
    return run(ipc.gameSessionStop, (status) => {
      ownsSetup = false;
      receive(status);
    }, true);
  }

  function updateCount(enabled: boolean, update: (enabled: boolean) => Promise<void>) {
    return run(() => update(enabled), () => undefined);
  }

  function discardConfiguration() {
    ownsSetup = false;
    generation += 1;
    busy.value = false;
    clearPreview();
  }

  function dispose() {
    disposed = true;
    const shouldStop = ownsSetup;
    discardConfiguration();
    if (shouldStop) void ipc.gameSessionStop().then(receive).catch(() => undefined);
  }

  return { profile, preview, selection, probe, choices, busy, error, saved,
    changeProfile, chooseWindow, selectWindow, selectZone, checkZone, saveCalibration, start, pause, stop,
    updateCount, discardConfiguration, dispose };
}
