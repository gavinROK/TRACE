import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, expect } from "vitest";
import { takeUnexpectedRequests } from "./api";

// jsdom leaves out a few browser interfaces the dialog, menu and tab
// components ask for. These are the smallest stand-ins that let them run.
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const scope = globalThis as Record<string, unknown>;
scope.ResizeObserver ??= NoopObserver;
scope.IntersectionObserver ??= NoopObserver;
if (typeof window !== "undefined") {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  const element = window.Element.prototype as unknown as Record<string, unknown>;
  element.scrollIntoView ??= () => {};
  element.hasPointerCapture ??= () => false;
  element.setPointerCapture ??= () => {};
  element.releasePointerCapture ??= () => {};
}

afterEach(() => {
  cleanup();
  // A request no test answered is a failure, not something to shrug off:
  // it means the interface asked the API for something nobody expected.
  expect(takeUnexpectedRequests()).toEqual([]);
});
