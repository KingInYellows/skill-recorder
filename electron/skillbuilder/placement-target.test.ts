import assert from "node:assert/strict";
import test from "node:test";

import type { SkillArchitecture } from "../../common/skill";
import {
  resolveSkillPlacement,
  type SkillPlacementEnvironment,
  type SkillPlacementSelection,
} from "./placement-target";
import { createSkillBuilderTools } from "./tools";

interface PlacementCase {
  label: string;
  environment: SkillPlacementEnvironment;
  selection: SkillPlacementSelection;
  expectedRoot: string;
  expectedBase: string;
}

const placementCases: readonly PlacementCase[] = [
  {
    label: "win32 user",
    environment: { platform: "win32", homeDir: String.raw`C:\Users\Yellow King` },
    selection: { placement: "codex-user" },
    expectedRoot: String.raw`C:\Users\Yellow King\.agents\skills`,
    expectedBase: String.raw`C:\Users\Yellow King`,
  },
  {
    label: "win32 repository",
    environment: { platform: "win32", homeDir: String.raw`C:\Users\Yellow King` },
    selection: {
      placement: "codex-repository",
      repositoryDir: String.raw`D:\work\sample-repository`,
    },
    expectedRoot: String.raw`D:\work\sample-repository\.agents\skills`,
    expectedBase: String.raw`D:\work\sample-repository`,
  },
  {
    label: "win32 export",
    environment: { platform: "win32", homeDir: String.raw`C:\Users\Yellow King` },
    selection: { placement: "export", exportDir: String.raw`E:\reviewed exports` },
    expectedRoot: String.raw`E:\reviewed exports`,
    expectedBase: String.raw`E:\reviewed exports`,
  },
  {
    label: "darwin user",
    environment: { platform: "darwin", homeDir: "/Users/yellow" },
    selection: { placement: "codex-user" },
    expectedRoot: "/Users/yellow/.agents/skills",
    expectedBase: "/Users/yellow",
  },
  {
    label: "darwin repository",
    environment: { platform: "darwin", homeDir: "/Users/yellow" },
    selection: {
      placement: "codex-repository",
      repositoryDir: "/Volumes/work/sample-repository",
    },
    expectedRoot: "/Volumes/work/sample-repository/.agents/skills",
    expectedBase: "/Volumes/work/sample-repository",
  },
  {
    label: "darwin export",
    environment: { platform: "darwin", homeDir: "/Users/yellow" },
    selection: { placement: "export", exportDir: "/Users/yellow/Reviewed Exports" },
    expectedRoot: "/Users/yellow/Reviewed Exports",
    expectedBase: "/Users/yellow/Reviewed Exports",
  },
  {
    label: "linux user",
    environment: { platform: "linux", homeDir: "/home/yellow" },
    selection: { placement: "codex-user" },
    expectedRoot: "/home/yellow/.agents/skills",
    expectedBase: "/home/yellow",
  },
  {
    label: "linux repository",
    environment: { platform: "linux", homeDir: "/home/yellow" },
    selection: {
      placement: "codex-repository",
      repositoryDir: "/srv/work/sample-repository",
    },
    expectedRoot: "/srv/work/sample-repository/.agents/skills",
    expectedBase: "/srv/work/sample-repository",
  },
  {
    label: "linux export",
    environment: { platform: "linux", homeDir: "/home/yellow" },
    selection: { placement: "export", exportDir: "/tmp/reviewed-exports" },
    expectedRoot: "/tmp/reviewed-exports",
    expectedBase: "/tmp/reviewed-exports",
  },
];

test("placement resolution uses injected win32, darwin, and linux user/repository/export roots", () => {
  for (const placementCase of placementCases) {
    const resolved = resolveSkillPlacement(
      "agent-skill",
      placementCase.selection,
      placementCase.environment,
    );
    assert.equal(resolved.root, placementCase.expectedRoot, placementCase.label);
    assert.equal(resolved.allowedBase, placementCase.expectedBase, placementCase.label);
    assert.equal(resolved.requiresConfirmation, true, placementCase.label);

    if (placementCase.selection.placement === "codex-user") {
      assert.equal(resolved.scope, "user", placementCase.label);
      assert.equal(resolved.profile, "openai", placementCase.label);
      assert.equal(resolved.includeOpenAiMetadata, true, placementCase.label);
    } else if (placementCase.selection.placement === "codex-repository") {
      assert.equal(resolved.scope, "repository", placementCase.label);
      assert.equal(resolved.repositoryRoot, placementCase.expectedBase, placementCase.label);
      assert.equal(resolved.profile, "openai", placementCase.label);
      assert.equal(resolved.includeOpenAiMetadata, true, placementCase.label);
    } else {
      assert.equal(resolved.scope, "export", placementCase.label);
      assert.equal(resolved.profile, "portable", placementCase.label);
      assert.equal(resolved.compatibility, "manual-gate", placementCase.label);
    }
  }
});

test("GitHub Copilot user placement preserves the existing injected user root", () => {
  const resolved = resolveSkillPlacement(
    "scout",
    { placement: "copilot-user" },
    { platform: "win32", homeDir: String.raw`C:\Users\Yellow King` },
  );

  assert.equal(resolved.root, String.raw`C:\Users\Yellow King\.copilot\skills`);
  assert.equal(resolved.allowedBase, String.raw`C:\Users\Yellow King`);
  assert.equal(resolved.host, "github-copilot");
  assert.equal(resolved.scope, "user");
  assert.equal(resolved.profile, "github-copilot");
  assert.equal(resolved.includeOpenAiMetadata, false);
});

test("Scout and Cowork exports preserve their catalogue-supported allowlist profile", () => {
  const environment: SkillPlacementEnvironment = {
    platform: "linux",
    homeDir: "/home/yellow",
  };

  for (const architecture of ["scout", "cowork"] as const) {
    const resolved = resolveSkillPlacement(
      architecture,
      { placement: "export", exportDir: "/tmp/reviewed-exports" },
      environment,
    );
    assert.equal(resolved.profile, "github-copilot", architecture);
    assert.equal(resolved.includeOpenAiMetadata, false, architecture);

    const [proposePlan] = createSkillBuilderTools({
      architecture,
      placement: "export",
      onPlan: () => undefined,
    });
    const properties = proposePlan.parameters.properties as Record<
      string,
      Record<string, unknown>
    >;
    assert.match(String(properties.allowedTools.description), /exact allowed-tools entries/u);
    assert.doesNotMatch(String(properties.allowedTools.description), /empty array/u);
  }
});

test("architectures refuse placements outside their declared delivery matrix", () => {
  const environment: SkillPlacementEnvironment = {
    platform: "linux",
    homeDir: "/home/yellow",
  };
  const attempts: ReadonlyArray<{
    architecture: SkillArchitecture;
    selection: SkillPlacementSelection;
  }> = [
    { architecture: "agent-skill", selection: { placement: "copilot-user" } },
    { architecture: "cowork", selection: { placement: "codex-user" } },
    {
      architecture: "scout",
      selection: { placement: "codex-repository", repositoryDir: "/srv/work/repo" },
    },
  ];

  for (const { architecture, selection } of attempts) {
    assert.throws(
      () => resolveSkillPlacement(architecture, selection, environment),
      /does not support .* placement/,
      `${architecture}:${selection.placement}`,
    );
  }
});

test("win32 placement rejects UNC, device, rooted-relative, drive-relative, and ordinary relative paths", () => {
  const environment: SkillPlacementEnvironment = {
    platform: "win32",
    homeDir: String.raw`C:\Users\yellow`,
  };
  const unsafe = [
    String.raw`\\server\share\repository`,
    String.raw`\\?\C:\repository`,
    String.raw`\\.\C:\repository`,
    String.raw`\repository`,
    String.raw`C:repository`,
    String.raw`repository`,
  ];

  for (const repositoryDir of unsafe) {
    assert.throws(
      () =>
        resolveSkillPlacement(
          "agent-skill",
          { placement: "codex-repository", repositoryDir },
          environment,
        ),
      /must (?:be an absolute local path|be a drive-qualified local path|not be a network or device path)/,
      repositoryDir,
    );
    assert.throws(
      () =>
        resolveSkillPlacement(
          "agent-skill",
          { placement: "export", exportDir: repositoryDir },
          environment,
        ),
      /must (?:be an absolute local path|be a drive-qualified local path|not be a network or device path)/,
      repositoryDir,
    );
  }
});

test("darwin and linux placement reject network and relative repository/export paths", () => {
  for (const platform of ["darwin", "linux"] as const) {
    const environment: SkillPlacementEnvironment = {
      platform,
      homeDir: platform === "darwin" ? "/Users/yellow" : "/home/yellow",
    };
    for (const unsafe of ["//server/share/repository", "relative/repository"]) {
      assert.throws(
        () =>
          resolveSkillPlacement(
            "agent-skill",
            { placement: "codex-repository", repositoryDir: unsafe },
            environment,
          ),
        /must (?:be an absolute local path|not be a network path)/,
        `${platform}:${unsafe}`,
      );
      assert.throws(
        () =>
          resolveSkillPlacement(
            "agent-skill",
            { placement: "export", exportDir: unsafe },
            environment,
          ),
        /must (?:be an absolute local path|not be a network path)/,
        `${platform}:${unsafe}`,
      );
    }
  }
});

test("native-selected POSIX paths refuse leading or trailing whitespace instead of changing targets", () => {
  for (const platform of ["darwin", "linux"] as const) {
    const environment: SkillPlacementEnvironment = {
      platform,
      homeDir: platform === "darwin" ? "/Users/yellow" : "/home/yellow",
    };
    for (const unsafe of [
      " /srv/work/repository",
      "/srv/work/repository ",
      "/srv/work/repository\t",
      "/srv/work/repository\n",
    ]) {
      assert.throws(
        () =>
          resolveSkillPlacement(
            "agent-skill",
            { placement: "codex-repository", repositoryDir: unsafe },
            environment,
          ),
        /must not contain leading or trailing whitespace/,
        `${platform}:repository:${JSON.stringify(unsafe)}`,
      );
      assert.throws(
        () =>
          resolveSkillPlacement(
            "agent-skill",
            { placement: "export", exportDir: unsafe },
            environment,
          ),
        /must not contain leading or trailing whitespace/,
        `${platform}:export:${JSON.stringify(unsafe)}`,
      );
    }
  }
});

test("user placements reject unsafe injected home roots", () => {
  assert.throws(
    () =>
      resolveSkillPlacement(
        "agent-skill",
        { placement: "codex-user" },
        { platform: "win32", homeDir: String.raw`\\server\share\home` },
      ),
    /must (?:be a drive-qualified local path|not be a network or device path)/,
  );
  assert.throws(
    () =>
      resolveSkillPlacement(
        "scout",
        { placement: "copilot-user" },
        { platform: "linux", homeDir: "relative/home" },
      ),
    /must be an absolute local path/,
  );
});
