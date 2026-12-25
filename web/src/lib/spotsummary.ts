// What the spot summary (components/SpotSummary) needs on top of lib/verdict. No rules of its own.

import type { ModelValue } from "./spread";

/**
 * The wind speed to put beside a verdict's word: that of the model that set the word, which is the one whose
 * direction the verdict carries (lib/verdict), so the number, the direction and the word are one model's.
 */
export const speedBehind = (values: readonly Pick<ModelValue, "speed" | "from">[], v: { from: number; hi: number }): number =>
  values.find((m) => m.from === v.from)?.speed ?? v.hi;
