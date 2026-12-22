import {
  applyStfVolumeDeltaInPlace, interpolateStfVolumeUnitRatioInPlace,
  resolveStfVolumeWorkingDimensions, volumeCloseGrayscaleInPlace,
} from "./stf-volume-closing";

test("nested basins use only complete 7x7 squares, including across a narrow bridge", () => {
  const w = 56, h = 30;
  const gate = new Float32Array(w*h).fill(1);
  const coc = Float32Array.from(gate, (_, i) => ((i*19)%17)/32 + (i%w < 27 ? 0.125 : 0.375));
  for (let y = 3; y < 27; y++) {
    gate.fill(0.5, y*w+3, y*w+25);
    gate.fill(0.5, y*w+31, y*w+53);
    if (y >= 13 && y < 17) gate.fill(0.5, y*w+25, y*w+31);
    if (y >= 8 && y < 22) {
      gate.fill(0.25, y*w+8, y*w+20);
      gate.fill(0.25, y*w+36, y*w+48);
    }
  }
  const globalMean = coc.reduce((a,b) => a+b, 0)/coc.length;
  const lo = Math.fround(globalMean*0.9), hi = Math.fround(globalMean*1.3);
  function lift(level: number, target: number, side = 0) {
    let n = 0, sum = 0;
    for (let y = 3; y < h-3; y++) {
      outer: for (let x = 3; x < w-3; x++) {
        if (side && (x-28)*side < 0) continue;
        for (let j = -3; j <= 3; j++) {
          for (let i = -3; i <= 3; i++) {
            if (gate[(y+j)*w+x+i] > level) continue outer;
          }
        }
        sum += coc[y*w+x];
        n++;
      }
    }
    expect(n).toBeGreaterThanOrEqual(30);
    const factor = Math.min(1, Math.max(0, (hi-Math.fround(sum/n))/(hi-lo)));
    return Math.fround(level + factor*(target-level));
  }
  const parent = lift(0.5, 1);
  const left = lift(0.25, parent, -1), right = lift(0.25, parent, 1);
  const expected = gate.map((v,i) => v === 1 ? 1 : v === 0.5 ? parent : i%w < 28 ? left : right);
  volumeCloseGrayscaleInPlace(gate, w, h, 100000, undefined, coc);
  expect(gate).toEqual(expected);
});

test("guarded delta replay preserves all bits at native and reduced resolutions", () => {
  const w = 360, h = 240;
  for (const limit of [w*h, 60000]) {
    const {workingWidth: x, workingHeight: y} = resolveStfVolumeWorkingDimensions(w,h,limit);
    const grid = Float32Array.from({length:x*y}, (_,i) => (i%11)/10);
    for (const strength of [80,160,320]) {
      const a = Float32Array.from({length:w*h}, (_,i) => i%w%24 < 12 && (i/w|0)%24 < 12 ? 0.71 : 0.8);
      const b = a.slice();
      const {delta} = interpolateStfVolumeUnitRatioInPlace(a,w,h,limit,strength,true,new Float32Array(x*y).fill(1),undefined,undefined,grid);
      if (!delta) throw new Error("Missing delta");
      expect(a.some((v,i) => v > b[i])).toBe(true);
      applyStfVolumeDeltaInPlace(b,w,h,delta,x,y);
      expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
    }
  }
});
