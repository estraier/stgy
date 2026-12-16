import {
  StfCocVolumeAccumulator, buildStfCocVolumeContributionMap,
} from "./stf-coc-volume-contribution";
import { volumeCloseGrayscaleInPlace, interpolateStfVolumeUnitRatioInPlace } from "./stf-volume-closing";

describe("CoC P3/P97 + P50 Scaled Log Volume Closing experiment", () => {
  test("normalized auxiliary P50 becomes 0.5 without changing endpoint order", () => {
    const raw = Float32Array.from({ length: 1001 }, (_, i) => (i / 1000) ** 4);
    const mapped = buildStfCocVolumeContributionMap(raw);
    expect(mapped[0]).toBe(0);
    expect(mapped[mapped.length - 1]).toBe(1);
    expect(mapped[500]).toBeCloseTo(0.5, 4);
    for (let i = 1; i < mapped.length; i++) expect(mapped[i]).toBeGreaterThanOrEqual(mapped[i-1]);
  });

  test("uniform CoC gives neutral contribution instead of indiscriminate basin filling", () => {
    expect(Array.from(buildStfCocVolumeContributionMap(new Float32Array(21).fill(0))))
      .toEqual(new Array(21).fill(1));
    expect(Array.from(buildStfCocVolumeContributionMap(new Float32Array(21).fill(0.4))))
      .toEqual(new Array(21).fill(1));
  });

  test("stripes form the same work-grid CoC map as a single frame", () => {
    const width = 53, height = 39, maxPixels = 370;
    const original = Float32Array.from({ length: width * height }, (_, p) => {
      const x = p % width, y = Math.floor(p / width);
      return 0.002 + 0.9 * ((x * 17 + y * 13) % 89) / 89;
    });
    const all = new StfCocVolumeAccumulator(width, height, maxPixels);
    const stripe = new StfCocVolumeAccumulator(width, height, maxPixels);
    all.addStripe(0, original);
    for (let y = 0; y < height; y += 7) {
      stripe.addStripe(y, original.subarray(y * width, Math.min(height, y + 7) * width));
    }
    expect(stripe.finish()).toEqual(all.finish());
  });

  test("low CoC reduces the depression volume while high CoC preserves existing threshold", () => {
    const width = 3, height = 3;
    const base = Float32Array.from({length:9}, (_,i)=>i===4?0.25:1);
    const old = base.slice(), low = base.slice(), high=base.slice();
    volumeCloseGrayscaleInPlace(old,width,height,0.5);
    const lowWeights = new Float32Array(9).fill(1); lowWeights[4]=0.2;
    const highWeights = new Float32Array(9).fill(1);
    volumeCloseGrayscaleInPlace(low,width,height,0.5,lowWeights);
    volumeCloseGrayscaleInPlace(high,width,height,0.5,highWeights);
    expect(old[4]).toBeCloseTo(0.25);
    expect(high).toEqual(old);
    expect(low[4]).toBeGreaterThan(0.25);
  });

  test("Off path still matches optional all-one contributions", () => {
    const width=32,height=32;
    const base = Float32Array.from({length:width*height},(_,i)=>{
      const x=i%width,y=Math.floor(i/width);
      return x>=9 && x<23 && y>=9 && y<23 ? 0.15 : 1;
    });
    const plain=base.slice(), ones=base.slice();
    volumeCloseGrayscaleInPlace(plain,width,height,95);
    volumeCloseGrayscaleInPlace(ones,width,height,95,new Float32Array(base.length).fill(1));
    expect(plain).toEqual(ones);
  });

  test("interpolated work-grid CoC correctly matches dimensions and never lowers Gate", () => {
    const width=24,height=22,maxPixels=200;
    const accumulator=new StfCocVolumeAccumulator(width,height,maxPixels);
    const raw=Float32Array.from({length:width*height},(_,i)=>((i*7)%101)/100);
    accumulator.addStripe(0,raw);
    const weights=accumulator.finish();
    const source=new Float32Array(raw.length).fill(0.9);
    for(let y=7;y<15;y++) for(let x=7;x<17;x++) source[y*width+x]=0.1;
    const before=source.slice();
    const result=interpolateStfVolumeUnitRatioInPlace(source,width,height,maxPixels,256,true,weights);
    expect(weights.length).toBe(result.workingWidth*result.workingHeight);
    for(let i=0;i<source.length;i++) expect(source[i]).toBeGreaterThanOrEqual(before[i]);
    expect(() => interpolateStfVolumeUnitRatioInPlace(before,width,height,maxPixels,256,false,
      new Float32Array(12))).toThrow();
  });
});

describe("CoC volume adoption regression", () => {
  test("rejects duplicated or missing CoC stripes", () => {
    const incomplete = new StfCocVolumeAccumulator(11, 17, 50);
    incomplete.addStripe(0, new Float32Array(11 * 8).fill(0.4));
    expect(() => incomplete.finish()).toThrow();
    const duplicate = new StfCocVolumeAccumulator(11, 17, 50);
    duplicate.addStripe(0, new Float32Array(11 * 8).fill(0.4));
    expect(() => duplicate.addStripe(7, new Float32Array(11 * 4).fill(0.4))).toThrow();
  });
  test("work-grid CoC reduction matches direct pixel-center area binning", () => {
    const width = 53, height = 39, limit = 370;
    const raw = Float32Array.from({length: width * height}, (_, i) => 0.02 + 0.94 * ((i * 47) % 997) / 997);
    const accum = new StfCocVolumeAccumulator(width, height, limit);
    for (let y = 0; y < height; y += 6) {
      accum.addStripe(y, raw.subarray(y * width, Math.min(y + 6, height) * width));
    }
    const dims = { width: accum.workingWidth, height: accum.workingHeight };
    const sums = new Float64Array(dims.width * dims.height);
    const counts = new Uint32Array(sums.length);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const j = Math.min(dims.height - 1, Math.floor(y * dims.height / height)) * dims.width +
        Math.min(dims.width - 1, Math.floor(x * dims.width / width));
      sums[j] += raw[y * width + x];
      counts[j]++;
    }
    const expected = buildStfCocVolumeContributionMap(Float32Array.from(sums, (v, i) => v / counts[i]));
    expect(accum.finish()).toEqual(expected);
  });
});

test("corrected CoC above one is not clipped before volume normalization", () => {
  const input = Float32Array.of(0.2, 0.6, 1, 1.1, 1.3, Math.SQRT2);
  const accumulator = new StfCocVolumeAccumulator(3,2);
  accumulator.addStripe(0,input);
  const weights = accumulator.finish();
  expect(weights).toEqual(buildStfCocVolumeContributionMap(input.slice()));
  expect(weights[4]).toBeGreaterThan(weights[3]);
  expect(() => buildStfCocVolumeContributionMap(Float32Array.of(1.5))).toThrow();
});
