// An address git's ext transport would run (`ext::<command> <arguments>`), for
// a case that shows whether git ran it: the test's own bun runs a script that
// writes one file, and both the script and that file sit in the folder the
// case made. Nothing else is reached, and no network.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function extMarkerAddress(dir: string): { address: string; marker: string } {
  const script = join(dir, "mark.ts");
  const marker = join(dir, "ran");
  writeFileSync(script, 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], "ran\\n");\n');
  // ext reads "%%" as a percent sign and "% " as a space inside one word.
  const word = (text: string): string => text.replaceAll("%", "%%").replaceAll(" ", "% ");
  return { address: `ext::${[process.execPath, script, marker].map(word).join(" ")}`, marker };
}
