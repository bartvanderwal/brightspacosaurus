/** Feedback of a quiz question: the explanation, its links and its pictures. Spec *Quiz feedback*. */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { dirname, join, resolve } from "@std/path";
import fc from "fast-check";
import {
  convertQuiz,
  generateQtiXml,
  parseQuizMarkdown,
} from "../src/quiz-converter.ts";
import { nativeQuizFromQti } from "../src/native-packer.ts";
import { quizTextNodes } from "../src/quiz-markdown.ts";

const EXPLANATION = "\n### Explanation\n\nBecause **this**.\n";

const QUESTIONS: Record<string, string> = {
  single: "# Q\n\n## ? One\n\n- (x) a\n- ( ) b\n",
  multiple: "# Q\n\n## ? One\n\n- [x] a\n- [ ] b\n- [x] c\n",
  open_short: "# Q\n\n## ? One\n\n= yes / yep ~5\n",
};

const qti = (markdown: string) =>
  generateQtiXml(parseQuizMarkdown(markdown), "quiz-t");

const GENERAL_CONDITION =
  /<respcondition continue="Yes">\s*<conditionvar><other \/><\/conditionvar>\s*<displayfeedback feedbacktype="Response" linkrefid="general_fb" \/>\s*<\/respcondition>\s*/;

/** Converts one quiz in a course with the given extra files; collects the warnings. */
async function convert(
  explanation: string,
  files: Record<string, string> = {},
  excluded: string[] = [],
) {
  await Deno.mkdir("build", { recursive: true });
  const root = await Deno.makeTempDir({
    dir: "build",
    prefix: "quiz-feedback-",
  });
  const sources = join(root, "lessons");
  const sourcePath = join(sources, "week-2", "quiz-1.md");
  const all = {
    "lessons/week-2/quiz-1.md":
      `${QUESTIONS.single}\n### Explanation\n\n${explanation}\n`,
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    await Deno.mkdir(dirname(join(root, path)), { recursive: true });
    await Deno.writeTextFile(join(root, path), content);
  }
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message: string) => warnings.push(message);
  try {
    const { outputPath } = await convertQuiz({
      sourcePath,
      sourcesDir: sources,
      repoRoot: root,
      outputDir: join(root, "out"),
      excluded: new Set(excluded.map((path) => resolve(root, path))),
    });
    const copied: string[] = [];
    try {
      for await (const e of Deno.readDir(join(root, "out/week-2/assets"))) {
        copied.push(e.name);
      }
    } catch { /* no pictures */ }
    return { xml: await Deno.readTextFile(outputPath), warnings, copied };
  } finally {
    console.warn = warn;
    await Deno.remove(root, { recursive: true });
  }
}

for (const [type, question] of Object.entries(QUESTIONS)) {
  Deno.test(`F1: the explanation of a ${type} question is its general feedback, referred to first`, () => {
    const xml = qti(question + EXPLANATION);
    assertStringIncludes(xml, '<itemfeedback ident="general_fb">');
    assertStringIncludes(xml, "&lt;strong&gt;this&lt;/strong&gt;");
    const first = xml.slice(xml.indexOf("</outcomes>") + "</outcomes>".length)
      .trimStart();
    assertEquals(first.search(GENERAL_CONDITION), 0);
  });

  Deno.test(`F2: scoring of a ${type} question is the same with and without an explanation`, () => {
    const plain = qti(question);
    assert(!plain.includes("displayfeedback"));
    const explained = qti(question + EXPLANATION)
      .replace(GENERAL_CONDITION, "")
      .replace(/\s*<itemfeedback ident="general_fb">.*?<\/itemfeedback>/s, "");
    assertEquals(explained, plain);
  });
}

Deno.test("F1: a sub-question has its own general feedback", () => {
  const xml = qti(
    "# Q\n\n## @ Case\n\nText.\n\n### ? One\n\n- (x) a\n- ( ) b\n\n#### Explanation\n\nFirst.\n\n### ? Two\n\n= x\n",
  );
  const items = xml.split("<item ").slice(1);
  assertEquals(items.map((item) => item.includes("general_fb")), [true, false]);
});

Deno.test("F3: a link to a lesson points at its page from the package root, with its anchor", async () => {
  const { xml, warnings } = await convert(
    "[A](../week-1/lesson-1.md#part) and [B][ref]\n\n[ref]: lesson%20two.md",
    { "lessons/week-1/lesson-1.md": "# L", "lessons/week-2/lesson two.md": "# L" },
  );
  assertStringIncludes(xml, "href=&quot;content/week-1/lesson-1.html#part&quot;");
  assertStringIncludes(xml, "href=&quot;content/week-2/lesson%20two.html&quot;");
  assertEquals(warnings, []);
});

Deno.test("F3: a link to a reader points at its PDF, without the anchor", async () => {
  const { xml, warnings } = await convert(
    "[R](../../readers/reader-git.md#intro)",
    { "readers/reader-git.md": "# R" },
  );
  assertStringIncludes(xml, "href=&quot;readers/reader-git.pdf&quot;");
  assertEquals(warnings, []);
});

Deno.test("F3: a link in the question text is converted too", async () => {
  const { xml } = await convert("x", {
    "lessons/week-2/quiz-1.md":
      "# Q\n\n## ? One\n\nSee [L](lesson.md).\n\n- (x) a\n- ( ) b\n",
    "lessons/week-2/lesson.md": "# L",
  });
  assertStringIncludes(xml, "href=&quot;content/week-2/lesson.html&quot;");
});

Deno.test("F3: a link to an unpublished file is plain text", async () => {
  const { xml, warnings } = await convert("See [the **part**](_part.md).", {
    "lessons/week-2/_part.md": "x",
  });
  assertStringIncludes(xml, "See the &lt;strong&gt;part&lt;/strong&gt;.");
  assert(!xml.includes("_part"));
  assertEquals(warnings, []);
});

Deno.test("F3: a link that is not a published page stays as written, with a warning", async () => {
  const targets = ["gone.md", "../../notes.md", "quiz-2.md", "deck.md"];
  for (const target of targets) {
    const { xml, warnings } = await convert(`[X](${target})`, {
      "notes.md": "# N",
      "lessons/week-2/quiz-2.md": QUESTIONS.single,
      "lessons/week-2/deck.md": "---\nslides: true\n---\n\n# D\n",
    });
    assertStringIncludes(xml, `href=&quot;${target}&quot;`);
    assertEquals(warnings.length, 1, target);
    assertStringIncludes(warnings[0], "quiz-1.md");
    assertStringIncludes(warnings[0], target);
  }
});

Deno.test("F3: a link to a lesson that is left out of the package (a draft) gives a warning", async () => {
  const { warnings } = await convert(
    "[L](draft.md)",
    { "lessons/week-2/draft.md": "# L" },
    ["lessons/week-2/draft.md"],
  );
  assertEquals(warnings.length, 1);
});

Deno.test("F3: links to websites stay as written, also when they end in .md", async () => {
  const { xml, warnings } = await convert(
    "[W](https://example.org/a.md) [M](mailto:a@example.org)",
  );
  assertStringIncludes(xml, "href=&quot;https://example.org/a.md&quot;");
  assertStringIncludes(xml, "href=&quot;mailto:a@example.org&quot;");
  assertEquals(warnings, []);
});

Deno.test("F4: a picture that is used only in the explanation is copied and linked", async () => {
  const { xml, copied } = await convert("![P](p.png)", {
    "lessons/week-2/p.png": "png",
  });
  assertEquals(copied.length, 1);
  assertStringIncludes(xml, `src=&quot;quiz/week-2/assets/${copied[0]}&quot;`);
});

Deno.test("F5: the native quiz file has the same feedback and links", async () => {
  const { xml } = await convert("[L](lesson.md) ![P](p.png)", {
    "lessons/week-2/lesson.md": "# L",
    "lessons/week-2/p.png": "png",
  });
  const native = nativeQuizFromQti(xml, { number: 1, resourceCode: "c-1" });
  assert(GENERAL_CONDITION.test(native.xml));
  assertStringIncludes(native.xml, '<itemfeedback ident="general_fb">');
  assertStringIncludes(native.xml, "href=&quot;content/week-2/lesson.html&quot;");
  assertEquals(native.images.length, 1);
});

Deno.test("F6: links open in a new tab, in the export and in the nodes of the preview", () => {
  const xml = qti(
    QUESTIONS.single + "\n### Explanation\n\n[W](https://e.org) [H](#here)\n",
  );
  assertStringIncludes(
    xml,
    "&lt;a href=&quot;https://e.org&quot; target=&quot;_blank&quot; rel=&quot;noopener noreferrer&quot;&gt;",
  );
  assertStringIncludes(xml, "&lt;a href=&quot;#here&quot;&gt;");
  const [link] = quizTextNodes("[L](lesson.md)").nodes;
  assertEquals(link.data, {
    hProperties: { target: "_blank", rel: ["noopener", "noreferrer"] },
  });
});

Deno.test("F3: conversion is deterministic for any lesson path", async () => {
  const name = fc.stringMatching(/^[a-z][a-z0-9 -]{0,8}[a-z0-9]$/)
    .filter((value) => !/^(quiz|reader)-/.test(value));
  await fc.assert(
    fc.asyncProperty(name, name, async (folder, file) => {
      const url = `../${encodeURIComponent(folder)}/${encodeURIComponent(file)}`;
      const files = { [`lessons/${folder}/${file}.md`]: "# L" };
      const first = await convert(`[L](${url}.md)`, files);
      const second = await convert(`[L](${url}.md)`, files);
      assertEquals(first, second);
      assertStringIncludes(
        first.xml,
        `href=&quot;content/${encodeURIComponent(folder)}/${encodeURIComponent(file)}.html&quot;`,
      );
    }),
    { numRuns: 100 },
  );
});
