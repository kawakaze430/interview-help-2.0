import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProdStudioClient } from "./prod-studio-client";

describe("ProdStudioClient interactive CRUD UI", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders empty state, degraded banner, and executes authenticated Create, Update, and Archive flows", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      // Initial GET (empty, degraded)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            feature: "R06-F01",
            degraded: true,
            usageUnitsTotal: 0,
            items: [],
          }),
          { status: 200 },
        ),
      )
      // POST create
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ feature: "R06-F01", record: { id: "rec-1", version: 1 } }), {
          status: 201,
        }),
      )
      // GET after create
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            feature: "R06-F01",
            degraded: false,
            usageUnitsTotal: 1,
            items: [{ id: "rec-1", status: "COMPLETED", version: 1, auditChecksum: "abc" }],
          }),
          { status: 200 },
        ),
      )
      // PATCH update
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ feature: "R06-F01", record: { id: "rec-1", version: 2 } }), {
          status: 200,
        }),
      )
      // GET after patch
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            feature: "R06-F01",
            degraded: false,
            usageUnitsTotal: 1,
            items: [{ id: "rec-1", status: "COMPLETED", version: 2, auditChecksum: "def" }],
          }),
          { status: 200 },
        ),
      )
      // DELETE archive
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ feature: "R06-F01", deleted: true, usageRefunded: false }), {
          status: 200,
        }),
      )
      // GET after delete
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            feature: "R06-F01",
            degraded: false,
            usageUnitsTotal: 1,
            items: [],
          }),
          { status: 200 },
        ),
      );

    vi.stubGlobal("fetch", fetchMock);
    render(<ProdStudioClient />);

    expect(await screen.findByText(/No R06-F01 records yet/i)).toBeInTheDocument();
    expect(screen.getByText(/Degraded Fallback Active/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Create R06-F01/i }));
    expect(await screen.findByText("rec-1")).toBeInTheDocument();
    expect(screen.getByText(/Healthy/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Update \(v1\)/i }));
    expect(await screen.findByText(/Updated rec-1 to v2/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Archive/i }));
    expect(await screen.findByText(/Archived rec-1/i)).toBeInTheDocument();
  });

  it("surfaces 401/403 API errors cleanly in an accessible alert region", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: "UNAUTHENTICATED", message: "Authentication required." } }),
          { status: 401 },
        ),
      ),
    );

    render(<ProdStudioClient />);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Authentication required.");
    });
  });

  it("keeps writes disabled until a missing or mismatched feature loads correctly", async () => {
    const user = userEvent.setup();
    const get = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(Response.json({ feature: "R06-F02", items: [] }))
      .mockResolvedValueOnce(Response.json({ items: [{ id: "../wrong", status: "OK", version: 1 }] }))
      .mockResolvedValueOnce(Response.json({ meta: { featureCode: "R06-F01" }, items: [] }));
    vi.stubGlobal("fetch", get);
    render(<ProdStudioClient />);
    const create = screen.getByRole("button", { name: /Create R06-F01/ });
    expect(await screen.findByRole("alert")).toHaveTextContent("not installed");
    expect(create).toBeDisabled();
    expect(screen.queryByText("Healthy")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Refresh records" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unexpected response");
    expect(create).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Refresh records" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unexpected response");
    expect(create).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Refresh records" }));
    expect(await screen.findByText("Healthy")).toBeVisible();
    expect(create).toBeEnabled();
  });

  it("retries an uncertain create with the original request body and key", async () => {
    const user = userEvent.setup();
    const list = () => Response.json({ feature: "R06-F01", items: [] });
    const send = vi.fn()
      .mockResolvedValueOnce(list())
      .mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(list());
    vi.stubGlobal("fetch", send);
    render(<ProdStudioClient />);
    await screen.findByText("Healthy");
    const create = screen.getByRole("button", { name: /Create R06-F01/ });
    await user.click(create);
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection lost");
    await user.click(create);
    expect(await screen.findByText("R06-F01 record created.")).toBeVisible();
    expect(send.mock.calls[1][1]).toMatchObject({ headers: { "Idempotency-Key": expect.stringMatching(/^ui-f01-/) } });
    expect(send.mock.calls[2]).toEqual(send.mock.calls[1]);
  });
});

it("offers only installed tools and never attempts a sample create or a missing API", async () => {
  const { StudioDirectory } = await import("./studio-directory");
  const { BATCH01_TABS } = await import("./prod-studio-client");
  const api = vi.fn();
  vi.stubGlobal("fetch", api);
  const user = userEvent.setup();
  render(<StudioDirectory />);
  const pages = BATCH01_TABS.flatMap(t => t.page ? [t.page] : []);
  expect(screen.getAllByRole("link").map(a => a.getAttribute("href"))).toEqual(pages);
  await user.type(screen.getByRole("searchbox"), "no matching exercise");
  expect(screen.queryAllByRole("link")).toHaveLength(0);
  await user.click(screen.getByText("Clear search"));
  await user.type(screen.getByRole("searchbox"), "F45");
  expect(screen.getByRole("link")).toHaveAttribute("href", "/prod-studio/loop-narrative");
  expect(api).not.toHaveBeenCalled();
});
