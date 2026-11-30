import { expect, it } from "vite-plus/test";

import { pcm16Base64, pcm16FromBase64 } from "./coordinatorCall";

it("round-trips microphone samples through the PCM16 wire format", () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]);
  const decoded = pcm16FromBase64(pcm16Base64(samples));
  expect(decoded).toHaveLength(samples.length);
  // Out-of-range input clamps to full scale.
  const expected = [0, 0.5, -0.5, 1, -1, 1, -1];
  decoded.forEach((sample, index) => expect(sample).toBeCloseTo(expected[index]!, 3));
});
