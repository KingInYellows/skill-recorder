import { defineCatalogueProvider } from "../catalogue-provider";

/**
 * A static, versioned catalogue for a host-neutral Agent Skill. It declares no
 * named tools or permission fields; destination-specific compatibility is checked
 * by the placement layer rather than invented during planning.
 */
export const AGENT_SKILL_CATALOGUE_VERSION = "2026-08-14";

const AGENT_SKILL_CATALOGUE = `
# Target: Standards-compatible Agent Skill — host-neutral catalogue

An **Agent Skill** is a portable \`SKILL.md\` package. It targets no specific host, so the
reviewed plan must not assume named tools, integrations, permission syntax, or ambient access.

Frontmatter fields:
- \`name\` — required; kebab-case, \`^[a-z0-9-]+$\`.
- \`description\` — required; a concise explanation of what the skill does and when to invoke it.
- Do not add host-specific frontmatter fields unless a selected host catalogue explicitly
  documents that field and its accepted values.

The body is plain, imperative instructions: the procedure to follow, input handling, and
relevant edge cases. Keep invocation cues in \`description\`.

## Declare capability requirements without inventing tools

- This catalogue declares no built-in integrations, local-computer access, command execution,
  network access, interactive-interface automation, or permission enforcement.
- In each plan step's \`tool\` field, use a plain capability description such as
  "local project-file access" or "documented service API". Do not invent an identifier.
- Set \`allowedTools\` to \`[]\`. Populate it only when a selected host catalogue explicitly
  documents a supported frontmatter field and the exact accepted entries.
- Treat capability metadata as compatibility information, never as a security sandbox unless
  the destination host explicitly documents and enforces that behavior.
- Map recorded interface actions to repeatable outcomes. Do not preserve literal click or
  keystroke replay as the procedure.

## Author the SKILL.md body

- Author a GENERALIZED procedure: if the recording acted on N specific items, the body loops
  over ALL items of that kind, not the specific examples that were recorded.
- Resolve each input via the plan (a fixed value / the user provides it / the agent locates it).
- Keep it concise and imperative. Include a short "When to use" and the ordered steps.
`.trim();

export default defineCatalogueProvider({
  architecture: "agent-skill",
  skill: {
    version: AGENT_SKILL_CATALOGUE_VERSION,
    content: AGENT_SKILL_CATALOGUE,
  },
});
