import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { RepositoryLink } from "./repository-link";
import { SidebarFrame } from "./sidebar-frame";

it("links to the standalone repository and labels the collapsed link", () => {
  render(
    <SidebarFrame initialCollapsed brand={<span>Interview Help 2.0</span>}>
      <RepositoryLink />
    </SidebarFrame>,
  );
  const link = screen.getByRole("link", { name: "Star on GitHub (opens in a new tab)" });
  expect(link).toHaveAttribute("href", "https://github.com/kawakaze430/interview-help-2.0");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  expect(link).toHaveAttribute("title", "Star on GitHub");
});
