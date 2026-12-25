export function createImageTabs<T>(
  load: (file: File, signal: AbortSignal, reveal: () => void) => Promise<T>,
  paint: (file: File, preview: T) => void,
  leave: () => void,
  showResult: () => void,
) {
  const pane = document.getElementById("image-pane")!;
  const list = document.getElementById("image-tabs")!;
  const panel = document.getElementById("image-tab-panel")!;
  const source = document.getElementById("input-preview-panel")!;
  const message = document.getElementById("input-preview-message")!;
  const result = document.getElementById("result-slot")!;
  let files: File[] = [];
  let resultState: "absent" | "pending" | "ready" = "absent";
  let active = -1;
  let request: AbortController | undefined;
  let lastInput = 0;

  function select(index: number) {
    if (index < 0 || index >= list.children.length) return;
    request?.abort();
    leave();
    active = index;
    const tab = list.children[index] as HTMLElement;
    for (const button of Array.from(list.children) as HTMLElement[]) {
      button.setAttribute("aria-selected", String(button === tab));
      (button as HTMLElement).style.opacity = button === tab ? "1" : "0.5";
      button.tabIndex = button === tab ? 0 : -1;
    }
    panel.setAttribute("aria-labelledby", tab.id);
    const box = tab.getBoundingClientRect(), viewport = list.getBoundingClientRect();
    if (box.left < viewport.left) list.scrollLeft += box.left - viewport.left;
    else if (box.right > viewport.right) list.scrollLeft += box.right - viewport.right;
    const isResult = index === files.length;
    const ready = isResult && resultState === "ready";
    result.hidden = !ready;
    source.hidden = ready;
    message.textContent = isResult ? "Processing…" : "Loading image…";
    message.hidden = false;
    if (isResult) {
      if (ready) showResult();
      return;
    }
    lastInput = index;
    const { signal } = request = new AbortController();
    const reveal = () => {
      if (signal.aborted) return;
      message.hidden = true;
      result.hidden = false;
      source.hidden = true;
    };
    void load(files[index], signal, reveal).then(preview => {
      if (signal.aborted) return;
      paint(files[index], preview);
      reveal();
    }).catch(error => {
      if (signal.aborted) return;
      result.hidden = true;
      source.hidden = false;
      message.hidden = false;
      message.textContent = error instanceof Error ? error.message : String(error);
    });
  }

  function setStatus(index: number, edited = false, applied = false) {
    const button = list.children[index] as HTMLButtonElement;
    const name = index === files.length ? "Result" : files[index].name;
    button.style.color = edited ? "#b91c1c" : applied ? "#1d4ed8" : "#000000";
    button.title = name + (edited ? " (edited)" : applied ? " (applied)" : "");
    button.setAttribute("aria-label", button.title);
  }

  function addTab(label: string, title: string) {
    const index = list.children.length;
    const button = document.createElement("button");
    button.type = "button";
    button.id = "image-tab-" + index;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", panel.id);
    button.title = title;
    button.textContent = label;
    button.className = "min-w-9 shrink-0 rounded-lg bg-gray-100 px-3 py-2 text-sm font-medium hover:bg-gray-200 aria-selected:bg-gray-200" +
      (index === files.length ? " ml-2" : "");
    button.onclick = () => {
      if (active !== index || (!source.hidden && resultState !== "pending")) select(index);
    };
    button.onkeydown = event => {
      const n = list.children.length;
      const next = event.key === "Home" ? 0 : event.key === "End" ? n - 1 :
        event.key === "ArrowRight" ? (index + 1) % n : event.key === "ArrowLeft" ? (index + n - 1) % n : -1;
      if (next < 0) return;
      event.preventDefault();
      select(next);
      (list.children[next] as HTMLElement).focus({ preventScroll: true });
    };
    list.append(button);
    setStatus(index);
  }

  function reset(next: File[]) {
    request?.abort();
    files = next;
    resultState = "absent";
    active = -1;
    lastInput = 0;
    list.replaceChildren();
    list.scrollLeft = 0;
    pane.hidden = !files.length;
    files.forEach((file, i) => addTab(String(i + 1), file.name));
    if (files.length) select(0);
  }

  return {
    reset,
    markEdited(edited: boolean, applied = false) {
      const isResult = active === files.length;
      if (active < 0 || (isResult && resultState !== "ready")) return;
      setStatus(active, edited, applied && !isResult);
    },
    reload() {
      if (active >= 0 && active < files.length) select(active);
    },
    begin() {
      if (!files.length) return;
      if (resultState === "absent") addTab("Result", "Result");
      resultState = "pending";
      select(files.length);
      setStatus(files.length);
    },
    finish(success: boolean) {
      if (resultState !== "pending") return;
      resultState = success ? "ready" : "absent";
      if (!success) list.lastElementChild?.remove();
      if (active === files.length) select(success ? files.length : lastInput);
    },
    dispose() { reset([]); },
  };
}
