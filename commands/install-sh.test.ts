import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { exists } from "@std/fs";
import { join } from "@std/path";

const installSh = new URL("../install.sh", import.meta.url).pathname;

const runInstall = async (shell: string, homeDir?: string) => {
  const home = homeDir ??
    await Deno.makeTempDir({ prefix: "drenv-installsh-" });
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
    if (homeDir === undefined) {
      await Deno.remove(home, { recursive: true });
    }
    await Deno.remove(bin, { recursive: true });
  }
};

describe("install.sh PATH hint", () => {
  // install.sh is the Unix installer. Windows uses install.ps1.
  if (Deno.build.os === "windows") return;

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

  it("quotes the profile path when HOME contains a space", async () => {
    const parent = await Deno.makeTempDir({ prefix: "drenv-installsh-" });
    const home = join(parent, "my home");
    await Deno.mkdir(home);
    try {
      const bash = await runInstall("/bin/bash", home);
      assertStringIncludes(bash, 'export PATH="$HOME/.drenv/bin:$PATH"');
      assertStringIncludes(bash, `source "${home}/.bashrc"`);
      assert(!bash.includes(`source ${home}/.bashrc`));
      assert(!bash.includes("fish_add_path"));

      const zsh = await runInstall("/bin/zsh", home);
      assertStringIncludes(zsh, 'export PATH="$HOME/.drenv/bin:$PATH"');
      assertStringIncludes(zsh, `source "${home}/.zshrc"`);
      assert(!zsh.includes(`source ${home}/.zshrc`));
      assert(!zsh.includes("fish_add_path"));

      const fish = await runInstall("/usr/bin/fish", home);
      assertStringIncludes(fish, 'fish_add_path "$HOME/.drenv/bin"');
      assert(!fish.includes("export PATH"));
      assertStringIncludes(fish, `source "${home}/.config/fish/config.fish"`);
    } finally {
      await Deno.remove(parent, { recursive: true });
    }
  });
});
