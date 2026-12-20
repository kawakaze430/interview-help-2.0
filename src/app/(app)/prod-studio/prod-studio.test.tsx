import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProdStudioClient } from "./prod-studio-client";

describe("ProdStudioClient interactive CRUD UI", () => {
  afterEach(() => {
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
});
