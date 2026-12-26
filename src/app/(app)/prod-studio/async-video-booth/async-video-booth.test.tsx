import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./page";

afterEach(() => { vi.unstubAllGlobals(); });

it("prevents saving a score before a device take", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace />);
  await screen.findByText("No saved entries yet.");
  const start = screen.getByText("Allow devices and start");
  expect(start).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Interview question"), { target: { value: "What did you deliver?" } });
  expect(start).toBeEnabled();
  fireEvent.click(screen.getByText("Score transcript"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Record one take");
  expect(screen.queryByLabelText("Local playback")).not.toBeInTheDocument();
  expect(api).toHaveBeenCalledTimes(1);
});

it("releases both tracks if permission is granted after cancellation", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null })));
  const videoStop = vi.fn();
  const audioStop = vi.fn();
  const device = { getTracks: () => [{ stop: videoStop }, { stop: audioStop }] };
  let allow!: (stream: typeof device) => void;
  const pending = new Promise<typeof device>(resolve => { allow = resolve; });
  const getUserMedia = vi.fn(() => pending);
  const original = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  const recorder = vi.fn();
  vi.stubGlobal("MediaRecorder", recorder);
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  try {
    render(<Workspace />);
    await screen.findByText("No saved entries yet.");
    fireEvent.change(screen.getByLabelText("Interview question"), { target: { value: "Tell us about a disagreement" } });
    fireEvent.click(screen.getByText("Allow devices and start"));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Cancel and release devices"));
    await act(async () => { allow(device); await pending; });
    expect(videoStop).toHaveBeenCalledOnce();
    expect(audioStop).toHaveBeenCalledOnce();
    expect(recorder).not.toHaveBeenCalled();
    expect(screen.queryByRole("timer")).not.toBeInTheDocument();
  } finally {
    if (original) Object.defineProperty(navigator, "mediaDevices", original);
    else Reflect.deleteProperty(navigator, "mediaDevices");
  }
});

it("starts at 30 seconds and ends automatically at two minutes", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null })));
  const stop = vi.fn();
  const track = { stop };
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [track] }));
  const devices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
  const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  const revoke = vi.fn();
  const begin = vi.fn();
  const end = vi.fn();
  class Recorder {
    state = "inactive";
    mimeType = "video/webm";
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    start(ms: number) { begin(ms); this.state = "recording"; }
    stop() {
      end();
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["sample"]) });
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const restore = (target: object, name: string, descriptor?: PropertyDescriptor) => {
    if (descriptor) Object.defineProperty(target, name, descriptor);
    else Reflect.deleteProperty(target, name);
  };
  try {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:test-take" });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revoke });
    render(<Workspace />);
    await screen.findByText("No saved entries yet.");
    fireEvent.change(screen.getByLabelText("Interview question"), { target: { value: "Describe your last rollout" } });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    await act(async () => { fireEvent.click(screen.getByText("Allow devices and start")); });
    expect(screen.getByRole("timer")).toHaveTextContent("preparing · 30s");
    act(() => { vi.advanceTimersByTime(29900); });
    expect(begin).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(100); });
    expect(begin).toHaveBeenCalledWith(1000);
    expect(screen.getByRole("timer")).toHaveTextContent("recording · 120s");
    act(() => { vi.advanceTimersByTime(119900); });
    expect(end).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(100); });
    expect(end).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalled();
    expect(screen.getByText(/Recorded 120s/)).toBeVisible();
    expect(screen.getByLabelText("Local playback")).toHaveAttribute("src", "blob:test-take");
    fireEvent.click(screen.getByText("Delete local video"));
    expect(revoke).toHaveBeenCalledWith("blob:test-take");
    expect(screen.queryByLabelText("Local playback")).not.toBeInTheDocument();
    expect(screen.queryByText("Allow devices and start")).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
    restore(navigator, "mediaDevices", devices);
    restore(document, "hidden", hidden);
    restore(URL, "createObjectURL", originalCreate);
    restore(URL, "revokeObjectURL", originalRevoke);
  }
});
