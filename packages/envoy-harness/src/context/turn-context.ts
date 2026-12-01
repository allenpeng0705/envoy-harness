/**
 * Assemble per-turn contextual fragments (skills, memories, plan,
 * resolved citations) before the model call — DeepSeek / Codex pattern.
 */

import {
  assembleFragments,
  createBoundedFragment,
  type ContextualUserFragment,
} from "./fragment.js";
import { estimateMessageTokens } from "./budget.js";
import { buildMemoryIndex } from "../memories/inject.js";
import { resolveCitedMemories } from "../memories/resolve.js";
import type { MemoryStore } from "../memories/store.js";
import { buildPlanFragment } from "../plan/inject.js";
import type { PlanState } from "../plan/state.js";
import {
  collaborationModePrompt,
  type ModeKind,
} from "../plan/mode-kind.js";
import {
  createSkillCatalogFragment,
  nextCatalogMessage,
  skillCatalogDigest,
} from "../skills/catalog.js";
import type { SkillRegistry } from "../skills/registry.js";
import type { Message } from "../tools/types.js";
import { buildGoalsFragment } from "../goal/inject.js";
import type { Goal } from "../goal/store.js";

export interface AssembleTurnContextOptions {
  cwd: string;
  signal: AbortSignal;
  memoryStore?: MemoryStore;
  /** Full transcript — used to resolve recent `[memory:…]` citations. */
  messages?: ReadonlyArray<Message>;
  /** Citation keys already injected this session (mutated on load). */
  injectedCitationKeys?: Set<string>;
  skills?: SkillRegistry;
  skillCatalogDigest?: string;
  plan?: PlanState;
  /** Wave 11.2 — active Objectives for CAT physiology scaffolding. */
  goals?: ReadonlyArray<Goal>;
  collaborationMode?: ModeKind;
  budget?: number;
}

export interface AssembledTurnContext {
  text: string;
  skillCatalogDigest: string | undefined;
  included: ReadonlyArray<string>;
  dropped: ReadonlyArray<string>;
  /** Citation keys loaded this turn. */
  citedLoaded: ReadonlyArray<string>;
}

/**
 * Build budgeted turn context from memory index, cited bodies,
 * skill catalog, and plan.
 */
export async function assembleTurnContext(
  options: AssembleTurnContextOptions,
): Promise<AssembledTurnContext> {
  const fragments: ContextualUserFragment[] = [];
  let nextDigest = options.skillCatalogDigest;
  let citedLoaded: string[] = [];

  const modePrompt = collaborationModePrompt(
    options.collaborationMode ?? "default",
  );
  if (modePrompt !== undefined) {
    fragments.push(
      createBoundedFragment({
        id: "collaboration-mode",
        owner: "collaboration-mode",
        priority: 950,
        estimatedTokens: estimateMessageTokens({
          role: "user",
          content: [{ type: "text", text: modePrompt }],
        }),
        text: modePrompt,
      }),
    );
  }

  if (options.plan !== undefined) {
    fragments.push(...buildPlanFragment(options.plan));
  }

  if (options.goals !== undefined) {
    fragments.push(...buildGoalsFragment(options.goals));
  }

  if (options.memoryStore !== undefined) {
    try {
      fragments.push(...(await buildMemoryIndex(options.memoryStore)));
    } catch {
      // Best-effort.
    }

    if (options.messages !== undefined) {
      try {
        const resolved = await resolveCitedMemories({
          store: options.memoryStore,
          messages: options.messages,
          ...(options.injectedCitationKeys !== undefined
            ? { alreadyInjected: options.injectedCitationKeys }
            : {}),
        });
        // Cited bodies already use priority 100 (index is -100).
        // Do NOT mark injected yet — outer assembleFragments may drop
        // them for budget; only keys that survive get latched below.
        fragments.push(...resolved.fragments);
        citedLoaded = [...resolved.loaded];
      } catch {
        // Best-effort.
      }
    }
  }

  if (options.skills !== undefined) {
    try {
      const summaries = await options.skills.list({
        cwd: options.cwd,
        signal: options.signal,
      });
      const catalog = nextCatalogMessage(
        summaries,
        options.skillCatalogDigest,
      );
      nextDigest = catalog.digest;
      if (
        catalog.changed &&
        catalog.text.length > 0 &&
        summaries.length > 0
      ) {
        fragments.push(createSkillCatalogFragment(summaries));
      }
    } catch {
      // Best-effort.
    }
  }

  if (fragments.length === 0) {
    return {
      text: "",
      skillCatalogDigest: nextDigest,
      included: [],
      dropped: [],
      citedLoaded,
    };
  }

  const assembled = assembleFragments(fragments, options.budget);
  // Latch only citations that survived the outer budget pass.
  const survivingCited = citedLoaded.filter((k) =>
    assembled.included.includes(`cited:${k}`),
  );
  if (options.injectedCitationKeys !== undefined) {
    for (const k of survivingCited) {
      options.injectedCitationKeys.add(k);
    }
  }
  return {
    text: assembled.text,
    skillCatalogDigest: nextDigest,
    included: assembled.included,
    dropped: assembled.dropped,
    citedLoaded: survivingCited,
  };
}

export { skillCatalogDigest };
