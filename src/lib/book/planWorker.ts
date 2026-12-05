// Worker: run the whole-book planner off the main thread. Assets are sent
// once ('assets'); each 'plan' request carries only settings and edits.
import { planBook, type BookPlan, type PlanInput } from './plan';
import type { BookAsset } from './types';

type Req =
  | { type: 'assets'; runners: BookAsset[]; buildings: BookAsset[] }
  | { type: 'plan'; id: number; settings: PlanInput['settings']; buildingEdits: PlanInput['buildingEdits']; pageEdits: PlanInput['pageEdits'] };

let runners: BookAsset[] = [];
let buildings: BookAsset[] = [];

self.onmessage = (e: MessageEvent<Req>) => {
  const msg = e.data;
  if (msg.type === 'assets') {
    runners = msg.runners;
    buildings = msg.buildings;
    return;
  }
  try {
    const plan: BookPlan = planBook(
      { runners, buildings, settings: msg.settings, buildingEdits: msg.buildingEdits, pageEdits: msg.pageEdits },
      (done, total, phase) => (self as unknown as Worker).postMessage({ type: 'progress', id: msg.id, done, total, phase }),
    );
    (self as unknown as Worker).postMessage({ type: 'done', id: msg.id, plan });
  } catch (err) {
    (self as unknown as Worker).postMessage({ type: 'error', id: msg.id, error: (err as Error).message || String(err) });
  }
};
