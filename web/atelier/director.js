// Both clients sample one semantic timeline. No model or renderer owns its timers.
const allowedGestures = new Set(["wave", "shy", "joy", "point", "think"]);
const attendAt = 350;
const attendEnd = 930;
const thinkAt = 4000;
const longAt = 12000;
const longEnd = 13350;
const pauseDelay = 1500;
const accentAfter = 8500;
const accentDuration = 1500;

export function sceneNow() {
  return performance.timeOrigin + performance.now();
}

export function createDirector() {
  let epoch = 0, serial = 0, previous = "", previousAt = 0;
  let turn, gesture, transition, sound;
  let cooldown = 0, hidden = false, reduced = false, quiet = false;
  let waiting = "expressive", effects = true;

  function reset() {
    epoch++;
    serial++;
    previous = "";
    turn = gesture = transition = sound = undefined;
    cooldown = 0;
    return epoch;
  }

  function display({ hide = false, reduce = false, wait = waiting, quiet: calm = false, effects: fx = effects } = {}) {
    if (hide === hidden && reduce === reduced && wait === waiting && calm === quiet && fx === effects) return;
    if (hide !== hidden || reduce !== reduced || calm !== quiet) {
      previous = "";
      gesture = transition = undefined;
      cooldown = 0;
      if (turn) {
        turn.accentUntil = 0;
        turn.resumed = true;
      }
    }
    hidden = hide;
    reduced = reduce;
    quiet = calm;
    waiting = wait;
    effects = fx;
  }

  function begin(version, id, time, restored, kind = "reflect") {
    if (version !== epoch || !id || !Number.isFinite(time) || turn) return false;
    turn = { id, start: time, first: null, last: null, pointed: false, ...restored,
      series: kind === "compare" ? "think.compare" : "think.reflect", resumed: Boolean(restored),
      accentAt: 0, accentUntil: 0, lastAccent: restored?.pointed ? Infinity : -Infinity, accentCount: 0 };
    gesture = transition = sound = undefined;
    return true;
  }

  function data(version, id, time, text) {
    if (version !== epoch || turn?.id !== id || !Number.isFinite(time)
        || time < (turn.last ?? turn.start) || typeof text !== "string" || !text.trim()) return false;
    if (turn.first === null) {
      turn.first = time;
      gesture = undefined;
      if (time - turn.start >= thinkAt && waiting !== "still" && !hidden && !reduced) {
        transition = { action: turn.series, phase: "ready", at: time, until: time + 900, legacy: "idle" };
      }
    }
    turn.last = time;
    if (!hidden && !reduced && !quiet && time - turn.first >= accentAfter
        && time - turn.lastAccent >= 10000 && /[.!?…][»"'”)]*\s*$/u.test(text)) {
      turn.accentAt = turn.lastAccent = time;
      turn.accentUntil = time + accentDuration;
      turn.accentCount++;
      turn.pointed = true;
    }
    return true;
  }

  function end(version, id, time, outcome = "done") {
    if (version !== epoch || turn?.id !== id) return false;
    const finished = turn;
    turn = gesture = transition = undefined;
    if (outcome !== "done") sound = undefined;
    if (Number.isFinite(time) && !hidden && !reduced) {
      if (finished.first === null && time - finished.start >= thinkAt && waiting !== "still") {
        transition = { action: finished.series, phase: "out", at: time, until: time + 850, legacy: "idle" };
      } else if (outcome === "done" && finished.first !== null && time - finished.first > 350 && !quiet) {
        transition = { action: "settle", phase: "once", at: time, until: time + 850, legacy: "idle" };
      }
    }
    return true;
  }

  function audio(version, id, time, playing) {
    if (version !== epoch || !Number.isFinite(time)) return false;
    if (playing && turn?.id === id && !sound) {
      sound = { id, at: time };
      return true;
    }
    if (!playing && sound?.id === id) {
      sound = undefined;
      return true;
    }
    return false;
  }

  function touch(version, time, clip, duration) {
    if (version !== epoch || hidden || reduced || quiet || !Number.isFinite(time) || time < cooldown
        || !allowedGestures.has(clip) || !Number.isFinite(duration) || duration <= 0) return false;
    gesture = { action: clip === "think" ? "look" : clip, legacy: clip, phase: "once", at: time,
      until: time + Math.min(duration, 3000) };
    cooldown = gesture.until + 500;
    return true;
  }

  function cancelTouch() { gesture = undefined; }

  function sample(time) {
    if (gesture && time >= gesture.until) gesture = undefined;
    if (transition && time >= transition.until) transition = undefined;

    let action = "idle", phase = "hold", clip = "idle", cue = "none", stampMs = 0;
    let nextAt;
    const set = (command) => {
      action = command.action;
      phase = command.phase;
      clip = command.legacy;
      stampMs = command.at;
      nextAt = command.until;
    };

    if (hidden || reduced) {
      action = phase = null;
      clip = hidden ? "off" : "still";
    } else if (sound) {
      set({ action: "talk", phase: "hold", legacy: "talk", at: sound.at });
    } else if (gesture || transition) {
      set(gesture ?? transition);
    } else if (turn) {
      if (turn.first === null) {
        const delay = time - turn.start;
        const animated = waiting !== "still";
        const expressive = waiting === "expressive" && !quiet && !turn.resumed;
        if (!animated || delay < attendAt) {
          action = phase = null;
          clip = "still";
        } else if (delay < attendEnd && !quiet && !turn.resumed) {
          set({ action: "attend", phase: "once", legacy: "idle", at: turn.start + attendAt, until: turn.start + attendEnd });
        } else if (delay >= thinkAt) {
          set({ action: turn.series, phase: "sequence", legacy: "think", at: turn.start + thinkAt });
          if (expressive && delay >= longAt && delay < longEnd) {
            set({ action: turn.series, phase: "micro", legacy: "think", at: turn.start + longAt });
            if (effects) cue = "sweat";
          }
        }
        if (animated) {
          const thresholds = [attendAt, attendEnd, thinkAt, ...(expressive ? [longAt, longEnd] : [])];
          const next = thresholds.find((threshold) => threshold > delay);
          if (next !== undefined) nextAt = turn.start + next;
        }
      } else if (turn.last !== null && time - turn.last < pauseDelay && time < turn.accentUntil) {
        set({ action: turn.accentCount % 2 ? "explain" : "point", phase: "once", legacy: "point",
          at: turn.accentAt, until: Math.min(turn.accentUntil, turn.last + pauseDelay) });
      }
    }

    const requestId = turn?.id ?? sound?.id ?? null;
    const key = JSON.stringify([epoch, requestId, action, phase, clip, stampMs]);
    const changed = key !== previous;
    if (changed) {
      serial++;
      previous = key;
      previousAt = stampMs || time;
    }
    return { epoch, requestId, serial, clip, cue, action, phase, stampMs: previousAt, variant: undefined,
      changed, nextAt, pointed: turn?.pointed ?? false };
  }

  return { reset, display, begin, data, end, audio, touch, cancelTouch, sample };
}
