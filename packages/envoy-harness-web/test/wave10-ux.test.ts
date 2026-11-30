import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AskUserDock } from "../src/client/AskUserDock.js";
import { ComposerStack } from "../src/client/ComposerStack.js";
import { EmptyHero } from "../src/client/EmptyHero.js";
import { ShortcutsHelp } from "../src/client/ShortcutsHelp.js";
import { transcriptRoleLabel } from "../src/client/transcript-role.js";

describe("Wave 10 UX helpers", () => {
  it("maps transcript roles to friendly labels", () => {
    expect(transcriptRoleLabel("user")).toBe("You");
    expect(transcriptRoleLabel("assistant")).toBe("Agent");
    expect(transcriptRoleLabel("system")).toBe("System");
    expect(transcriptRoleLabel("tool")).toBe("Tool");
  });

  it("ComposerStack hides when empty and toggles when contentful", () => {
    expect(
      renderToStaticMarkup(
        createElement(ComposerStack, {
          hasContent: false,
          children: createElement("div", null, "dock"),
        }),
      ),
    ).toBe("");

    const html = renderToStaticMarkup(
      createElement(ComposerStack, {
        hasContent: true,
        children: createElement("div", null, "dock body"),
      }),
    );
    expect(html).toContain("composer-stack");
    expect(html).toContain("Context");
    expect(html).toContain("dock body");
  });

  it("EmptyHero exposes shortcuts CTA and brand mark", () => {
    const html = renderToStaticMarkup(
      createElement(EmptyHero, {
        ready: true,
        sessionId: "abcdef12-xxxx",
        projectName: null,
        onOpenProject: () => undefined,
        onOpenShortcuts: () => undefined,
      }),
    );
    expect(html).toContain("hero-brand");
    expect(html).toContain("brand-mark");
    expect(html).toContain("Shortcuts");
    expect(html).toContain("Open a project");
  });

  it("ShortcutsHelp lists core bindings when open", () => {
    const html = renderToStaticMarkup(
      createElement(ShortcutsHelp, {
        open: true,
        onClose: () => undefined,
      }),
    );
    expect(html).toContain("Keyboard shortcuts");
    expect(html).toContain("Focus composer");
    expect(html).toContain("Split");
    expect(html).toContain('data-eh-modal="shortcuts"');
  });

  it("ShortcutsHelp renders nothing when closed", () => {
    expect(
      renderToStaticMarkup(
        createElement(ShortcutsHelp, {
          open: false,
          onClose: () => undefined,
        }),
      ),
    ).toBe("");
  });

  it("AskUserDock disables empty free-text submit", () => {
    const html = renderToStaticMarkup(
      createElement(AskUserDock, {
        userQuestion: {
          sessionId: "s1",
          question: "Say something",
          resolve: () => undefined,
        },
        questionDraft: "   ",
        onQuestionDraft: () => undefined,
      }),
    );
    expect(html).toContain("ask-user-dock");
    expect(html).toMatch(/disabled/);
  });
});
