// Hover, signature help, go-to-definition, references and diagnostics on the
// same line of code a user is looking at: they must agree with completion
// about what the receiver is. Cursor is `‸` (see ../testing/scenario.ts).
import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";

import { ENGINE_VERSION, given } from "../testing/scenario.ts";

const GIZMO = `
  class Gizmo
    # Spins the gizmo.
    # @param speed [Integer] turns per tick
    def spin speed, direction = 1
    end
  end

  class Widget
    # Spins the widget.
    def spin
    end
  end
`;

// A top-level `tick` holding its state in an ivar: the usual shape of a small
// DragonRuby game's main.rb.
const tick = (body: string) => ({
  "app/gizmo.rb": GIZMO,
  "app/main.rb": `def tick args\n  @gizmo ||= Gizmo.new\n  ${body}\nend\n`,
});

describe("one receiver, every feature", () => {
  const places: Record<string, (call: string) => string> = {
    "at the top of the method": (call) => call,
    "inside an `if`": (call) => `if @gizmo.nil?\n    ${call}\n  end`,
    "inside a block": (call) =>
      `args.state.items.each do |item|\n    ${call}\n  end`,
    "inside an `if` not closed yet": (call) =>
      `if args.state.ready\n    ${call}`,
  };
  for (const [name, wrap] of Object.entries(places)) {
    it(`knows \`@gizmo\` is a Gizmo ${name}`, async () => {
      const hovering = await given(tick(wrap("@gizmo.sp‸in(3, 1)")));
      const hover = hovering.hover();
      assert(hover?.includes("Gizmo#spin"), String(hover));
      assert(hover?.includes("turns per tick"), String(hover));
      assert(!hover?.includes("Widget"), "not the other class's spin");
      assertEquals(hovering.definition(), ["app/gizmo.rb:4"]);
      assertEquals(hovering.complete().top(1), ["spin"]);

      const calling = await given(tick(wrap("@gizmo.spin(3, ‸)")));
      const help = calling.signature();
      assert(help?.label.includes("spin(speed"), String(help?.label));
      assertEquals(help?.parameter, "direction = 1");
    });
  }

  it("lists both classes for a receiver it cannot type, without choosing", async () => {
    const s = await given({
      "app/gizmo.rb": GIZMO,
      "app/main.rb": `
        def draw thing
          thing.sp‸in
        end
      `,
    });
    assertEquals(s.definition().sort(), ["app/gizmo.rb:10", "app/gizmo.rb:4"]);
    const hover = s.hover() ?? "";
    assert(hover.includes("Gizmo") && hover.includes("Widget"), hover);
  });

  it("finds a method's uses across files from its definition", async () => {
    const s = await given({
      "app/gizmo.rb": `
        class Gizmo
          def sp‸in_up
          end
        end
      `,
      "app/main.rb": `
        def tick args
          @gizmo ||= Gizmo.new
          @gizmo.spin_up if @gizmo.respond_to?(:spin_up)
        end
      `,
    });
    assert(s.references().includes("app/main.rb:3"), s.references().join());
  });
});

describe("a constant holding an object, every feature", () => {
  it("knows `HERO = Gizmo.new` is a Gizmo", async () => {
    const at = (call: string) =>
      given({
        "app/gizmo.rb": GIZMO,
        "app/main.rb": `HERO = Gizmo.new\ndef tick args\n  HERO.${call}\nend\n`,
      });
    const hovering = await at("sp‸in(3)");
    assert(hovering.hover()?.includes("Gizmo#spin"), `${hovering.hover()}`);
    assertEquals(hovering.definition(), ["app/gizmo.rb:4"]);
    const help = (await at("spin(‸)")).signature();
    assert(help?.label.includes("spin(speed"), `${help?.label}`);
  });
});

describe("an alias of an engine receiver, every feature", () => {
  const spellings: Record<string, Record<string, string>> = {
    "a local": {
      "app/main.rb": "def tick args\n  geo = Geometry\n  geo.CALL\nend\n",
    },
    "a local of a local, inside a block": {
      "app/main.rb": "def tick args\n  g = Geometry\n  geo = g\n" +
        "  3.times do\n    geo.CALL\n  end\nend\n",
    },
    "a constant from another file": {
      "app/names.rb": "Geo = Geometry\n",
      "app/main.rb": "def tick args\n  Geo.CALL\nend\n",
    },
  };
  for (const [name, files] of Object.entries(spellings)) {
    it(`reads ${name} as the engine module it holds`, async () => {
      const at = (call: string) =>
        given({
          ...files,
          "app/main.rb": files["app/main.rb"].replace("CALL", call),
        });
      const hover = (await at("dis‸tance(1, 2)")).hover();
      assert(hover?.includes("**Geometry.distance** — DragonRuby"), `${hover}`);
      const help = (await at("distance(1, ‸)")).signature();
      assert(help?.label.endsWith(".distance(point_one, point_two)"));
      assertEquals(help?.parameter, "point_two");
      assertEquals((await at("dis‸")).complete().top(1), ["distance"]);
    });
  }

  it("hovers `outputs = args.outputs` members as the engine's", async () => {
    const s = await given(`
      def tick args
        outputs = args.outputs
        outputs.so‸lids << { x: 1 }
      end
    `);
    const hover = s.hover();
    assert(hover?.includes("**args.outputs.solids** — DragonRuby"), `${hover}`);
    assert(s.complete().has("solids"));
  });

  it("does not follow a name that no longer holds the engine", async () => {
    for (
      const body of [
        "geo = Geometry\n  geo = 3\n  geo.CALL",
        "geo = Geometry\n  [1].each { |geo| geo.CALL }",
        "geo.CALL\n  geo = Geometry",
      ]
    ) {
      const at = (call: string) =>
        given(`def tick args\n  ${body.replace("CALL", call)}\nend\n`);
      const hover = (await at("dis‸tance(1, 2)")).hover();
      assertEquals(hover, null, body);
      assertEquals((await at("distance(‸)")).signature(), null, body);
      assertEquals((await at("dis‸")).complete().has("distance"), false, body);
    }
  });

  it("survives constants assigned in a circle", async () => {
    const s = await given(`
      A = B.outputs
      B = A.outputs
      C = D
      D = C
      A.so‸lids
      C.solids
    `);
    assertEquals(s.hover(), null);
    s.at({ line: 5, character: 2 });
    assert(s.complete().has("nil?"));
  });
});

describe("a namespace opened as `Game::Tools`, every feature", () => {
  const files = (line: string) => ({
    "app/game.rb": `
      module Game
      end

      # Things to hit with.
      module Game::Tools
        # Hits it.
        # @param force [Integer]
        def self.hammer force
        end
      end

      # It bites.
      class Game::Enemy
        def bite
        end
      end

      class Tools
      end
    `,
    "app/main.rb": `def tick args\n  ${line}\nend\n`,
  });

  it("names it in full and shows its comment on hover", async () => {
    const tools = (await given(files("Game::To‸ols.hammer(1)"))).hover();
    assert(tools?.includes("**Game::Tools**"), String(tools));
    assert(tools?.includes("Things to hit with."), String(tools));
    const enemy = (await given(files("Game::En‸emy.new"))).hover();
    assert(enemy?.includes("**Game::Enemy**"), String(enemy));
    assert(enemy?.includes("It bites."), String(enemy));
  });

  it("names it in full on hover where it is opened", async () => {
    const s = await given(`
      module Game
      end

      # Things to hit with.
      module Game::To‸ols
      end

      class Tools
      end
    `);
    const hover = s.hover();
    assert(hover?.includes("**Game::Tools**"), String(hover));
    assert(hover?.includes("Things to hit with."), String(hover));
    assertEquals(s.definition(), ["app/main.rb:5"]);
  });

  it("agrees with completion on its methods", async () => {
    const s = await given(files("Game::Tools.ham‸mer(1)"));
    assert(s.hover()?.includes("Game::Tools.hammer"), String(s.hover()));
    assertEquals(s.definition(), ["app/game.rb:8"]);
    const help = (await given(files("Game::Tools.hammer(‸)"))).signature();
    assert(help?.label.includes("hammer(force"), String(help?.label));
    const path = await given(files("Game::To‸ols.hammer(1)"));
    assertEquals(path.definition(), ["app/game.rb:5"]);
  });

  it("does not answer for a method it does not have", async () => {
    // `bite` is Enemy's. Nothing named that is reachable on the module.
    const s = await given(files("Game::Tools.bi‸te"));
    assertEquals(s.hover(), null);
    assertEquals(s.definition(), []);
  });

  it("publishes nothing for it, right or half typed", async () => {
    for (
      const line of [
        "Game::Tools.hammer(1)‸",
        "Game::Tools.constants‸",
        "Game::Enemy.new.bite‸",
      ]
    ) {
      assertEquals((await given(files(line))).diagnostics(), [], line);
    }
  });
});

describe("a computed constant, every feature", () => {
  it("knows the class a documented call returns", async () => {
    const at = (call: string) =>
      given({
        "app/gizmo.rb": GIZMO +
          "\n  # @return [Gizmo]\n  def make_gizmo\n  end\n",
        "app/main.rb":
          `HERO = make_gizmo\ndef tick args\n  HERO.${call}\nend\n`,
      });
    const hovering = await at("sp‸in(3)");
    assert(hovering.hover()?.includes("Gizmo#spin"), String(hovering.hover()));
    assertEquals(hovering.definition(), ["app/gizmo.rb:4"]);
    const help = (await at("spin(‸)")).signature();
    assert(help?.label.includes("spin(speed"), String(help?.label));
    assertEquals(hovering.diagnostics(), []);
  });
});

describe("engine calls as the user reads them", () => {
  it("accepts every method completion offers on an engine module", async () => {
    const s = await given(`
      def tick args
        Geometry.‸
      end
    `);
    const labels = s.complete().labels;
    for (const name of ["constants", "respond_to?", "module_function"]) {
      assert(labels.includes(name), name);
    }
    const calls = labels.map((l) => `  Geometry.${l}`).join("\n");
    const all = await given(`def tick args\n${calls}\n  ‸\nend\n`);
    assertEquals(
      all.diagnostics().filter((m) => m.includes("not a method")),
      [],
    );
  });

  it("still reports a typo of a module's method, and a class's `new`", async () => {
    const s = await given(`
      def tick args
        Geometry.constnats
        Geometry.new
        Geometry.superclass
        Geometry.distnace(1, 2)
        ‸
      end
    `);
    const unknown = s.diagnostics().filter((m) => m.includes("not a method"));
    assertEquals(
      unknown.map((m) => m.match(/`(\w+)`/)?.[1]),
      ["constnats", "new", "superclass", "distnace"],
    );
  });

  it("shows the signature while the arguments are typed", async () => {
    const s = await given(`
      def tick args
        Geometry.distance(‸
      end
    `);
    assertEquals(
      s.signature()?.label,
      "Geometry.distance(point_one, point_two)",
    );
    assertEquals(s.signature()?.parameter, "point_one");
    s.type("a, ");
    assertEquals(s.signature()?.parameter, "point_two");
  });

  it("warns about a wrong argument count and an unknown method, naming the engine", async () => {
    const s = await given(`
      def tick args
        Geometry.distance(1)
        Geometry.teleport(1)
        ‸
      end
    `);
    const messages = s.diagnostics();
    assertEquals(messages.length, 2, messages.join("; "));
    assert(messages[0].includes("expects 2"), messages[0]);
    assert(messages[0].includes("got 1"), messages[0]);
    assert(messages[1].includes("`teleport` is not a method on Geometry"));
    assert(messages[1].includes(`DragonRuby ${ENGINE_VERSION}`), messages[1]);
  });

  it("does not warn about a finished engine call, or a dot with no name yet", async () => {
    const s = await given(`
      def tick args
        Geometry.distance({ x: 1, y: 2 }, { x: 3, y: 4 })
        ‸
      end
    `);
    assertEquals(s.diagnostics(), []);
    s.type("Geometry.");
    assertEquals(s.diagnostics().filter((m) => m.includes("Geometry")), []);
    s.type("distance");
    assertEquals(s.diagnostics().filter((m) => m.includes("not a method")), []);
  });

  // Each key of `Geometry.distance` published "`d` is not a method on
  // Geometry", "`di` is not…" until the name was complete: a warning that
  // flickered under the word being typed.
  it(
    "does not call the start of an engine method's name unknown",
    async () => {
      const s = await given(`
        def tick args
          Geometry.‸
        end
      `);
      s.type("dist", (s, line) => {
        const unknown = s.diagnostics().filter((m) =>
          m.includes("not a method")
        );
        assertEquals(unknown, [], line);
      });
    },
  );

  it("reports an unknown engine method as soon as its name is left", async () => {
    for (const next of ["(", " ", "\n", "\n  x = 1"]) {
      const s = await given(`
        def tick args
          Geometry.‸
        end
      `);
      s.type("dist");
      assertEquals(s.diagnostics().filter((m) => m.includes("`dist`")), []);
      s.type(next);
      assertEquals(
        s.diagnostics().filter((m) => m.includes("`dist` is not a method"))
          .length,
        1,
        JSON.stringify(next),
      );
    }
  });

  it("still reports another unknown name while one is typed", async () => {
    const s = await given(`
      def tick args
        Geometry.teleport(1)
        Geometry.‸
      end
    `);
    s.type("di");
    const unknown = s.diagnostics().filter((m) => m.includes("not a method"));
    assertEquals(unknown.length, 1);
    assert(unknown[0].includes("`teleport`"));
  });

  it("says nothing about engine calls with no engine installed", async () => {
    const s = await given(
      `
      def tick args
        Geometry.teleport(1)
        ‸
      end
    `,
      { engine: false },
    );
    assertEquals(s.diagnostics(), []);
    assertEquals(s.signature(), null);
  });
});
