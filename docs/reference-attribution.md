# Reference Attribution

## Microsoft upstream

- Repository: <https://github.com/microsoft/skill-recorder>
- Baseline release: `v0.5.0`
- Baseline SHA: `c7f2fe4402527a0eb7f4fc1b653bf438229bac61`
- License: MIT; the existing `LICENSE` and Microsoft notices remain authoritative.

## External reference

- Repository: <https://github.com/Songhonglei/better-skill-recorder>
- Reference branch: `provider/openai-compatible`
- Pinned review SHA: `87bc2c086e1d5d6e9894a3a71c72a0c5d081c748`
- Branch head observed at the start of this port: `87bc2c086e1d5d6e9894a3a71c72a0c5d081c748`
- Branch head observed at the final pre-submission fetch: `c350d8b95229d80eeaaaaa0e366c92dd973caeee`
- Merge base: `c7f2fe4402527a0eb7f4fc1b653bf438229bac61`
- License: MIT, as recorded by the reference repository.

The branch head and pinned SHA were fetched and resolved separately. Their equality at the start of this review did not make the moving branch an immutable source anchor; the two later commits were separately reviewed without replacing the pinned SHA.

## Relevant reference commits

| SHA | Subject | Treatment |
| --- | --- | --- |
| `fb9a739` | `docs: add OpenAI-compatible provider evolution plan` | Reference-only; selectively adapt requirements that survive independent review. |
| `68a3301` | `refactor: introduce provider-neutral agent runtime` | Manually adapt the contract and Copilot-isolation concepts after correcting lifecycle and dependency-boundary weaknesses. |
| `aae9218` | `feat: add OpenAI-compatible Analyze MVP` | Manually adapt selected Chat Completions and tool-loop ideas; do not reuse its incomplete endpoint, size, connection-test, or error controls unchanged. |
| `addac2b` | `feat: enable vision and builders for custom providers` | Manually adapt capability-aware workflow integration and protocol-valid image pairing, with stricter limits and redaction tests. |
| `e3afa37` | `feat: enable custom-provider vision by default` | Reject default-on vision; visual transfer is an explicit user configuration and disclosure decision. |
| `ea5b23a` | `feat: add secure custom model settings UI` | Manually adapt secure-storage and settings concepts; retain the Microsoft visual system and correct activation atomicity, environment precedence, and connection testing. |
| `0950c7b` | `feat: package Better Skill Recorder for macOS` | Reject wholesale: it mixes packaging metadata with unrelated branding, installer/source URLs, and release claims. |
| `87bc2c0` | `fix: restore macOS screen capture packaging` | Independently adapt only any verified privacy-description requirement; do not inherit reference branding or release configuration. |
| `d200499` | `fix: support strict compatible vision endpoints` | Manually adapt the narrow image-message and synthetic-probe compatibility changes. |
| `c350d8b` | `feat: add configurable verified model presets` | Adapt only the native credential-access optimization; reject unsubstantiated verified presets and silent vision enablement; defer a generic preset facility. |

No reference commit is merged wholesale. Materially similar code in this fork is a reviewed, modified adaptation. Completed local commits and explicit rejections/deferrals are mapped in `docs/reference-port-review.md`.

## Material modifications

This fork strengthens the reference concepts with repository-owned workflow contracts, strict custom-tool allowlists, validated submission boundaries, bounded request/response/image handling, redirect rejection, sanitized errors, capability-aware frame withholding, secure and atomic configuration activation, deterministic human-plan enforcement, and ordinary unit/integration coverage that does not require a live provider.

## Status statement

This is an unofficial KingInYellows fork of Microsoft Skill Recorder. It is not a Microsoft product, and the external reference author does not maintain or endorse this fork.
