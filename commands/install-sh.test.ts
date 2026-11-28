import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { exists } from "@std/fs";
import { join } from "@std/path";

const installSh = new URL("../install.sh", import.meta.url).pathname;

const runInstall = async (shell: string) => {
  const home = await Deno.makeTempDir({ prefix: "drenv-installsh-" });
  const bin = await Deno.makeTempDir({ prefix: "drenv-fakecurl-" });
  const curl = join(bin, "curl");
  await Deno.writeTextFile(
    curl,
    `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then
    out=$arg
  fi
  prev=$arg
done
if [ -n "$out" ]; then
  printf 'ok\\n' > "$out"
fi
exit 0
`,
  );
  await Deno.chmod(curl, 0o755);

  try {
    const { code, stdout, stderr } = await new Deno.Command("sh", {
      args: [installSh],
      env: {
        HOME: home,
        SHELL: shell,
        PATH: `${bin}:/usr/bin:/bin`,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const out = new TextDecoder().decode(stdout);
    const err = new TextDecoder().decode(stderr);
    assertEquals(code, 0, err);
    assert(await exists(join(home, ".drenv", "bin", "drenv")));
    return out;
  } finally {
    await Deno.remove(home, { recursive: true });
    await Deno.remove(bin, { recursive: true });
  }
};

describe("install.sh PATH hint", () => {
  it("prints a fish command for fish", async () => {
    const out = await runInstall("/usr/bin/fish");
    assertStringIncludes(out, 'fish_add_path "$HOME/.drenv/bin"');
    assert(!out.includes("export PATH"));
  });

  it("keeps the bash export line", async () => {
    const out = await runInstall("/bin/bash");
    assertStringIncludes(out, 'export PATH="$HOME/.drenv/bin:$PATH"');
    assert(!out.includes("fish_add_path"));
  });

  it("keeps the zsh export line", async () => {
    const out = await runInstall("/bin/zsh");
    assertStringIncludes(out, 'export PATH="$HOME/.drenv/bin:$PATH"');
    assert(!out.includes("fish_add_path"));
  });
});
