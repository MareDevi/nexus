import { expect, test } from "nsh/test";
import { PlayIntentGate } from "./playIntent";

test("PlayIntentGate invalidates older intents on newer clicks, page exits, and account switches", () => {
  const gate = new PlayIntentGate();
  const first = gate.next();
  expect(gate.isCurrent(first)).toBe(true);

  const second = gate.next();
  expect(gate.isCurrent(first)).toBe(false);
  expect(gate.isCurrent(second)).toBe(true);

  gate.invalidate();
  expect(gate.isCurrent(second)).toBe(false);

  const third = gate.next();
  expect(gate.isCurrent(third)).toBe(true);
  gate.invalidate();
  expect(gate.isCurrent(third)).toBe(false);
});
