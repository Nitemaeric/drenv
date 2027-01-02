// Completion as a user meets it: given this Ruby and a cursor (`‸`), when the
// editor asks for completions, then this is the menu. Nothing here asserts on
// the server's internal lists.
import { describe, it } from "@std/testing/bdd";
import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";

import { given, Kind, type Menu, type Scenario } from "../testing/scenario.ts";

// DragonRuby's stock `app/repl.rb`: the function a user was offered after
// `if @gizmo.nil?`.
const REPL = `
  xrepl do
    def function_with_nil_default_with_local a = nil
      a
    end
  end
`;
const GIZMO = `
  class Gizmo
    def spin
    end
  end
`;
const UNRELATED = "function_with_nil_default_with_local";

/** Kernel's receiverless functions: meant bare, never after a dot. */
const KERNEL_BARE = [
  "puts",
  "print",
  "p",
  "raise",
  "format",
  "sprintf",
  "loop",
  "rand",
  "sleep",
  "exit",
];

const noDuplicates = (menu: Menu, where: string) => {
  const twice = menu.labels.filter((l, i) => menu.labels.indexOf(l) !== i);
  assertEquals(twice, [], `duplicate rows at ${where}`);
};

/** After a dot the menu is about the receiver: never a plain function, a
 * local, a class name or a Kernel function. */
const onlyMembers = (menu: Menu, where: string) => {
  assertEquals(
    menu.items.filter((i) => i.kind !== Kind.Method && i.kind !== Kind.Field)
      .map((i) => i.label),
    [],
    `non-members at ${where}`,
  );
  assertFalse(menu.has(UNRELATED), where);
  noDuplicates(menu, where);
};

describe("report: an unrelated function offered at `if @gizmo.nil?`", () => {
  // Where the ivar gets its value, and where the user then types the line.
  const projects: Record<string, string> = {
    "assigned in initialize, typed in another method": `
      class Game
        def initialize
          @gizmo = Gizmo.new
        end

        def tick args
          ‸
        end
      end
    `,
    "assigned with ||= in a top-level tick": `
      def tick args
        @gizmo ||= Gizmo.new
        ‸
      end
    `,
    "typed inside a block": `
      def tick args
        @gizmo = Gizmo.new
        args.state.items.each do |item|
          ‸
        end
      end
    `,
    "typed above the code that assigns it": `
      class Game
        def tick args
          ‸
            @gizmo = Gizmo.new
          end
          @gizmo.spin
        end
      end
    `,
    "typed as the last line of the file": `
      class Game
        def setup
          @gizmo = Gizmo.new
        end

        def tick args
          ‸`,
  };

  for (const [name, main] of Object.entries(projects)) {
    it(`offers the gizmo's methods at every key: ${name}`, async () => {
      const s = await given({
        "app/repl.rb": REPL,
        "app/gizmo.rb": GIZMO,
        "app/main.rb": main,
      });
      const seen: string[] = [];
      s.type("if @gizmo.nil?", (s, line) => {
        if (!line.includes(".")) return;
        seen.push(line.trim());
        const menu = s.complete();
        onlyMembers(menu, line);
        assert(menu.has("spin"), `the gizmo's own method at ${line}`);
        assert(menu.has("nil?"), `nil? at ${line}`);
      });
      assertEquals(seen.length, 5, "`.`, `.n`, `.ni`, `.nil`, `.nil?`");
      // Once `nil` is typed, an editor filtering by that word leads with it.
      assertEquals(s.complete().filtered("nil")[0], "nil?");
    });
  }

  it("leads with `nil?`, not with nil's methods, when only nil is assigned", async () => {
    const s = await given({
      "app/repl.rb": REPL,
      "app/main.rb": `
        class Game
          def initialize
            @gizmo = nil
          end

          def tick args
            if @gizmo.‸
          end
        end
      `,
    });
    s.type("nil?", (s, line) => {
      const menu = s.complete();
      assertEquals(menu.top(1), ["nil?"], line);
      assert(!menu.has("to_a"), line);
      onlyMembers(menu, line);
    });
  });

  it("keeps completing in the body of the `if` before its `end` is typed", async () => {
    for (
      const main of [
        `
        def tick args
          @gizmo = Gizmo.new
          ‸
        end

        def render args
        end
      `,
        `
        class Game
          def tick args
            @gizmo = Gizmo.new
            ‸
          end

          def render args
          end
        end
      `,
      ]
    ) {
      const s = await given({ "app/gizmo.rb": GIZMO, "app/main.rb": main });
      s.type("if @gizmo.nil?\n  @gizmo.");
      assertEquals(s.complete().top(2), ["spin", "nil?"], s.text);
      s.type("sp");
      assertEquals(s.complete().top(1), ["spin"], s.text);
    }
  });

  it("types a top-level ivar inside `if`, `unless`, a block and braces", async () => {
    // Fixed with these tests: the ivar's type was read from the nearest
    // `if` body or block only, so it was lost one level down.
    for (
      const body of [
        "if @gizmo.nil?\n    @gizmo.‸\n  end",
        "unless @gizmo.nil?\n    @gizmo.‸\n  end",
        "args.state.items.each do |item|\n    @gizmo.‸\n  end",
        "3.times { @gizmo.‸ }",
        "if true\n    3.times do\n      @gizmo.‸\n    end\n  end",
      ]
    ) {
      const s = await given({
        "app/gizmo.rb": GIZMO,
        "app/main.rb": `def tick args\n  @gizmo = Gizmo.new\n  ${body}\nend\n`,
      });
      assertEquals(s.complete().top(2), ["spin", "nil?"], body);
    }
  });

  it("does not type a top-level ivar that two methods assign differently", async () => {
    const s = await given(`
      def setup
        @thing = []
      end

      def tick args
        @thing = {}
        @thing.‸
      end
    `);
    // One object, two classes: no certain answer, so no Array-only or
    // Hash-only method is promised.
    const menu = s.complete();
    assertFalse(menu.has("each_slice"));
    assertFalse(menu.has("each_pair"));
  });

  // The likely cause of the report. The server answered nothing for a receiver
  // it cannot type; an editor then fell back to its own word list (VS Code's
  // word-based suggestions, Zed's and nvim-cmp's buffer words), where `nil`
  // matches `function_with_nil_default_with_local`. Every Ruby object answers
  // `nil?`, so the server has a certain answer to give instead.
  const untyped: Record<string, string> = {
    "an ivar nothing assigns": `
      class Game
        def tick args
          if @gizmo.nil‸
        end
      end
    `,
    "a method parameter": `
      def render gizmo
        return if gizmo.nil‸
      end
    `,
    "a block parameter": `
      def tick args
        args.state.gizmos.each do |gizmo|
          next if gizmo.nil‸
        end
      end
    `,
    "args.state.player": `
      def tick args
        return if args.state.player.nil‸
      end
    `,
    "the result of an undocumented call": `
      def tick args
        gizmo = find_gizmo
        return if gizmo.nil‸
      end
    `,
    "a chained call on a typed receiver": `
      def tick args
        gizmos = []
        return if gizmos.first.nil‸
      end
    `,
  };
  for (const [name, main] of Object.entries(untyped)) {
    it(
      `offers \`nil?\` on a receiver of unknown type: ${name}`,
      async () => {
        const s = await given({ "app/repl.rb": REPL, "app/main.rb": main });
        const menu = s.complete();
        assertEquals(menu.top(1), ["nil?"]);
        onlyMembers(menu, name);
        assert(menu.has("respond_to?"), name);
        for (const fn of KERNEL_BARE) assertFalse(menu.has(fn), fn);
      },
    );
  }

  // The other way to meet that function on this line: the menu while `if`
  // itself is typed. `i` then `f` are a subsequence of `functIon…deFault`, and
  // the project's fuzzy matches rank first.
  it(
    "typing the keyword `if` does not lead with a fuzzy-matched function",
    async () => {
      const s = await given({
        "app/repl.rb": REPL,
        "app/main.rb": `
          class Game
            def tick args
              if‸
            end
          end
        `,
      });
      assert(s.complete().top(1)[0] !== UNRELATED);
      assertFalse(s.complete().filtered("if").includes(UNRELATED));
    },
  );

  it("keeps a function a keyword starts, and fuzzy matches of other words", async () => {
    const s = await given(`
      def iffy
      end

      def swift
      end

      def tick args
        ‸
      end
    `);
    s.type("if");
    assertEquals(s.complete().filtered("if"), ["if", "iffy"]);
    s.type("f").backspace(3).type("wif");
    assertEquals(s.complete().filtered("wif"), ["swift"]);
  });

  it("offers the project's names again once the predicate is finished", async () => {
    const s = await given({
      "app/repl.rb": REPL,
      "app/gizmo.rb": GIZMO,
      "app/main.rb": `
        class Game
          def tick args
            @gizmo = Gizmo.new
            if @gizmo.nil? ‸
          end
        end
      `,
    });
    // A new expression starts: the bare list, where the function is a fair
    // candidate, in the project's group and never above an exact local.
    const menu = s.complete();
    assert(menu.has(UNRELATED));
    assert(menu.has("args"));
    assert(menu.ranks(UNRELATED, "puts"));
  });
});

describe("completion while typing a method name", () => {
  const source = `
    class Gizmo
      def spin
      end

      def spin_up
      end

      def respin
      end
    end

    def tick args
      gizmo = Gizmo.new
      gizmo.‸
    end
  `;

  it("narrows to the best match key by key, and widens again on backspace", async () => {
    const s = await given(source);
    assertEquals(s.complete().top(3), ["spin", "spin_up", "respin"]);
    s.type("spi", (s, line) => {
      assertEquals(s.complete().top(3), ["spin", "spin_up", "respin"], line);
    });
    s.type("n_");
    assertEquals(s.complete().top(1), ["spin_up"]);
    s.backspace(1);
    assertEquals(s.complete().top(2), ["spin", "spin_up"]);
    s.backspace(4);
    assertEquals(s.typed.trim(), "gizmo.");
    assertEquals(s.complete().top(3), ["spin", "spin_up", "respin"]);
  });

  it("keeps the same menu when the cursor is moved back into a finished name", async () => {
    const s = await given(`
      class Gizmo
        def spin
        end
      end

      def tick args
        gizmo = Gizmo.new
        gizmo.sp‸in
      end
    `);
    assertEquals(s.complete().top(1), ["spin"]);
    onlyMembers(s.complete(), "mid-word");
  });

  it("ranks the exact predicate first on core receivers", async () => {
    const cases: [string, string, string][] = [
      ['name = "bob"', "name.nil?", "nil?"],
      ['name = "bob"', "name.nil", "nil?"],
      ['name = "bob"', "name.is_a", "is_a?"],
      ['name = "bob"', "name.respond", "respond_to?"],
      ["items = []", "items.is_a?", "is_a?"],
      ["items = []", "items.empty", "empty?"],
      ["count = 3", "count.zero", "zero?"],
      ["count = 3", "count.kind_of", "kind_of?"],
      ["table = {}", "table.key", "key?"],
    ];
    for (const [setup, typed, first] of cases) {
      const s = await given(`
        def tick args
          ${setup}
          if ${typed}‸
        end
      `);
      assertEquals(s.complete().top(1), [first], typed);
    }
  });

  it("lists a core class's own methods before every object's", async () => {
    const s = await given(`
      def tick args
        items = []
        items.‸
      end
    `);
    const menu = s.complete();
    assert(menu.ranks("each", "nil?"));
    assert(menu.ranks("reject_nil", "nil?"), "DragonRuby's Array extension");
    assert(menu.ranks("map", "instance_variables"));
    onlyMembers(menu, "items.");
  });

  it("offers a hash's keys first, then Hash's methods", async () => {
    const s = await given(`
      def tick args
        player = { hp: 3, name: "bob" }
        player.‸
      end
    `);
    assertEquals(s.complete().top(2), ["hp", "name"]);
    assert(s.complete().ranks("name", "keys"));
    s.type("n");
    assertEquals(s.complete().top(1), ["name"]);
    assert(s.complete().ranks("name", "nil?"));
  });

  it("follows the nearest assignment above the cursor", async () => {
    const s = await given(`
      def tick args
        value = "text"
        value.‸
        value = 3
      end
    `);
    assert(s.complete().has("upcase"));
    assertFalse(s.complete().has("times"));
  });

  it("never repeats a row, whatever the receiver", async () => {
    const lines = [
      "items = []\n  items.‸",
      "table = {}\n  table.‸",
      'name = "x"\n  name.‸',
      "count = 1\n  count.‸",
      "nothing = nil\n  nothing.‸",
      "gizmo = Gizmo.new\n  gizmo.‸",
      "Gizmo.‸",
      "Geometry.‸",
      "args.‸",
      "args.outputs.‸",
      "‸",
    ];
    for (const line of lines) {
      const s = await given({
        "app/gizmo.rb": GIZMO,
        "app/main.rb": `def tick args\n  ${line}\nend\n`,
      });
      const menu = s.complete();
      assert(!menu.isEmpty, line);
      noDuplicates(menu, line);
    }
  });
});

describe("completion: the project's definitions shadow built-ins", () => {
  it("shows the project's `nil?` and `to_s` once, as the project's", async () => {
    const s = await given(`
      class Player
        # True when the player has left.
        def nil?
          false
        end

        def to_s
          "player"
        end
      end

      def tick args
        player = Player.new
        player.‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(2), ["nil?", "to_s"]);
    for (const name of ["nil?", "to_s"]) {
      assertEquals(menu.all(name).length, 1, name);
      assertFalse(menu.mruby.includes(name), `${name} is the project's`);
    }
    assert(
      menu.item("nil?")?.documentation?.value.includes("has left"),
      "the project's doc comment, not mruby's",
    );
    assert(menu.ranks("to_s", "is_a?"));
  });

  it("shows a class's own `new` and `name` once, above Class's", async () => {
    const s = await given(`
      class Player
        def self.new(*args)
        end

        def self.name
        end
      end

      def tick args
        Player.‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(2), ["new", "name"]);
    assertEquals(menu.all("new").length, 1);
    assertEquals(menu.all("name").length, 1);
    assertFalse(menu.mruby.includes("new"));
  });

  it("keeps the project's `format` over Kernel's on a bare name", async () => {
    const s = await given(`
      # Formats a score.
      def format score
      end

      def tick args
        form‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(1), ["format"]);
    assertEquals(menu.all("format").length, 1);
    assertEquals(menu.item("format")?.kind, Kind.Function);
    assert(menu.item("format")?.documentation?.value.includes("score"));
  });

  it("offers a local named `p` once, as the local", async () => {
    const s = await given(`
      def tick args
        p = 1
        p‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(1), ["p"]);
    assertEquals(menu.all("p").length, 1);
    assertEquals(menu.item("p")?.kind, Kind.Variable);
  });

  it("puts a project method an engine module also has above the engine's", async () => {
    const s = await given(`
      module Geometry
        # The project's own helper.
        def self.nearest point
        end
      end

      def tick args
        Geometry.‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(1), ["nearest"]);
    assert(menu.ranks("nearest", "distance"));
    assert(menu.ranks("distance", "constants"));
  });

  it("does not offer a top-level function after `Geometry.` because it shares a name", async () => {
    const s = await given(`
      def distance_to_goal a
      end

      def tick args
        Geometry.dis‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(1), ["distance"]);
    assertFalse(menu.has("distance_to_goal"));
  });
});

describe("completion: Kernel functions belong to bare names only", () => {
  it("offers `puts` for a bare `pu`, after the project's names", async () => {
    const s = await given(`
      def pull_lever
      end

      def tick args
        pulse = 1
        pu‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(2).sort(), ["pull_lever", "pulse"]);
    assert(menu.ranks("pulse", "puts"));
    assert(menu.ranks("pull_lever", "puts"));
    // Among what the project did not write, the match leads.
    assertEquals(menu.mruby[0], "puts");
    assert(menu.ranks("puts", "raise"));
  });

  it("ranks every project name above every Kernel function", async () => {
    const s = await given(`
      class Zebra
      end

      def tick args
        ra‸
      end
    `);
    const menu = s.complete();
    assert(menu.ranks("Zebra", "raise"), "even a name that does not match");
    assert(menu.ranks("args", "raise"));
    assertEquals(menu.mruby.slice(0, 2).sort(), ["raise", "rand"]);
  });

  const receivers: Record<string, string> = {
    "an Array local": "items = []\n  items.‸",
    "a String literal": '"text".‸',
    "a number": "count = 3\n  count.‸",
    "nil": "nothing = nil\n  nothing.‸",
    "a project object": "gizmo = Gizmo.new\n  gizmo.‸",
    "a project class": "Gizmo.‸",
    "an engine module": "Geometry.‸",
    "args": "args.‸",
    "args.outputs": "args.outputs.‸",
    "self": "self.‸",
  };
  for (const [name, line] of Object.entries(receivers)) {
    it(`offers no Kernel function after a dot on ${name}`, async () => {
      const s = await given({
        "app/gizmo.rb": GIZMO,
        "app/main.rb":
          `class Game\n  def run\n  end\n\n  def tick args\n  ${line}\n  end\nend\n`,
      });
      const before = s.complete();
      assert(!before.isEmpty, name);
      // Also while one of their names is being typed.
      for (const word of ["", "p", "pu", "puts", "ra", "raise", "fo"]) {
        s.type(word);
        const menu = s.complete();
        for (const fn of KERNEL_BARE) {
          assertFalse(menu.has(fn), `${fn} @${word}`);
        }
        onlyMembers(menu, `${name} + ${word}`);
        s.backspace(word.length);
      }
    });
  }

  it("still offers every object's own methods after that dot", async () => {
    const s = await given(`
      def tick args
        count = 3
        count.‸
      end
    `);
    const menu = s.complete();
    for (const name of ["nil?", "is_a?", "respond_to?", "freeze", "tap"]) {
      assert(menu.has(name), name);
    }
  });

  it("offers nothing inside a string", async () => {
    const s = await given(`
      def tick args
        message = "pu‸"
      end
    `);
    assert(s.complete().isEmpty);
  });

  it("offers code completions inside a string's interpolation", async () => {
    const s = await given(`
      def tick args
        items = []
        puts "count: #{items.‸}"
      end
    `);
    assert(s.complete().has("length"));
  });

  it(
    "offers nothing while a comment is typed",
    async () => {
      const s = await given(`
        def tick args
          # pu‸
        end
      `);
      assert(s.complete().isEmpty, "a comment is not code");
    },
  );

  it("offers nothing in a comment after code, and code again below it", async () => {
    const s = await given(`
      def tick args
        x = 1 ‸
      end
    `);
    s.type("# pu", (s, line) => assert(s.complete().isEmpty, line));
    s.type("\n  pu");
    assert(s.complete().has("puts"));
  });

  it("offers nothing in the middle of a comment", async () => {
    const s = await given(`
      def tick args
        # pu‸ts the score
      end
    `);
    assert(s.complete().isEmpty);
  });
});

describe("completion on engine receivers", () => {
  it("lists what `args.` holds first, then what every object answers", async () => {
    const s = await given(`
      def tick args
        args.‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(3).sort(), ["inputs", "outputs", "state"]);
    assert(menu.ranks("state", "nil?"));
    assertFalse(menu.has("new"), "args is an object, not a class");
    s.type("out");
    assertEquals(s.complete().top(1), ["outputs"]);
  });

  const spellings: Record<string, string> = {
    "args.outputs.": `
      def tick args
        args.outputs.‸
      end
    `,
    "$args.outputs.": `
      def render
        $args.outputs.‸
      end
    `,
    "outputs. under attr_gtk": `
      class Game
        attr_gtk

        def tick
          outputs.‸
        end
      end
    `,
    "a dot on the next line": `
      def tick args
        args.outputs
          .‸
      end
    `,
    "inside an unclosed call": `
      def tick args
        draw(args.outputs.‸
      end
    `,
    "as the last characters of the file": `
      def tick args
        args.outputs.‸`,
    "above a line that uses it": `
      def tick args
        args.outputs.‸
        args.outputs.labels << { x: 1, y: 2, text: "hi" }
      end
    `,
  };
  for (const [name, source] of Object.entries(spellings)) {
    it(`lists the outputs for ${name}`, async () => {
      const s = await given(source);
      const menu = s.complete();
      assertEquals(menu.top(3), ["solids", "sprites", "labels"]);
      assert(menu.ranks("labels", "nil?"));
      onlyMembers(menu, name);
      s.type("spr");
      assertEquals(s.complete().top(1), ["sprites"], name);
      s.type("ites");
      assertEquals(s.complete().top(1), ["sprites"], name);
    });
  }

  it("ranks an object method's exact name above engine members that do not match", async () => {
    const s = await given(`
      def tick args
        return if args.outputs.nil‸
      end
    `);
    assertEquals(s.complete().top(1), ["nil?"]);
  });

  it("reaches nested engine receivers", async () => {
    const s = await given(`
      def tick args
        args.inputs.mouse.cl‸
      end
    `);
    assertEquals(s.complete().top(1), ["click"]);
  });

  it("gives an engine module its functions, then a module's methods", async () => {
    const s = await given(`
      def tick args
        Geometry.‸
      end
    `);
    const menu = s.complete();
    assertEquals(menu.top(2), ["distance", "intersect_rect?"]);
    assertEquals(
      menu.item("distance")?.detail,
      "distance(point_one, point_two)",
    );
    assert(menu.has("constants"));
    assert(menu.has("nil?"));
    assertFalse(menu.has("new"), "a module cannot be instantiated");
    s.type("inter");
    assertEquals(s.complete().top(1), ["intersect_rect?"]);
  });

  it("offers the engine module's name on a bare prefix", async () => {
    const s = await given(`
      def tick args
        Geo‸
      end
    `);
    assertEquals(s.complete().item("Geometry")?.kind, Kind.Module);
    assert(s.complete().ranks("Geometry", "puts"), "the match leads");
  });

  it("stays quiet, not wrong, with no engine installed", async () => {
    const s = await given(
      `
      def tick args
        items = []
        args.outputs.‸
      end
    `,
      { engine: false },
    );
    onlyMembers(s.complete(), "args.outputs. without an engine");
    // Core classes need no engine.
    s.backspace("args.outputs.".length).type("items.");
    assert(s.complete().has("each"));
    assert(s.complete().has("nil?"));
  });

  it(
    "follows a local that holds an engine receiver",
    async () => {
      const s = await given(`
        def tick args
          outputs = args.outputs
          outputs.‸
        end
      `);
      assertEquals(s.complete().top(3), ["solids", "sprites", "labels"]);
    },
  );
});

describe("completion through a local alias of an engine receiver", () => {
  const menuAt = async (body: string) =>
    (await given(`def tick args\n${body}‸\nend\n`)).complete();

  it("follows aliases of aliases and keeps the chain", async () => {
    const menu = await menuAt("  i = args.inputs\n  j = i\n  j.mouse.");
    assertEquals(menu.top(1), ["click"]);
  });

  it("reads the nearest assignment, not an older one", async () => {
    const menu = await menuAt("  o = args.outputs\n  o = []\n  o.");
    assertFalse(menu.has("solids"));
    assert(menu.has("each"));
  });

  it("does not follow a block parameter or a local assigned from itself", async () => {
    for (
      const body of [
        "  o = args.outputs\n  [1].each { |o| o.",
        "  o = o\n  o.",
      ]
    ) assertFalse((await menuAt(body)).has("solids"), body);
  });
});

describe("completion on class and module receivers", () => {
  const project = `
    module Game
      MAX_PLAYERS = 4

      class Player
        def self.build
        end

        def hp
        end
      end
    end

    module Tools
      def self.hammer
      end

      def saw
      end
    end
  `;
  const at = (line: string): Promise<Scenario> =>
    given({
      "app/game.rb": project,
      "app/main.rb": `def tick args\n  ${line}\nend\n`,
    });

  it("gives a class its class methods, then Class's, never instance methods", async () => {
    const s = await at("Game::Player.‸");
    const menu = s.complete();
    assertEquals(menu.top(2), ["build", "new"]);
    for (const name of ["allocate", "superclass", "name", "ancestors"]) {
      assert(menu.has(name), name);
    }
    assert(menu.has("nil?"), "a class is an object too");
    assertFalse(menu.has("hp"), "an instance method");
    assertFalse(menu.has("module_function"), "a module's, not a class's");
    onlyMembers(menu, "Game::Player.");
  });

  it("leads with `new` as it is typed", async () => {
    const s = await at("Game::Player.‸");
    s.type("ne", (s, line) => {
      // The class's own `build` stays first; an editor filters it away.
      assertEquals(s.complete().filtered(line.split(".").pop()!)[0], "new");
    });
    s.type("w");
    assertEquals(s.complete().filtered("new")[0], "new");
  });

  it("gives the new object the class's instance methods", async () => {
    const s = await at("Game::Player.new.‸");
    const menu = s.complete();
    assertEquals(menu.top(1), ["hp"]);
    assertFalse(menu.has("build"), "a class method");
    assertFalse(menu.has("new"));
    assertFalse(menu.has("superclass"));
  });

  it("gives a module its module functions and no `new`", async () => {
    const s = await at("Tools.‸");
    const menu = s.complete();
    assertEquals(menu.top(1), ["hammer"]);
    assert(menu.has("module_function"));
    assert(menu.has("constants"));
    assertFalse(menu.has("new"));
    assertFalse(menu.has("superclass"));
    assertFalse(menu.has("saw"), "an instance method of the module");
  });

  it("offers the project's classes inside `is_a?(…)`", async () => {
    for (const line of ["if thing.is_a?(Ga‸)", "if thing.is_a? Ga‸"]) {
      const s = await at(line);
      assertEquals(s.complete().top(1), ["Game"], line);
      assert(s.complete().ranks("Tools", "puts"), line);
    }
  });

  it("completes the receiver again after `is_a?(…) &&`, `||` and a ternary", async () => {
    for (
      const line of [
        "if player.is_a?(Game::Player) && player.‸",
        "return if player.nil? || player.‸",
        "hp = player.nil? ? 0 : player.‸",
        "return unless player.respond_to?(:hp) and player.‸",
        "puts(!player.‸)",
      ]
    ) {
      const s = await at(`player = Game::Player.new\n  ${line}`);
      assertEquals(s.complete().top(2), ["hp", "nil?"], line);
      onlyMembers(s.complete(), line);
    }
  });

  it("offers inherited and mixed-in methods, nearest first by match", async () => {
    const s = await given(`
      module Movable
        def move_to x, y
        end
      end

      class Actor
        def update
        end
      end

      class Enemy < Actor
        include Movable
        attr_accessor :hp

        def attack
        end
      end

      def tick args
        enemy = Enemy.new
        enemy.‸
      end
    `);
    const menu = s.complete();
    for (const name of ["attack", "hp", "hp=", "move_to", "update"]) {
      assert(menu.ranks(name, "nil?"), name);
    }
    s.type("up");
    assertEquals(s.complete().top(1), ["update"]);
  });

  it("offers a reader and a writer for each name `attr` is given", async () => {
    const s = await given(`
      class Enemy
        attr :hp
        attr :x, :y
        attr_reader :id
      end

      def tick args
        enemy = Enemy.new
        enemy.‸
      end
    `);
    const menu = s.complete();
    for (const name of ["hp", "hp=", "x", "x=", "y", "y=", "id"]) {
      assert(menu.has(name), name);
    }
    assertFalse(menu.has("id="));
  });

  it("offers only what a bare call can reach from inside a method", async () => {
    const s = await given(`
      class Player
        def hp
        end

        def tick
          h‸
        end
      end

      class Enemy
        def hide
        end
      end

      def helper
      end
    `);
    const menu = s.complete();
    assert(menu.has("hp"), "a method on self");
    assert(menu.has("helper"), "a top-level function");
    assertFalse(menu.has("hide"), "another class's method");
  });

  it(
    "does not offer the private `initialize` after `.new.`",
    async () => {
      const s = await given(`
        class Player
          def initialize name
          end

          def hp
          end
        end

        def tick args
          Player.new("bob").‸
        end
      `);
      assertFalse(s.complete().has("initialize"));
    },
  );

  it(
    "offers a class's own class methods on the last line of its body",
    async () => {
      const s = await given(`
        class Player
          def self.register kind
          end

          reg‸
        end
      `);
      assertEquals(s.complete().top(1), ["register"]);
    },
  );

  it("offers a class's own class methods in the middle of its body", async () => {
    const s = await given(`
      class Player
        def self.register kind
        end

        reg‸

        def hp
        end
      end
    `);
    assertEquals(s.complete().top(1), ["register"]);
  });

  it(
    "offers only a namespace's constants after `Game::`",
    async () => {
      const s = await at("Game::‸");
      const menu = s.complete();
      assertEquals(menu.labels.sort(), ["MAX_PLAYERS", "Player"]);
    },
  );

  it(
    "gives a core class `new` after `String.`",
    async () => {
      const s = await at("String.‸");
      assert(s.complete().has("new"));
    },
  );

  it("gives mruby's own classes Class's methods, and `new` where it exists", async () => {
    for (const name of ["Object", "String", "::String", "Array"]) {
      const menu = (await at(`${name}.‸`)).complete();
      for (const m of ["new", "superclass", "constants", "nil?"]) {
        assert(menu.has(m), `${name}.${m}`);
      }
      assertFalse(menu.has("module_function"), name);
      onlyMembers(menu, name);
    }
    // mruby undefines `new` on these.
    const integer = (await at("Integer.‸")).complete();
    assertFalse(integer.has("new"));
    assert(integer.has("superclass"));
  });

  it("gives `Kernel.` Module's methods and no `new`", async () => {
    const menu = (await at("Kernel.‸")).complete();
    assert(menu.has("module_function"));
    assert(menu.has("nil?"));
    assertFalse(menu.has("new"));
  });

  it("offers a project module as a Module, a class as a Class", async () => {
    const s = await at("‸");
    assertEquals(s.complete().item("Tools")?.kind, Kind.Module);
    assertEquals(s.complete().item("Player")?.kind, Kind.Class);
    const inside = (await at("Game::‸")).complete();
    assertEquals(inside.item("Player")?.kind, Kind.Class);
    assertEquals(inside.item("MAX_PLAYERS")?.kind, Kind.Constant);
  });

  it("offers class methods after `::`, nothing for an unknown scope", async () => {
    assertEquals((await at("Tools::‸")).complete().labels, ["hammer"]);
    assertEquals((await at("Game::Player::‸")).complete().labels, ["build"]);
    assertEquals((await at("Nope::‸")).complete().labels, []);
    assertEquals((await at("puts(Game::Pl‸)")).complete().top(1), ["Player"]);
    assert((await at("::Ga‸")).complete().has("Game"), "a bare constant");
  });

  it("offers inherited constants after `::`", async () => {
    const s = await given(`
      class Actor
        SPEED = 3
      end

      class Enemy < Actor
        HP = 1
      end

      def tick args
        Enemy::‸
      end
    `);
    assertEquals(s.complete().labels, ["HP", "SPEED"]);
  });
});

describe("completion on a constant that holds a value", () => {
  const PLAYER = `
    class Player
      def self.build
      end

      def hp
      end
    end
  `;
  const at = (value: string, line = "MAX.‸") =>
    given({
      "app/player.rb": PLAYER,
      "app/main.rb": `${value}\ndef tick args\n  ${line}\nend\n`,
    });
  const CLASS_ONLY = ["new", "allocate", "superclass", "constants"];

  const values: Record<string, string> = {
    "MAX = 3": "clamp",
    "MAX = -3": "clamp",
    "MAX = 1.5": "clamp",
    'MAX = "three"': "upcase",
    "MAX = [1, 2]": "each_slice",
    "MAX = [1, 2].freeze": "each_slice",
    "MAX = %w[a b]": "each_slice",
    "MAX ||= {}": "each_pair",
    "MIN, MAX = 1, 'x'": "upcase",
    "MAX = Player.new": "hp",
    "LIMIT = 3\nMAX = LIMIT": "clamp",
    "# @type [Array<Player>]\nMAX = load_all": "each_slice",
  };
  for (const [value, own] of Object.entries(values)) {
    it(`completes \`${value}\` as that value`, async () => {
      const menu = (await at(value)).complete();
      assert(menu.ranks(own, "nil?"), menu.top(5).join());
      for (const name of CLASS_ONLY) assertFalse(menu.has(name), name);
      onlyMembers(menu, value);
    });
  }

  it("offers a hash constant's keys first", async () => {
    const menu = (await at("MAX = { speed: 3, lives: 2 }.freeze")).complete();
    assertEquals(menu.top(2), ["speed", "lives"]);
    assert(menu.has("each_pair"));
  });

  it("finds the value through a namespace and from another file", async () => {
    const s = await given({
      "app/game.rb": "module Game\n  MAX = 3\nend\n",
      "app/main.rb": "def tick args\n  Game::MAX.‸\nend\n",
    });
    assert(s.complete().has("clamp"));
    assertFalse(s.complete().has("new"));
  });

  it("still completes `class Game::Enemy` as a class, aliased or not", async () => {
    for (const line of ["Game::Enemy.‸", "Foe.‸"]) {
      const s = await given({
        "app/enemy.rb": "module Game\nend\n" +
          "class Game::Enemy\n  def self.spawn\n  end\nend\n" +
          "Foe = Game::Enemy\n",
        "app/main.rb": `def tick args\n  ${line}\nend\n`,
      });
      assertEquals(s.complete().top(2), ["spawn", "new"], line);
    }
  });

  it("offers only every object's methods when the value is unknown", async () => {
    for (
      const value of [
        "MAX = compute",
        "MAX = 3\nMAX = 'three'",
        "MIN, *MAX = 1, 2",
      ]
    ) {
      const menu = (await at(value)).complete();
      assertEquals(menu.labels, menu.mruby, value);
      assert(menu.has("nil?"), value);
      for (const name of CLASS_ONLY) assertFalse(menu.has(name), value);
    }
  });

  it("still completes a constant that holds a class as the class", async () => {
    for (
      const value of [
        "MAX = Struct.new(:x)",
        "MAX = Class.new(Player)",
        "MAX = Player",
        "MAX = String",
      ]
    ) {
      const menu = (await at(value)).complete();
      for (const name of CLASS_ONLY) assert(menu.has(name), `${value} ${name}`);
      assertFalse(menu.has("hp"), value);
    }
    assertEquals((await at("MAX = Player")).complete().top(1), ["build"]);
    const made = (await at("MAX = Player", "MAX.new.‸")).complete();
    assertEquals(made.top(1), ["hp"]);
    const mod = (await at("MAX = Module.new")).complete();
    assert(mod.has("module_function"));
    assertFalse(mod.has("new"));
  });
});

describe("completion on a constant that holds a computed value", () => {
  const LIB = `
    class Player
      # @return [Player]
      def self.build
      end

      def self.guess
      end

      # @return [String]
      def title
      end

      def hp
      end

      # @return [Player]
      def + other
      end
    end

    module Levels
      # @return [Array<Hash>]
      def self.load
      end
    end

    # @return [Array<Player>]
    def load_all
    end

    # @return [Integer]
    def tile_size scale = 1
    end

    # @return [Player, String]
    def either
    end

    def compute
    end
  `;
  const at = (value: string, line = "MAX.‸") =>
    given({
      "app/lib.rb": LIB,
      "app/main.rb": `${value}\ndef tick args\n  ${line}\nend\n`,
    });

  // A method only that class has, in this scenario's engine.
  const OWN = {
    Numeric: "divmod",
    String: "upcase",
    Array: "each_index",
    Hash: "each_pair",
    Player: "hp",
  };
  const values: Record<keyof typeof OWN, string[]> = {
    Numeric: [
      "MAX = 16 * 4",
      "MAX = (16 + 2) * 4 / 3.0",
      "MAX = 2 ** 8 - 1",
      "MAX = 1 << 4 | 1",
      "MAX ||= 16 * 4",
      "TILE = 16\nMAX = TILE * 4",
      "TILE = 16\nMAX = -TILE",
      // The right side has to be a number too, or Ruby raises.
      "MAX = 16 * compute",
      "tile = 16\nMAX = tile * 4",
      "MAX = 7.5.floor",
      "MAX = 3.clamp(1, 2)",
      "MAX = [1, 2].length * 2",
      "MAX = 'abc'.size",
      "MAX = Math::PI",
      "MAX = Math::PI / 180",
      "MAX = Math.sqrt(2)",
      "MAX = Integer('3')",
      "MAX = tile_size",
      "MAX = tile_size(2) * 4",
      "MAX = true ? 1 : 2.5",
      "MAX = OTHER = 3",
    ],
    String: [
      "MAX = 'a' + 'b'",
      "MAX = 'a' 'b'",
      "MAX = '-' * 10",
      "MAX = '%03d' % 7",
      "MAX = format('%03d', 7)",
      "MAX = 'abc'.upcase.reverse",
      "MAX = [1, 2].join(', ')",
      "x = 'a'\nx += compute\nMAX = x",
      "MAX = 3.to_s",
      "MAX = 'a-b'.gsub('-', '_')",
      "MAX = Player.new.title",
      "NAME = 'bob'\nMAX = \"hi #{NAME}\".freeze",
    ],
    Array: [
      "MAX = [1] + [2]",
      "MAX = [0] * 10",
      "MAX = [1, 2].map { |x| x * 2 }",
      "MAX = [1, 2].map(&:to_s).freeze",
      "MAX = [1, 2].select do |x|\n  x > 1\nend",
      "MAX = 'a b'.split(' ')",
      "MAX = { a: 1 }.keys",
      "MAX = (1..9).to_a",
      "MAX = ('a'..'e').map { |c| c }",
      "MAX = [1, 2].each_slice(1).to_a",
      "MAX = [1, 2].first(1)",
      "MAX = 1, 2",
      "MAX = *1..3",
      "MAX = load_all",
      "MAX = load_all.reverse",
      "MAX = Levels.load",
    ],
    Hash: [
      "MAX = { a: 1 }.merge({ b: 2 })",
      "MAX = [1, 2].group_by { |x| x }",
      "MAX = [[1, 2]].to_h",
    ],
    Player: [
      "MAX = Player.build",
      "MAX = Player.new.freeze",
      "MAX = Player.new.tap { |p| p.hp }",
      "MAX = Player.new + Player.new",
    ],
  };
  for (const [cls, list] of Object.entries(values)) {
    for (const value of list) {
      it(`completes \`${value}\` as ${cls}`, async () => {
        const menu = (await at(value)).complete();
        for (const [other, own] of Object.entries(OWN)) {
          assertEquals(menu.has(own), other === cls, `${own}: ${menu.top(5)}`);
        }
        for (const name of ["new", "superclass", "constants"]) {
          assertFalse(menu.has(name), name);
        }
        assert(menu.has("nil?"));
        onlyMembers(menu, value);
      });
    }
  }

  it("reads one element of a list of one class", async () => {
    for (const call of [".first", "[0]", ".max"]) {
      const menu = (await at(`MAX = [1, 2]${call}`)).complete();
      assert(menu.has("clamp"), call);
      assertFalse(menu.has("upcase"), call);
      assertFalse(menu.has("each_slice"), call);
    }
  });

  it("keeps a hash's keys through `dup` and `tap`", async () => {
    const menu = (await at("MAX = { speed: 3 }.dup.freeze")).complete();
    assertEquals(menu.top(1), ["speed"]);
  });

  it("completes a range", async () => {
    const menu = (await at("MAX = 1..3")).complete();
    for (const name of ["each", "to_a", "cover?"]) assert(menu.has(name), name);
    assertFalse(menu.has("new"));
  });

  it("offers both classes of a documented union", async () => {
    const menu = (await at("MAX = either")).complete();
    assert(menu.has("hp"));
    assert(menu.has("upcase"));
  });

  it("reads a call in a class body as a call on that class", async () => {
    const s = await given(`
      class Bag
        # @return [Array<Integer>]
        def self.defaults
        end

        # @return [String]
        def label
        end

        ITEMS = defaults
        SELF = self.defaults
        # \`label\` is an instance method: the class does not have it.
        LABEL = label
      end

      def tick args
        Bag::ITEMS.‸
      end
    `);
    assert(s.complete().has("each_slice"));
    const { line } = s.pos;
    const of = async (name: string) =>
      (await given(
        s.text.replace("Bag::ITEMS.", `Bag::${name}.‸`),
      )).complete();
    assertEquals(line, 16);
    assert((await of("SELF")).has("each_slice"));
    const label = await of("LABEL");
    assertEquals(label.labels, label.mruby);
  });

  it("follows computed constants through a namespace and another file", async () => {
    const s = await given({
      "app/game.rb": "module Game\n  TILE = 16\n  WIDTH = TILE * 4\nend\n",
      "app/main.rb": "HALF = Game::WIDTH / 2\ndef tick args\n  HALF.‸\nend\n",
    });
    assert(s.complete().has("clamp"));
  });

  it("offers only every object's methods where the value cannot be known", async () => {
    for (
      const value of [
        "MAX = compute",
        "MAX = compute * 4",
        "MAX = compute + 'x'",
        "MAX = compute.map { |x| x }",
        "MAX = compute.to_s.foo",
        "MAX = nowhere",
        "MAX = Player.guess",
        "MAX = Player.new.hp",
        // A list whose elements have different classes, or none to read.
        "MAX = [1, 'a'].first",
        "MAX = [1, compute][0]",
        "MAX = [].max",
        "MAX = { a: 1 }[:a]",
        "MAX = [1, compute].sum",
        // Without a block, an Enumerator.
        "MAX = [1, 2].map",
        "MAX = [1, 2].first(*compute)",
        "MAX = [1, 2].map { |x| break x }",
        "MAX = 1 > 2",
        "MAX = compute ? 1 : 'x'",
        "MAX = compute || 3",
        "MAX = (compute; 3)",
        "MAX = 16 * 4\nMAX = 'x' * 4",
        "x = 3\nx = 'a' if compute\nMAX = x",
        // Constants assigned in a circle.
        "MAX = MIN + 1\nMIN = MAX - 1",
        "MAX = MAX * 2",
      ]
    ) {
      const menu = (await at(value)).complete();
      assertEquals(menu.labels, menu.mruby, value);
      assert(menu.has("nil?"), value);
      for (const name of ["new", "superclass", "constants"]) {
        assertFalse(menu.has(name), value);
      }
    }
  });

  it("trusts the project's own version of a core method over mruby's", async () => {
    const reopened = (doc: string, value: string) =>
      at(`class Array\n  ${doc}\n  def join sep\n  end\nend\n${value}`);
    const silent = (await reopened("# Joins.", "MAX = [1].join(1)")).complete();
    assertEquals(silent.labels, silent.mruby);
    const typed = (await reopened("# @return [Array]", "MAX = [1].join(1)"))
      .complete();
    assert(typed.has("each_slice"));
    assertFalse(typed.has("upcase"));
    const kernel = (await at("def format a\nend\nMAX = format(1)")).complete();
    assertEquals(kernel.labels, kernel.mruby);
  });

  it("types the constant while the call after it is typed", async () => {
    const s = await at("WIDTH = 16 * 4", "WIDTH‸");
    s.type(".cla", (s, line) => {
      if (line.includes(".")) assert(s.complete().has("clamp"), line);
    });
    assertEquals(s.complete().top(1), ["clamp"]);
  });

  it("answers at once for a long chain of constants", async () => {
    const chain = Array.from(
      { length: 40 },
      (_, i) => `C${i} = C${i + 1} || C${i + 1}`,
    );
    const menu = (await at(`${chain.join("\n")}\nC40 = 3\nMAX = C0`))
      .complete();
    assert(menu.has("clamp"));
  });
});

describe("completion on a namespace opened as `Game::Tools`", () => {
  const at = (line: string, extra = "") =>
    given({
      "app/game.rb": `
        module Game
          LIMIT = 3
        end

        module Game::Tools
          SIZE = 2

          def self.hammer
          end

          def saw
          end
        end

        class Game::Enemy
          def self.spawn
          end

          def bite
          end
        end

        module Game::Tools::Deep
          def self.dig
          end
        end

        module Outer
          module Inner
          end

          module Inner::Kit
            def self.open
            end
          end

          class Inner::Box
          end
        end
        ${extra}
      `,
      "app/main.rb": `def tick args\n  ${line}\nend\n`,
    });

  it("completes the module as a module, however deep or aliased", async () => {
    const lines: Record<string, string> = {
      "Game::Tools.‸": "hammer",
      "::Game::Tools.‸": "hammer",
      "Game::Tools::Deep.‸": "dig",
      "Outer::Inner::Kit.‸": "open",
      "Kit.‸": "hammer",
    };
    for (const [line, own] of Object.entries(lines)) {
      const menu = (await at(line, "Kit = Game::Tools")).complete();
      assertEquals(menu.top(1), [own], line);
      assert(menu.has("module_function"), line);
      assert(menu.has("constants"), line);
      for (const name of ["new", "allocate", "superclass", "saw"]) {
        assertFalse(menu.has(name), `${line} ${name}`);
      }
      onlyMembers(menu, line);
    }
  });

  it("completes `self.` in its class methods as a module", async () => {
    const s = await given(`
      module Game
      end

      module Game::Tools
        def self.hammer
          self.‸
        end
      end
    `);
    const menu = s.complete();
    assert(menu.has("module_function"));
    assertFalse(menu.has("new"));
  });

  it("completes the class as a class, with and without a body", async () => {
    const menu = (await at("Game::Enemy.‸")).complete();
    assertEquals(menu.top(2), ["spawn", "new"]);
    assert(menu.has("superclass"));
    assertFalse(menu.has("module_function"));
    assertFalse(menu.has("bite"));
    const box = (await at("Outer::Inner::Box.‸")).complete();
    assertEquals(box.top(1), ["new"]);
    const made = (await at("Game::Enemy.new.‸")).complete();
    assertEquals(made.top(1), ["bite"]);
  });

  it("lists both after `Game::`, by their own name and kind", async () => {
    const menu = (await at("Game::‸")).complete();
    assertEquals(menu.labels.sort(), ["Enemy", "LIMIT", "Tools"]);
    assertEquals(menu.item("Tools")?.kind, Kind.Module);
    assertEquals(menu.item("Enemy")?.kind, Kind.Class);
    assertEquals((await at("Game::Tools::‸")).complete().labels.sort(), [
      "Deep",
      "SIZE",
      "hammer",
    ]);
  });

  it("offers them bare as it does any nested class or module", async () => {
    const menu = (await at("‸")).complete();
    assertEquals(menu.item("Tools")?.kind, Kind.Module);
    assertEquals(menu.item("Enemy")?.kind, Kind.Class);
    assertEquals(menu.labels.filter((l) => l.includes("::")), []);
    noDuplicates(menu, "a bare name");
  });

  it("knows `attr_gtk` in a compact class", async () => {
    const s = await given(`
      module Game
      end

      class Game::Scene
        attr_gtk

        def render
          outputs.‸
        end
      end
    `);
    assert(s.complete().has("sprites"));
  });

  it("reads both spellings of one module as one module", async () => {
    const menu = (await at(
      "Game::Tools.‸",
      "module Game\n module Tools\n def self.wrench\n end\n end\n end",
    )).complete();
    assertEquals(menu.top(2).sort(), ["hammer", "wrench"]);
    assertFalse(menu.has("new"));
  });
});

describe("completion in code that does not parse yet", () => {
  const PLAYER = `
    class Player
      def hp
      end
    end
  `;
  const broken: Record<string, string> = {
    "the method's `end` is missing": `
      class Game
        def tick
          player = Player.new
          player.‸

        def render
        end
      end
    `,
    "a string above is unclosed": `
      def tick args
        player = Player.new
        title = "oops
        player.‸
      end
    `,
    "a later method has an open parameter list": `
      def tick args
        player = Player.new
        player.‸
        draw player
      end

      def broken(
    `,
    "an earlier method ends in a dangling dot": `
      def helper thing
        thing.

      def tick args
        player = Player.new
        player.‸
      end
    `,
    "the dot is inside an unclosed array": `
      def tick args
        player = Player.new
        stats = [player.‸
      end
    `,
    "the dot is in an `if` with no `end`": `
      def tick args
        player = Player.new
        if player.‸
      end
    `,
    "the file ends at the dot": `
      def tick args
        player = Player.new
        player.‸`,
  };
  for (const [name, main] of Object.entries(broken)) {
    it(`still completes the receiver when ${name}`, async () => {
      const s = await given({ "app/player.rb": PLAYER, "app/main.rb": main });
      assertEquals(s.complete().top(2), ["hp", "nil?"]);
      onlyMembers(s.complete(), name);
      s.type("h");
      assertEquals(s.complete().top(1), ["hp"]);
    });
  }

  it("answers a cursor beyond the text it holds without failing", async () => {
    // A completion request can outrun the edit it follows.
    const s = await given({
      "app/repl.rb": REPL,
      "app/main.rb": `
        class Game
          def tick args
            if @gizmo‸
          end
        end
      `,
    });
    s.at({ line: s.pos.line, character: s.pos.character + 5 });
    assertFalse(s.complete().has(UNRELATED));
    s.at({ line: 999, character: 0 });
    s.complete();
  });

  it("recovers when a half-typed line is deleted again", async () => {
    const s = await given({
      "app/player.rb": PLAYER,
      "app/main.rb": `
        def tick args
          player = Player.new
          ‸
        end
      `,
    });
    s.type("if player.");
    assertEquals(s.complete().top(1), ["hp"]);
    s.backspace("if player.".length);
    assert(s.complete().has("player"), "the bare list, with the local");
    s.type("player.h");
    assertEquals(s.complete().top(1), ["hp"]);
  });
});

describe("where a new name is being given", () => {
  const PROJECT = `class Door
  def open_it; end
end
def turn; end
SIZE = 3
`;
  /** The menu in a project with a class, a method and a constant. */
  const menuAt = async (code: string) =>
    (await given({ "app/main.rb": `${PROJECT}${code}\n` })).complete();

  it("no name there is can go", async () => {
    for (
      const code of [
        "def t‸\nend",
        "def go(a, ‸)\nend",
        "def go(a = 1, t‸)\nend",
        "def go(\n  a,\n  t‸\n)\nend",
        "def go a, t‸\nend",
        "def size=(t‸)\nend",
        "[1].each { |‸| }",
        "[1].each { |a, t‸| }",
        "[1].each do |t‸|\nend",
        "f = ->(t‸) { }",
        "for t‸ in [1]\nend",
        "x = :t‸",
        "go(a, :‸)",
        "[1].map(&:t‸)",
      ]
    ) assertEquals((await menuAt(code)).labels, [], code);
  });

  it("but a value can", async () => {
    for (
      const code of [
        "def go(a = ‸)\nend",
        "def go(a: ‸)\nend",
        "def go(a = [1, ‸])\nend",
        "def go() ‸ end",
        "def go; ‸; end",
        "def go(a)\n  ‸\nend",
        "def go(a) = ‸",
        "def go a\n  ‸\nend",
        "[1].each { |a| ‸ }",
        "f = ->(a) { ‸ }",
        "f = -> { ‸ }",
        "for a in ‸\nend",
        "x = true ? 1 :‸",
        "x = true ? 1 : ‸",
        "go(a: ‸)",
      ]
    ) {
      const menu = await menuAt(code);
      assertEquals([menu.has("Door"), menu.has("turn")], [true, true], code);
    }
  });

  it("a class after `class` and `<`, and a method in `send(:x)`", async () => {
    for (
      const code of ["class ‸\nend", "class Boss < ‸\nend", "module D‸\nend"]
    ) {
      const menu = await menuAt(code);
      assertEquals(
        ["Door", "turn", "puts", "if"].filter((l) => menu.has(l)),
        ["Door"],
        code,
      );
    }
    for (const code of ["send(:‸)", "method :t‸", "respond_to?(:‸)"]) {
      const menu = await menuAt(code);
      assertEquals([menu.has("turn"), menu.has("Door")], [true, false], code);
    }
  });

  it("`$` lists the globals", async () => {
    const menu = await menuAt("$score = 1\n$‸");
    assertEquals(menu.has("$score"), true);
    assertEquals(menu.item("$gtk")?.detail, "args.gtk");
    assertEquals(menu.has("turn"), false);
    assertEquals(
      menu.item("$score")?.textEdit?.range.start.character,
      0,
      "the `$` is replaced too",
    );
    assertEquals((await menuAt("$sc‸")).has("$sc"), false);
  });

  it("a local is offered from where it is written on", async () => {
    const menu = await menuAt("def go\n  a_one = 1\n  a_‸\n  a_two = 2\nend");
    assertEquals([menu.has("a_one"), menu.has("a_two")], [true, false]);
  });
});

describe("rows after a dot on the engine's own objects", () => {
  const at = async (
    body: string,
  ) => (await given({ "app/main.rb": `def tick args\n  ${body}\nend\n` }));

  it("each name once", async () => {
    for (const body of ["Geometry.‸", "args.geometry.‸", "Geometry::‸"]) {
      const { labels } = (await at(body)).complete();
      assertEquals(
        labels.filter((l, i) => labels.indexOf(l) !== i),
        [],
        body,
      );
      assertEquals(labels.includes("distance"), true, body);
    }
    const row = (await at("Geometry.‸")).complete().item("distance");
    assertStringIncludes(row!.documentation!.value, "The one a call");
  });

  it("not a name that raises there", async () => {
    for (const body of ["Geometry.‸", "args.geometry.‸", "Geometry::‸"]) {
      assertEquals((await at(body)).complete().has("anchor_rect"), false, body);
    }
  });

  it("the size of a Range that is not of numbers has no class", async () => {
    assertEquals((await at("(1..3).size.‸")).complete().has("floor"), true);
    assertEquals(
      (await at("('a'..'c').size.‸")).complete().has("floor"),
      false,
    );
  });

  it("hover names no Regexp, which the engine does not have", async () => {
    const text = (await at("x = /re/\n  x‸")).hover()!;
    assertEquals(text.includes("Type"), false);
  });
});

describe("`::` on Ruby's own constants", () => {
  const at = async (main: string) =>
    (await given({ "app/main.rb": main })).complete();

  it("lists their constants, and the functions of Math", async () => {
    const math = await at("x = Math::‸\n");
    assertEquals(math.top(2), ["PI", "E"]);
    assertEquals([math.has("sin"), math.has("puts")], [true, false]);
    assertEquals((await at("x = Math::P‸\n")).top(1), ["PI"]);
    assertEquals((await at("x = Float::‸\n")).has("INFINITY"), true);
  });

  it("not on a namespace of the project's", async () => {
    const menu = await at("module Foo\n  module Math\n  end\n  Math::‸\nend\n");
    assertEquals(menu.has("sin"), false);
  });
});
