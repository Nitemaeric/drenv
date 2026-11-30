import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";

import { parse } from "@std/toml";

import { InvalidManifest, parseManifest } from "./manifest.ts";
import {
  addDependencyToManifest,
  dependencyBlock,
  deriveName,
  parseSource,
  removeDependencyFromManifest,
} from "./manifest-edit.ts";

describe("parseSource", () => {
  it("honors explicit kind:value prefixes", () => {
    assertEquals(parseSource("github:guitsaru/draco@v0.7.0"), {
      kind: "github",
      value: "guitsaru/draco",
      tag: "v0.7.0",
    });
    assertEquals(
      parseSource("git:https://gitlab.com/me/x.git").value,
      "https://gitlab.com/me/x.git",
    );
    assertEquals(parseSource("path:../local_lib").value, "../local_lib");
  });

  it("infers path from filesystem-style sources", () => {
    assertEquals(parseSource("../lib").kind, "path");
    assertEquals(parseSource("./foo/bar.rb").kind, "path");
    assertEquals(parseSource("/abs/lib").kind, "path");
  });

  it("infers github from owner/repo, with an optional tag", () => {
    assertEquals(parseSource("guitsaru/draco"), {
      kind: "github",
      value: "guitsaru/draco",
      tag: undefined,
    });
    assertEquals(parseSource("guitsaru/draco@v0.7.0").tag, "v0.7.0");
  });

  it("infers url and git from URLs", () => {
    assertEquals(parseSource("https://example.com/a.rb").kind, "url");
    assertEquals(parseSource("https://gitlab.com/me/x.git").kind, "git");
    assertEquals(parseSource("git@github.com:me/x.git").kind, "git");
  });

  it("throws on an unparseable source", () => {
    assertThrows(() => parseSource("lib"), InvalidManifest);
    assertThrows(() => parseSource("svn:whatever"), InvalidManifest);
  });
});

describe("deriveName", () => {
  it("derives a name from each source kind", () => {
    assertEquals(
      deriveName({ kind: "github", value: "guitsaru/draco" }),
      "draco",
    );
    assertEquals(
      deriveName({ kind: "git", value: "https://gitlab.com/me/my_engine.git" }),
      "my_engine",
    );
    assertEquals(
      deriveName({ kind: "url", value: "https://x.com/scene_manager.rb" }),
      "scene_manager",
    );
    assertEquals(
      deriveName({ kind: "path", value: "../local_lib" }),
      "local_lib",
    );
  });
});

describe("dependencyBlock", () => {
  it("renders source, ref selector, and entrypoint in order", () => {
    assertEquals(
      dependencyBlock({
        name: "draco",
        github: "guitsaru/draco",
        tag: "v0.7.0",
        entrypoint: "draco.rb",
      }),
      '[dependencies.draco]\ngithub = "guitsaru/draco"\ntag = "v0.7.0"\nentrypoint = "draco.rb"\n',
    );
  });

  it("quotes dotted names and escapes basic strings", () => {
    const path = 'dir/"quoted"\nnext';
    const text = dependencyBlock({ name: "foo", github: 'acme/foo"bar' }) +
      "\n" +
      dependencyBlock({
        name: "foo.bar",
        path,
        tag: 'v"1',
        branch: "a\nb",
        ref: "c\\d",
        entrypoint: "player's.rb",
      });

    const manifest = parseManifest(text);
    assertEquals(manifest.dependencies.map((dep) => dep.name), [
      "foo",
      "foo.bar",
    ]);
    assertEquals(manifest.dependencies[0].github, 'acme/foo"bar');
    assertEquals(manifest.dependencies[1].path, path);
    assertEquals(manifest.dependencies[1].tag, 'v"1');
    assertEquals(manifest.dependencies[1].branch, "a\nb");
    assertEquals(manifest.dependencies[1].ref, "c\\d");
    assertEquals(manifest.dependencies[1].entrypoint, "player's.rb");
  });
});

describe("manifest add/remove", () => {
  let tmp: string;
  let path: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-edit-" });
    path = join(tmp, "drenv.toml");
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  it("creates the manifest on first add", async () => {
    await addDependencyToManifest(path, {
      name: "draco",
      github: "guitsaru/draco",
      entrypoint: "draco.rb",
    });

    const manifest = parseManifest(await Deno.readTextFile(path));
    assertEquals(manifest.dependencies.length, 1);
    assertEquals(manifest.dependencies[0].name, "draco");
  });

  it("appends without clobbering existing dependencies", async () => {
    await addDependencyToManifest(path, {
      name: "draco",
      github: "guitsaru/draco",
      entrypoint: "draco.rb",
    });
    await addDependencyToManifest(path, {
      name: "local",
      path: "../lib",
      entrypoint: "lib.rb",
    });

    const manifest = parseManifest(await Deno.readTextFile(path));
    assertEquals(manifest.dependencies.map((d) => d.name), ["draco", "local"]);
  });

  it("removes a dependency block, keeping the others valid", async () => {
    await addDependencyToManifest(path, {
      name: "draco",
      github: "guitsaru/draco",
      entrypoint: "draco.rb",
    });
    await addDependencyToManifest(path, {
      name: "local",
      path: "../lib",
      entrypoint: "lib.rb",
    });

    await removeDependencyFromManifest(path, "draco");

    const text = await Deno.readTextFile(path);
    assertEquals(text.includes("[dependencies.draco]"), false);
    assertStringIncludes(text, "[dependencies.local]");
    assertEquals(parseManifest(text).dependencies.map((d) => d.name), [
      "local",
    ]);
  });

  it("rejects removing a dependency that isn't present", async () => {
    await addDependencyToManifest(path, {
      name: "local",
      path: "../lib",
      entrypoint: "lib.rb",
    });

    await assertRejects(
      () => removeDependencyFromManifest(path, "nope"),
      InvalidManifest,
    );
  });

  it("removes a quoted dotted name and leaves foo", async () => {
    const textIn = [
      "[dependencies.foo]",
      'path = "../foo"',
      "",
      "[dependencies.foo ]",
      'path = "../foo-space"',
      "",
      "[dependencies.foo] # pinned",
      'path = "../foo-pinned"',
      "",
      '[dependencies."foo.bar"]',
      'path = "../foo.bar"',
      "",
      "[dependencies.foobar]",
      'path = "../foobar"',
      "",
    ].join("\n");
    await Deno.writeTextFile(path, textIn);

    await removeDependencyFromManifest(path, "foo.bar");

    const text = await Deno.readTextFile(path);
    assertStringIncludes(text, "[dependencies.foo]\n");
    assertStringIncludes(text, "[dependencies.foo ]\n");
    assertStringIncludes(text, "[dependencies.foo] # pinned\n");
    assertStringIncludes(text, "[dependencies.foobar]\n");
    assertEquals(text.includes('[dependencies."foo.bar"]'), false);
    assertEquals(text.includes("../foo.bar"), false);
  });

  it("removes one inline dependency without its sibling", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        'foo = { path = "../foo" }',
        'foobar = { path = "../foobar" }',
        'bar = { path = "../bar" }',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(
      parseManifest(text).dependencies.map((dep) => dep.name).sort(),
      ["bar", "foobar"],
    );
    assertStringIncludes(text, 'foobar = { path = "../foobar" }');
    assertEquals(text.includes('foo = { path = "../foo" }'), false);
  });

  it("keeps blank lines in another dependency's multiline string", async () => {
    const kept = [
      "[dependencies.other]",
      'path = """',
      "../lib",
      "",
      "",
      "still here",
      '"""',
    ].join("\n");
    await Deno.writeTextFile(
      path,
      `${kept}\n\n[dependencies.foo]\npath = "../foo"\n`,
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertStringIncludes(text, kept);
    assertEquals(text.includes("[dependencies.foo]"), false);
  });

  it("removes dotted keys and leaves the sibling", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        'foo.path = "../foo"',
        'foo.entrypoint = "a.rb"',
        'bar.path = "../bar"',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertEquals(text.includes("../foo"), false);
    assertStringIncludes(text, "../bar");
  });

  it("removes a multiline inline table and leaves bar", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        "foo = {",
        ' path = "../foo"',
        " }",
        'bar = { path = "../bar" }',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertEquals(text.includes("../foo"), false);
    assertStringIncludes(text, 'bar = { path = "../bar" }');
  });

  it("removes a dependency header and its subtables", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies.foo]",
        'path = "../foo"',
        "",
        "[dependencies.foo.bar]",
        'path = "../nested"',
        "",
        "[dependencies.baz]",
        'path = "../baz"',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "baz",
    ]);
    assertEquals(text.includes("../nested"), false);
    assertEquals(text.includes("../foo"), false);
    assertStringIncludes(text, "../baz");
  });

  it("does not end a block at a header inside a multiline string", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies.foo]",
        'path = """',
        "../foo",
        "[note]",
        '"""',
        "",
        "[dependencies.bar]",
        'path = "../bar"',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertEquals(text.includes("[note]"), false);
    assertStringIncludes(text, "../bar");
  });

  it("removes a multiline inline table whose comment contains a brace", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        "foo = {",
        "  # closing } is below",
        '  path = "../foo"',
        "}",
        'bar = { path = "../bar" }',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertEquals(text.includes("../foo"), false);
    assertStringIncludes(text, "../bar");
  });

  it("does not treat a literal string's quotes as a multiline string", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies.foo]",
        'path = \'say """\'',
        "",
        "[dependencies.bar]",
        'path = "../bar"',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertStringIncludes(text, "../bar");
  });

  it("does not let a comment's quotes hide an inline dependency", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        '# example uses """',
        'foo = { path = "../foo" }',
        'bar = { path = "../bar" }',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertEquals(text.includes("../foo"), false);
    assertStringIncludes(text, "../bar");
  });

  it("does not end a basic multiline string at an escaped triple quote", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies.foo]",
        'path = """',
        'hello \\"""',
        "still foo",
        '"""',
        "",
        "[dependencies.bar]",
        'path = "../bar"',
        "",
      ].join("\n"),
    );

    await removeDependencyFromManifest(path, "foo");
    assertEquals(
      parseManifest(await Deno.readTextFile(path)).dependencies.map((
        dep,
      ) => dep.name),
      ["bar"],
    );

    await Deno.writeTextFile(
      path,
      [
        "[dependencies.foo]",
        'path = """',
        'hello \\"""',
        "still foo",
        '"""',
        "",
        "[dependencies.bar]",
        'path = "../bar"',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "bar");
    assertEquals(
      parseManifest(await Deno.readTextFile(path)).dependencies.map((
        dep,
      ) => dep.name),
      ["foo"],
    );
  });

  it("closes a basic multiline string at an even run of backslashes", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies.foo]",
        'path = """',
        'hello \\\\"""',
        "",
        "[dependencies.bar]",
        'path = "../bar"',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "foo");
    const text = await Deno.readTextFile(path);
    assertStringIncludes(text, "[dependencies.bar]");
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
  });

  it("still ends a literal multiline string at a backslash and quotes", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies.foo]",
        "path = '''",
        "hello \\'''",
        "",
        "[dependencies.bar]",
        'path = "../bar"',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "foo");
    assertEquals(
      parseManifest(await Deno.readTextFile(path)).dependencies.map((
        dep,
      ) => dep.name),
      ["bar"],
    );
  });

  it("does not end an inline multiline value at an escaped triple quote", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        'foo = """',
        'hello \\"""',
        "still foo",
        '"""',
        'bar = { path = "../bar" }',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "foo");
    assertEquals(
      parseManifest(await Deno.readTextFile(path)).dependencies.map((
        dep,
      ) => dep.name),
      ["bar"],
    );
  });

  it("keeps the next dependency when an inline multiline string ends with a quote", async () => {
    const textIn = [
      "[dependencies]",
      'foo = { path = """',
      '../say"""" }',
      'bar = { path = "../bar" }',
      "",
    ].join("\n");
    await Deno.writeTextFile(path, textIn);
    assertEquals(parseManifest(textIn).dependencies.map((dep) => dep.name), [
      "foo",
      "bar",
    ]);

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
  });

  it("does not swallow the dependency after an inline table's escaped quotes", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        'foo = { path = """',
        'hello \\"""',
        "still",
        '""" }',
        'bar = { path = "../bar" }',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "foo");
    assertEquals(
      parseManifest(await Deno.readTextFile(path)).dependencies.map((
        dep,
      ) => dep.name),
      ["bar"],
    );
  });

  it("keeps an array-of-tables header that sits between dependencies", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies.foo]",
        'path = "../foo"',
        "",
        "[[bin]]",
        'name = "x"',
        "",
        "[dependencies.bar]",
        'path = "../bar"',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "foo");
    const text = await Deno.readTextFile(path);
    assertStringIncludes(text, "[[bin]]");
    assertStringIncludes(text, 'name = "x"');
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
  });

  it("removes a dependency written as a top-level dotted key", async () => {
    await Deno.writeTextFile(
      path,
      [
        'dependencies.foo.path = "../foo"',
        'dependencies.bar.path = "../bar"',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "foo");
    assertEquals(
      parseManifest(await Deno.readTextFile(path)).dependencies.map((
        dep,
      ) => dep.name),
      ["bar"],
    );
  });

  it("removes an inline table that starts on the line after equals", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        "foo =",
        '  { path = "../foo" }',
        'bar = { path = "../bar" }',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "foo");
    const text = await Deno.readTextFile(path);
    assert(!text.includes("../foo"), text);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
  });

  it("does not remove a dotted key that has spaces around the dot", async () => {
    await Deno.writeTextFile(
      path,
      [
        "[dependencies]",
        "foo =",
        'bar . path = "../bar"',
        "",
      ].join("\n"),
    );
    await removeDependencyFromManifest(path, "foo");
    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertEquals(text.includes("../bar"), true);
  });

  it("does not end a dependency block at a nested one-element array", async () => {
    const textIn = [
      "[dependencies.foo]",
      'path = "../foo"',
      "include = [",
      '  ["sprites"]',
      "]",
      'tag = "v1"',
      "",
      "[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\n");
    await Deno.writeTextFile(path, textIn);
    assertEquals(
      parseManifest(textIn).dependencies.map((dep) => dep.name).sort(),
      ["bar", "foo"],
    );

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
  });

  it("keeps a dependency written on the same line as the one removed", async () => {
    const textIn = [
      "[dependencies]",
      'foo = { path = "../foo" } bar = { path = "../bar" }',
      "",
    ].join("\n");
    await Deno.writeTextFile(path, textIn);
    assertEquals(parseManifest(textIn).dependencies.map((dep) => dep.name), [
      "foo",
      "bar",
    ]);

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertStringIncludes(text, 'bar = { path = "../bar" }');

    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "bar");
    const kept = await Deno.readTextFile(path);
    assertEquals(parseManifest(kept).dependencies.map((dep) => dep.name), [
      "foo",
    ]);
    assertStringIncludes(kept, 'foo = { path = "../foo" }');
  });

  it("keeps a dependency whose header shares a line with its first key", async () => {
    const textIn = [
      "[dependencies.foo]",
      'path = "../foo"',
      '[dependencies.bar] path = "../bar"',
      "",
    ].join("\n");
    await Deno.writeTextFile(path, textIn);
    assertEquals(parseManifest(textIn).dependencies.map((dep) => dep.name), [
      "foo",
      "bar",
    ]);

    await removeDependencyFromManifest(path, "foo");

    const text = await Deno.readTextFile(path);
    assertEquals(parseManifest(text).dependencies.map((dep) => dep.name), [
      "bar",
    ]);
    assertStringIncludes(text, "[dependencies.bar]");
    assertStringIncludes(text, "../bar");

    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "bar");
    const kept = await Deno.readTextFile(path);
    assertEquals(parseManifest(kept).dependencies.map((dep) => dep.name), [
      "foo",
    ]);
    assertStringIncludes(kept, "../foo");
    assert(!kept.includes("../bar"), kept);
  });

  it("keeps the next dependency when its header follows a value on the same line", async () => {
    const textIn = [
      "[dependencies.foo]",
      'path = "../foo" [dependencies.bar]',
      'path = "../bar"',
      "",
    ].join("\n");
    parse(textIn);
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps a later header that shares a line with an earlier header", async () => {
    const textIn = [
      '[dependencies.foo] path = "../foo" [dependencies.bar] path = "../bar"',
      "",
    ].join("\n");
    parse(textIn);
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps the next dependency when a multiline string closes on that header's line", async () => {
    const textIn = [
      "[dependencies.foo]",
      'path = """',
      "hello",
      '""" [dependencies.bar]',
      'path = "../bar"',
      "",
    ].join("\n");
    parse(textIn);
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("does not treat an array element as the dependencies table", async () => {
    const textIn = [
      "[package]",
      "include = [",
      '  ["dependencies"]',
      "]",
      'foo = "keep-this-string"',
      "",
      "[dependencies.foo]",
      'path = "../foo"',
      "",
      "[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\n");
    parse(textIn);
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      package: {
        include: [["dependencies"]],
        foo: "keep-this-string",
      },
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps the next header when a bare value has no space before it", async () => {
    const textIn = [
      "[dependencies.foo]",
      "x = 1[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: { foo: { x: 1 }, bar: { path: "../bar" } },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("removes the second same-line dependency without the next header", async () => {
    const textIn = [
      '[dependencies.foo] path = "../foo" [dependencies.bar] x = 1[dependencies.baz] path = "../baz"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: {
        foo: { path: "../foo" },
        bar: { x: 1 },
        baz: { path: "../baz" },
      },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "bar");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: {
        foo: { path: "../foo" },
        baz: { path: "../baz" },
      },
    });
  });

  it("removes a dependency whose header is jammed onto a bare value", async () => {
    const textIn = [
      '[dependencies.foo] x = 1[dependencies.bar] path = "../bar"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: { foo: { x: 1 }, bar: { path: "../bar" } },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "bar");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { foo: { x: 1 } },
    });
  });

  it("keeps the dependency after a subtable whose value has no space before the next header", async () => {
    const textIn = [
      "[dependencies.foo]",
      'path = "../foo"',
      "[dependencies.foo.extra] x = 1[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: {
        foo: { path: "../foo", extra: { x: 1 } },
        bar: { path: "../bar" },
      },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps the next header when a quoted name's value has no space before it", async () => {
    const textIn = [
      '[dependencies."a.b"] n = 1[dependencies.bar] path = "../bar"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: { "a.b": { n: 1 }, bar: { path: "../bar" } },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "a.b");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps the next header when a bare value has no space before it in a CRLF file", async () => {
    const textIn = [
      "[dependencies.foo]",
      "x = 1[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\r\n");
    assertEquals(parse(textIn), {
      dependencies: { foo: { x: 1 }, bar: { path: "../bar" } },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps package fields when a bare value has no space before a dependency header", async () => {
    const textIn = [
      "[package]",
      'name = "game"',
      "count = 1[dependencies.foo]",
      'path = "../foo"',
      "[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      package: { name: "game", count: 1 },
      dependencies: { foo: { path: "../foo" }, bar: { path: "../bar" } },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      package: { name: "game", count: 1 },
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps a quoted key that follows a bare value on the same line", async () => {
    const textIn = [
      "[dependencies]",
      'foo = 1"bar".path = "../bar" baz = { path = "../baz" }',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: {
        foo: 1,
        bar: { path: "../bar" },
        baz: { path: "../baz" },
      },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: {
        bar: { path: "../bar" },
        baz: { path: "../baz" },
      },
    });
  });

  it("keeps a literal key that follows a bare value on the same line", async () => {
    const textIn = [
      "[dependencies]",
      "foo = 1'bar'.path = \"../bar\"",
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: { foo: 1, bar: { path: "../bar" } },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps the header after a datetime that shares the line", async () => {
    const textIn = [
      "[dependencies.foo]",
      "n = 1979-05-27 07:32:00[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\n");
    parse(textIn);
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: { bar: { path: "../bar" } },
    });
  });

  it("keeps a dependency whose name uses a six-digit \\U escape", async () => {
    const textIn = [
      "[dependencies.foo]",
      'path = "../foo"',
      "",
      '[dependencies."\\U01F600"]',
      'path = "../e"',
      "",
      '[dependencies."\\U0001F600"]',
      'path = "../f"',
      "",
      '[dependencies."\\u0041"]',
      'path = "../a"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: {
        foo: { path: "../foo" },
        "😀": { path: "../e" },
        "Ƕ00": { path: "../f" },
        A: { path: "../a" },
      },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: {
        "😀": { path: "../e" },
        "Ƕ00": { path: "../f" },
        A: { path: "../a" },
      },
    });
  });

  it("keeps a key when a unicode escape window contains a non-hex digit", async () => {
    // `@std/toml` consumes the whole window. parseInt stops at `G`,
    // so `\U00041G` is `A` and `\u004G` is U+0004.
    const textIn = [
      "[dependencies.foo]",
      'path = "../foo"',
      "",
      '[dependencies."\\U00041G"]',
      'path = "../A"',
      "",
      '[dependencies."\\u004G"]',
      'path = "../u"',
      "",
      "[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: {
        foo: { path: "../foo" },
        A: { path: "../A" },
        "\u0004": { path: "../u" },
        bar: { path: "../bar" },
      },
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      dependencies: {
        A: { path: "../A" },
        "\u0004": { path: "../u" },
        bar: { path: "../bar" },
      },
    });
  });

  it("keeps an array-of-tables header jammed against a bare value", async () => {
    const textIn = [
      "[dependencies.foo]",
      "n = 1[[bin]]",
      'name = "x"',
      "[dependencies.bar]",
      'path = "../bar"',
      "",
    ].join("\n");
    assertEquals(parse(textIn), {
      dependencies: { foo: { n: 1 }, bar: { path: "../bar" } },
      bin: [{ name: "x" }],
    });
    await Deno.writeTextFile(path, textIn);
    await removeDependencyFromManifest(path, "foo");
    assertEquals(parse(await Deno.readTextFile(path)), {
      bin: [{ name: "x" }],
      dependencies: { bar: { path: "../bar" } },
    });
  });
});
