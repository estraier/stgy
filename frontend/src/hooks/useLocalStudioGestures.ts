import { useEffect } from "react";

// Only guard the active Studio. Portalled dialogs share the document viewport.
export function useLocalStudioGestures() {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("stgy-local-studio");

    // Mobile WebKit may claim an edge gesture before the first touchmove.
    // Leave controls, selection, zoomed pages and multi-touch to the browser.
    function guardEdge(event: TouchEvent) {
      if (!event.cancelable || event.touches.length !== 1 || (window.visualViewport?.scale ?? 1) !== 1) return;
      const x = event.touches[0].clientX;
      if (x > 16 && x < root.clientWidth - 16) return;
      if (event.target instanceof Element && event.target.closest(
        'input, textarea, select, button, label, a, [contenteditable], [role="alert"], [role="status"], [data-studio-copy]',
      )) return;
      event.preventDefault();
    }

    if (window.CSS?.supports("-webkit-touch-callout", "none")) {
      document.addEventListener("touchstart", guardEdge, { capture: true, passive: false });
    }
    return () => {
      document.removeEventListener("touchstart", guardEdge, true);
      root.classList.remove("stgy-local-studio");
    };
  }, []);
}
