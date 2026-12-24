// How long a show lasts, computed server-side so the site knows exactly when a
// result stops being a spoiler. These are the same formulas the player uses to
// animate each game: keep them in sync with qori-frontend/src/components/show/
// {Rockets,Bombs,Roulette}Game.tsx and ShowPlayer.tsx (test/showTiming.test.ts
// pins the numbers on both sides).
import type { Show, ShowStage } from "../show";

/** Pause between two stages, and per elimination in the older step-based games. */
export const GAP_MS = 2200;
export const STEP_MS = 1050;
/** Head start so every viewer has loaded the player before the first frame. */
export const LEAD_IN_MS = 8000;
/** Time the result screen needs to appear after the last stage. */
const OUTRO_MS = 1500;

function rocketsMs(stage: ShowStage): number {
  const LEAD = 1400, ROAM = 1700, LOCK = 900, METEOR = 420, POP_EACH = 90, GAPW = 500, TAIL = 900;
  const el = stage.eliminated ?? [];
  const waves = ((stage.data?.waves as number[][]) ?? (el.length ? [el] : [])).filter((w) => w.length);
  let t = LEAD;
  for (const w of waves) t += ROAM + LOCK + METEOR + w.length * POP_EACH + GAPW;
  return t + TAIL;
}

function bombsMs(stage: ShowStage): number {
  const ANN = 1500, SWEEP = 2000, COUNT_EACH = 560, CELL_MS = 62, CROSS_HOLD = 950;
  const DROP = 620, BOUNCE = 760, SIT = 950, MINI_BASE = 260, MINI_EACH = 95, ENTRY = 560, HOP = 580, RELERP = 450;
  type Ev = { type: string; target?: number; host?: number; victim?: number; victims?: number[]; decoys?: number[] };
  const cols = (stage.data?.cols as number) ?? 10;
  const events = (stage.data?.events as Ev[]) ?? (stage.eliminated ?? []).map((v) => ({ type: "jump", victim: v, decoys: [] }) as Ev);
  let ids = ((stage.data?.gridOrder as number[]) ?? stage.aliveBefore ?? []).slice();
  let t = 600; let prev: string | null = null;
  for (const ev of events) {
    const victims = ev.victims ?? (ev.victim != null ? [ev.victim] : []);
    const annEnd = t + (ev.type !== prev ? ANN : 400); prev = ev.type;
    let reflowAt: number;
    if (ev.type === "cross") {
      const slot = new Map(ids.map((id, i) => [id, i]));
      const detAt = annEnd + SWEEP + COUNT_EACH * 3;
      const ts = slot.get(ev.target ?? victims[0]) ?? 0;
      const tc = ts % cols, tr = Math.floor(ts / cols);
      let last = detAt;
      for (const id of victims) {
        const s = slot.get(id) ?? 0;
        last = Math.max(last, detAt + 130 + (Math.abs((s % cols) - tc) + Math.abs(Math.floor(s / cols) - tr)) * CELL_MS);
      }
      reflowAt = last + CROSS_HOLD;
    } else if (ev.type === "pine") {
      reflowAt = annEnd + DROP + BOUNCE + SIT + MINI_BASE + Math.max(1, victims.length) * MINI_EACH + 800;
    } else {
      reflowAt = annEnd + ENTRY + ((ev.decoys ?? []).length + 1) * HOP + 900;
    }
    const gone = new Set(victims);
    ids = ids.filter((id) => !gone.has(id));
    t = reflowAt + RELERP + 250;
  }
  return t + 700;
}

function rouletteMs(stage: ShowStage): number {
  const OPEN = 440, INS_EACH = 280, CLOSE = 340, WHIRL = 1250, SPIN1 = 2300, SPIN2 = 420, AIM = 640, RESULT = 660, CELEB = 4600;
  type Shot = { cycle: number; bullets: number; shot: number };
  const shots = (stage.data?.shots as Shot[]) ?? [];
  let t = 400, prevCycle = 0;
  for (const sh of shots) {
    if (sh.cycle !== prevCycle) { t += OPEN + sh.bullets * INS_EACH + CLOSE + WHIRL; prevCycle = sh.cycle; }
    t += (sh.shot === 0 ? SPIN1 : SPIN2) + AIM + RESULT;
  }
  return t + CELEB;
}

export function stageMs(stage: ShowStage): number {
  switch (stage.game) {
    case "ROCKETS": return rocketsMs(stage);
    case "BOMBS": return bombsMs(stage);
    case "ROULETTE": return rouletteMs(stage);
    default: return (stage.eliminated?.length ?? 0) * STEP_MS;
  }
}

/** Total playing time of a show, from its first frame to the result screen. */
export function showDurationMs(show: Pick<Show, "stages">): number {
  const stages = show.stages ?? [];
  return stages.reduce((acc, s, i) => acc + stageMs(s) + (i < stages.length - 1 ? GAP_MS : 0), 0) + OUTRO_MS;
}
