/** @jest-environment jsdom */
import { createImageTabs } from "./image-tabs";

function setup() {
  document.body.innerHTML = '<section id="image-pane"><div id="image-tabs"></div>' +
    '<div id="image-tab-panel"><div id="input-preview-panel">' +
    '<span id="input-preview-message"></span></div>' +
    '<div id="result-slot"></div></div></section>';
  const painted: string[] = [];
  const jobs: Array<{ finish: () => void; signal: AbortSignal }> = [];
  const tabs = createImageTabs<string>((file, signal) => new Promise(resolve => jobs.push({
    signal, finish: () => resolve(file.name),
  })), (_, p) => painted.push(p), () => {}, () => {});
  const buttons = () => Array.from(document.querySelectorAll("button"));
  const active = () => document.querySelector('[aria-selected="true"]')?.textContent;
  tabs.reset(["a", "b"].map(name => new File([], name)));
  return { tabs, jobs, painted, buttons, active };
}

test("pending Result does not steal a later input selection or duplicate on reprocess", () => {
  const { tabs, buttons, active } = setup();
  expect(buttons().map(b => b.textContent)).toEqual(["1", "2"]);
  expect(active()).toBe("1");
  tabs.begin();
  expect(active()).toBe("Result");
  expect(document.getElementById("result-slot")?.hidden).toBe(true);
  buttons()[1].click();
  tabs.finish(true);
  expect(active()).toBe("2");
  tabs.begin();
  tabs.finish(true);
  expect(buttons()).toHaveLength(3);
  expect(active()).toBe("Result");
  expect(document.getElementById("result-slot")?.hidden).toBe(false);
  tabs.begin();
  tabs.finish(false);
  expect(active()).toBe("2");
  expect(buttons()).toHaveLength(2);
});

test("late paints cannot overwrite a new tab, file selection or disposed pane", async () => {
  const { tabs, jobs, painted, buttons } = setup();
  buttons()[1].click();
  expect(jobs[0].signal.aborted).toBe(true);
  jobs[1].finish();
  jobs[0].finish();
  await Promise.resolve();
  expect(painted).toEqual(["b"]);
  buttons()[0].click();
  tabs.reset([new File([], "c")]);
  jobs[2].finish();
  tabs.dispose();
  jobs[3].finish();
  await Promise.resolve();
  expect(painted).toEqual(["b"]);
  expect(document.getElementById("image-pane")?.hidden).toBe(true);
});

test("input edit markers stay on their own tab and reset cancels the active load", () => {
  const { tabs, buttons, jobs } = setup();
  tabs.markEdited(true);
  expect(buttons()[0].textContent).toBe("1");
  buttons()[1].click();
  expect(buttons()[1].textContent).toBe("2");
  buttons()[0].click();
  tabs.markEdited(false);
  tabs.reload();
  expect(jobs[2].signal.aborted).toBe(true);
  expect(buttons()[0].textContent).toBe("1");
});

test("Result marker belongs to the completed run and clears on reset or reprocess", () => {
  const { tabs, buttons, active } = setup();
  tabs.begin();
  tabs.finish(true);
  tabs.markEdited(true);
  expect(active()).toBe("Result");
  expect(buttons()[2].style.color).toBe("rgb(185, 28, 28)");
  buttons()[0].click();
  expect(active()).toBe("1");
  buttons()[2].click();
  expect(active()).toBe("Result");
  tabs.markEdited(false);
  expect(active()).toBe("Result");
  tabs.markEdited(true);
  buttons()[1].click();
  tabs.begin();
  expect(active()).toBe("Result");
  expect(buttons()[2].title).toBe("Result");
});

test("selection only affects opacity and Apply colors survive tab changes", () => {
  const { tabs, buttons } = setup();
  const [first, second] = buttons();
  expect(first.style.opacity).toBe("1");
  expect(second.style.opacity).toBe("0.5");
  expect(first.style.color).toBe("rgb(0, 0, 0)");
  tabs.markEdited(false, true);
  expect(first.style.color).toBe("rgb(29, 78, 216)");
  second.click();
  expect(first.style.opacity).toBe("0.5");
  expect(second.style.opacity).toBe("1");
  first.click();
  tabs.markEdited(true, true);
  expect(first.style.color).toBe("rgb(185, 28, 28)");
  tabs.markEdited(false, true);
  expect(first.style.color).toBe("rgb(29, 78, 216)");
  expect(first.textContent).toBe("1");
});
