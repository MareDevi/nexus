import { expect, test } from "nsh/test";
import { computeBufferSegment } from "./bufferBar";

test("computeBufferSegment returns zero segment when duration or cache is non-positive", () => {
  expect(computeBufferSegment(10, 0, 100)).toEqual({ startPercent: 10, widthPercent: 0 });
  expect(computeBufferSegment(10, 20, 0)).toEqual({ startPercent: 0, widthPercent: 0 });
  expect(computeBufferSegment(0, -5, 100)).toEqual({ startPercent: 0, widthPercent: 0 });
});

test("computeBufferSegment computes buffered ahead segment clamped to [0, 100]", () => {
  expect(computeBufferSegment(30, 15, 100)).toEqual({ startPercent: 30, widthPercent: 15 });
  expect(computeBufferSegment(90, 25, 100)).toEqual({ startPercent: 90, widthPercent: 10 });
  expect(computeBufferSegment(110, 10, 100)).toEqual({ startPercent: 100, widthPercent: 0 });
});
