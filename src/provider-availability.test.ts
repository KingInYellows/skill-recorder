import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const sourceText = readFileSync(new URL("./Library.tsx", import.meta.url), "utf8");

test("blocked providers disable voice re-analysis and show a visible reason", () => {
  assert.match(
    sourceText,
    /<button\s+className="secondary"\s+disabled=\{!providerSettings\?\.available\}[\s\S]{0,500}?Replace analysis/,
  );
  assert.match(
    sourceText,
    /<button\s+className="secondary"\s+disabled=\{!providerSettings\?\.available\}[\s\S]{0,500}?Re-analyze with voice/,
  );
  assert.match(
    sourceText,
    /<span className="voice-card-error" role="status" id="voice-reanalysis-blocked">\s*Re-analysis is unavailable until provider settings are repaired\.\s*<\/span>/,
  );
});
