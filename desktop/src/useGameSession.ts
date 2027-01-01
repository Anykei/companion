import { ref, shallowRef } from 'vue';
import { errorText, ipc } from './ipc';
import type { GameAutoPreview, GameCatalogEntry, GameId, GameSessionStatus } from './types';

export function useGameSession(receive: (status: GameSessionStatus) => void) {
  const catalog = shallowRef<GameCatalogEntry[]>();
  const busy = ref(false);
  const error = ref('');
  const preview = shallowRef<GameAutoPreview>();
  const waitingPreview = ref(false);
  let generation = 0;
  let previewGeneration = 0;
  let disposed = false;

  async function run(request: (current: () => boolean) => Promise<void>, interrupt = false) {
    if (disposed || (busy.value && !interrupt)) return;
    const attempt = ++generation;
    busy.value = true;
    error.value = '';
    try { await request(() => attempt === generation); }
    catch (reason) { if (attempt === generation) error.value = errorText(reason); }
    finally { if (attempt === generation) busy.value = false; }
  }

  function loadCatalog() {
    void run(async (current) => {
      const entries = await ipc.gameAutoCatalog();
      if (current()) catalog.value = entries;
    });
  }

  function start(allowedGames: GameId[]) {
    return run(async (current) => {
      const status = await ipc.gameAutoStart(allowedGames);
      if (current()) receive(status);
    });
  }

  function stop() {
    dismissPreview();
    return run(async (current) => {
      const status = await ipc.gameAutoStop();
      if (current()) receive(status);
    }, true);
  }

  function pause(paused: boolean) {
    return run(async (current) => {
      const status = await (paused ? ipc.gameSessionPause() : ipc.gameSessionResume());
      if (current()) receive(status);
    });
  }

  async function restart(games: GameId[], current: () => boolean) {
    const stopped = await ipc.gameAutoStop();
    if (!current()) return;
    receive(stopped);
    if (!games.length) return;
    const started = await ipc.gameAutoStart(games);
    if (current()) receive(started);
  }

  function refreshObserver(games: GameId[]) {
    return run((current) => restart(games, current));
  }

  function changeAllowed(current: GameId[], id: GameId, allowed: boolean, enabled: boolean, save: (games: GameId[]) => void) {
    const next = allowed ? [...new Set([...current, id])] : current.filter((entry) => entry !== id);
    return run(async (isCurrent) => {
      save(next);
      if (enabled) await restart(next, isCurrent);
    });
  }

  async function authorize(id: GameId, path: string) {
    let verified = false;
    await run(async (current) => {
      const entries = await ipc.gameAutoAuthorize(id, path);
      if (!current()) return;
      catalog.value = entries;
      verified = entries.some(({ id: game, installed }) => game === id && installed);
    });
    return verified;
  }

  function showPreview() {
    return run(async (current) => {
      const request = ++previewGeneration;
      waitingPreview.value = true;
      try {
        const result = await ipc.gameAutoPreview();
        if (current() && request === previewGeneration) preview.value = result;
      } finally {
        if (request === previewGeneration) waitingPreview.value = false;
      }
    });
  }

  function dismissPreview() {
    previewGeneration += 1;
    waitingPreview.value = false;
    preview.value = undefined;
  }

  function dispose() {
    disposed = true;
    generation += 1;
    dismissPreview();
  }

  return { catalog, busy, error, preview, waitingPreview, loadCatalog, start, stop, pause, changeAllowed, authorize,
    refreshObserver, showPreview, dismissPreview, run, dispose };
}
