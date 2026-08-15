import {
  buildTargetFor,
  type BuildTarget,
  type SkillArchitecture,
  type TargetPlacement,
} from "../common/architecture-registry";

export interface SkillPlacementAction {
  placement: TargetPlacement;
  primary: boolean;
  label: string;
  title: string;
}

export interface SkillPlacementModel {
  defaultPlacement: TargetPlacement;
  actions: readonly SkillPlacementAction[];
  installDoneTitle: string;
  installDoneMessage: string;
}

function placementPresentation(
  placement: TargetPlacement,
  target: BuildTarget,
  primary: boolean,
): Pick<SkillPlacementAction, "label" | "title"> {
  switch (placement) {
    case "copilot-user":
      return {
        label: "Install for GitHub Copilot user",
        title: "Install the skill in your GitHub Copilot user skill folder",
      };
    case "codex-user":
      return {
        label: "Install for Codex user",
        title: "Install the skill in your Codex user skill folder",
      };
    case "codex-repository":
      return {
        label: "Install in Codex repository…",
        title: "Choose a repository and install the skill in its Codex skill folder",
      };
    case "export":
      return {
        label: primary ? "Export skill" : "Export…",
        title: "Download the skill package to a folder you choose",
      };
    case "install":
      return {
        label: `Add to ${target.installTargetLabel}`,
        title: `Add the skill to ${target.installTargetLabel} so it loads automatically`,
      };
  }
}

export function skillTargetFor(architecture: SkillArchitecture): BuildTarget {
  return buildTargetFor(architecture, "skill");
}

export function skillPlacementModel(target: BuildTarget): SkillPlacementModel {
  if (target.placements.length === 0) {
    throw new Error(`Skill target "${target.label}" must declare at least one placement.`);
  }

  const defaultPlacement = target.placements[0];
  const placements = [...target.placements.slice(1), defaultPlacement];
  const actions = placements.map((placement) => {
    const primary = placement === defaultPlacement;
    const { label, title } = placementPresentation(placement, target, primary);
    return { placement, primary, label, title };
  });

  return {
    defaultPlacement,
    actions,
    installDoneTitle: `Added to ${target.installTargetLabel}`,
    installDoneMessage: `is now in ${target.installTargetLabel} — it loads automatically.`,
  };
}
