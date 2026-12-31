/**
 * Command-line interface for Brightspacosaurus.
 *
 * Provides the `init`, `lint`, `build`, `pack` and `preview` commands used to convert
 * Markdown course material into Brightspace-ready build output and packages.
 *
 * @module
 */

import {
  formatLintDiagnostic,
  formatLintScope,
  lintCourse,
  shouldColorLint,
} from "./course-linter.ts";
import {
  basename,
  DELIMITER,
  dirname,
  extname,
  fromFileUrl,
  isAbsolute,
  join,
  relative,
  resolve,
} from "@std/path";
import { scanSources } from "./source-scanner.ts";
import { copyDownloadableFiles } from "./downloadable-files.ts";
import { convertMarkdown } from "./markdown-converter.ts";
import { convertQuiz } from "./quiz-converter.ts";
import {
  deriveQuizIdent,
  extractAssessmentTitle,
} from "./quiz-converter.ts";
import {
  convertReaderToPdf,
  coverDatesHeader,
  coverImageHeader,
  deriveReaderPdfMetadata,
  gitLastCommitDate,
  materializeHiddenOverviews,
  pandocAvailable,
} from "./reader-pdf-converter.ts";
import { withoutOverviewSections } from "./menu-overview.ts";
import { loadPackageVersion, materializeAsset } from "./assets.ts";
import { computeContentHash, withContentHash } from "./content-version.ts";
import {
  buildFeatureChapter,
  numberHeadings,
  loadFeaturePages,
  splitManualTitleBlock,
} from "./manual-source.ts";
import { writeTeacherDashboard } from "./teacher-dashboard.ts";
import { PREVIEW_GENERATED_DIR, PREVIEW_STYLESHEET, writePreviewStylesheet } from "./preview-styles.ts";
import {
  buildDocusaurusSidebars,
  buildManifest,
  buildNavigationModel,
  buildTimeFromEnv,
  deriveReaderMenuTitle,
  implicitOrderProblems,
  sortManifestEntriesForNavigation,
} from "./manifest-builder.ts";
import { pack } from "./packer.ts";
import { runInit } from "./init.ts";
import { nativePackageName, packNative } from "./native-packer.ts";
import { publishPackages } from "./publisher.ts";
import { planMenu } from "./menu-plan.ts";
import type { MenuPlan } from "./menu-plan.ts";
import type { ManifestEntry, ResolvedConfig } from "./types.ts";
import {
  EXAMPLE_CONFIG,
  findConfigFile,
  checkBsoVersion,
  loadConfig,
  resolveConfig,
  resolveFromCliOnly,
} from "./config-loader.ts";

/**
 * Decodes HTML entities back to plain text.
 * Needed because titles are extracted from generated HTML (where rehype has
 * already escaped correctly). Without decoding, escapeXml() in the ManifestBuilder
 * would double-escape the entities (e.g. &amp; → &amp;amp;).
 */
export function decodeHtmlEntities(text: string): string {
  return text
    // Numeric entities first: hex (&#x26;) and decimal (&#38;)
    .replace(
      /&#x([0-9a-f]+);/gi,
      (_m, hex) => String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    // Named entities next. &amp; last so we don't get a double decode
    // (e.g. &amp;lt; → &lt; and not → <).
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const USAGE_BODY = `Usage: brightspacosaurus <command> [options]

Commands:
  init      Create a new course with a default config and the bundled demo
  build     Generate Brightspace HTML, QTI quizzes, PDFs and assets
  pack      Package the build directory into a .imscc archive (--format brightspace: native package)
  preview   Start the Docusaurus dev server (requires docusaurusDir in config)
  lint      Check BSO-specific Markdown, includes, diagrams and quiz answers

Options:
  --yes, -y         init only: skip confirmation (never overwrite existing files)
  --config <path>    Path to the configuration file (default: brightspacosaurus.config.json in cwd)
  --sources <dir>    Source directory for lesson and quiz Markdown (overrides config.sourcesDir)
  --output <path>    Build directory that also receives the .imscc (overrides config.outputDir)
  --readers-only     Generate reader and instructor PDFs only (skip HTML/QTI conversion)
  --skip-readers     Skip all PDF generation with pandoc (readers, instructor and user manual);
                     pre-built PDFs are still copied. Faster local builds and tests
  --skip-slides      Do not render the configured slides into the build (Marp needs npm)
  --format <name>    pack only: imscc (default) or brightspace (native Brightspace package, experimental)
  --version, -v      Show version number
  --help, -h         Show this help
`;

/** Builds the full usage text with a version header line. */
export function buildUsage(version: string): string {
  const header =
    `Brightspacosaurus v${version} — Markdown course material → Brightspace Common Cartridge (.imscc)\n\n`;
  return header + USAGE_BODY;
}

/** Prints usage to the given channel ("stdout" for help, "stderr" for errors). */
function printUsage(
  version: string,
  channel: "stdout" | "stderr" = "stderr",
): void {
  const text = buildUsage(version);
  if (channel === "stdout") {
    console.log(text);
  } else {
    console.error(text);
  }
}

/** Subcommands the CLI accepts as first argument. */
const COMMANDS = ["init", "build", "pack", "preview", "lint"];

/**
 * Returns the error text for an unknown subcommand, or null when the first
 * argument is a known command, an option or absent.
 */
export function unknownCommandMessage(args: string[]): string | null {
  const command = args[0];
  if (command === undefined || command.startsWith("-")) return null;
  if (COMMANDS.includes(command)) return null;
  if (command === "prepare") {
    return "Command 'prepare' was renamed to 'build' in BSO 0.23.0.\nUse 'bso build' or 'deno task build' instead.";
  }
  return `Unknown command '${command}'.\nRun 'bso --help' for available commands.`;
}

/** Parses Brightspacosaurus CLI arguments for the supported subcommands. */
export function parseArgs(
  args: string[],
): {
  command: string;
  sources: string;
  readersOnly: boolean;
  skipReaders: boolean;
  skipSlides: boolean;
  output: string;
  config: string;
  /** `pack --format`: `imscc` (default) or `brightspace` (native package, experimental). */
  format: string;
} | null {
  if (args.length === 0) return null;

  const command = args[0];
  if (!COMMANDS.includes(command)) {
    return null;
  }

  let sources = "";
  let readersOnly = false;
  let skipReaders = false;
  let skipSlides = false;
  let output = "";
  let config = "";
  let format = "";

  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--sources" && i + 1 < args.length) {
      sources = args[++i];
    } else if (args[i] === "--readers-only") {
      readersOnly = true;
    } else if (args[i] === "--skip-readers") {
      skipReaders = true;
    } else if (args[i] === "--skip-slides") {
      skipSlides = true;
    } else if (args[i] === "--name" && i + 1 < args.length) {
      output = args[++i]; // backwards compat
    } else if (args[i] === "--output" && i + 1 < args.length) {
      output = args[++i];
    } else if (args[i] === "--config" && i + 1 < args.length) {
      config = args[++i];
    } else if (args[i] === "--format" && i + 1 < args.length) {
      format = args[++i];
    }
  }

  return { command, sources, readersOnly, skipReaders, skipSlides, output, config, format };
}

/**
 * URL of the Voortgangsverkenner relative to the teacher page's HTML, or null
 * when `teacherDashboard` is not configured.
 */
function teacherDashboardSrc(config: ResolvedConfig, teacherPagePath: string): string | null {
  if (!config.teacherDashboard) return null;
  const pageDir = dirname(relative(config.sourcesDir, teacherPagePath));
  return relative(pageDir, join("docenten", "voortgangsverkenner.html")).split(/[\\/]/).join("/");
}

/**
 * The plan of the menu of the course: which files are in it and in which order
 * (Software Guidebook, *Menu order*). A listed file that does not exist, or a
 * file listed twice, stops the build.
 */
async function planCourseMenu(
  config: ResolvedConfig,
  files: string[],
): Promise<MenuPlan> {
  const plan = await planMenu({
    sourcesDir: config.sourcesDir,
    files,
    overviewHeadings: config.menu.overviewHeadings,
    alwaysIncluded: config.teacherPage ? [config.teacherPage.path] : [],
  });
  const errors = plan.issues.filter((issue) => issue.severity === "error");
  if (errors.length) {
    throw Object.assign(
      new Error(
        `The menu of the course is not valid:\n${
          errors.map((issue) =>
            `  ${relative(config.repoRoot, issue.file)}:${issue.line}: ${issue.message}`
          ).join("\n")
        }`,
      ),
      { exitCode: 3 },
    );
  }
  return plan;
}

/** Options for `runBuild` that do not come from the configuration file. */
export interface BuildOptions {
  /** Skip all PDF generation with pandoc; pre-built PDFs are still copied. */
  skipReaders?: boolean;
  /** Do not render the configured slides into the content folder. */
  skipSlides?: boolean;
}

export async function runBuild(
  config: ResolvedConfig,
  readersOnly: boolean,
  options: BuildOptions = {},
): Promise<void> {
  const skipReaders = options.skipReaders ?? false;
  const skipSlides = options.skipSlides ?? false;
  const packageVersion = await loadPackageVersion();
  const repoRoot = config.repoRoot;
  const buildDir = config.outputDir;
  const contentOutputDir = join(buildDir, "content");
  const quizOutputDir = join(buildDir, "quiz");
  const readersOutputDir = join(buildDir, "readers");

  if (!readersOnly) {
    await Deno.remove(contentOutputDir, { recursive: true }).catch(() =>
      undefined
    );
    await Deno.remove(quizOutputDir, { recursive: true }).catch(() =>
      undefined
    );
    await Deno.remove(join(buildDir, "imsmanifest.xml")).catch(() => undefined);
    await Deno.remove(join(buildDir, "navigation.json")).catch(() => undefined);
    await Deno.remove(join(buildDir, "docusaurus-sidebars.json")).catch(() =>
      undefined
    );
  }
  await Deno.remove(readersOutputDir, { recursive: true }).catch(() =>
    undefined
  );

  console.log(
    `Scanning source directory: ${
      relative(repoRoot, config.sourcesDir) || config.sourcesDir
    }`,
  );
  const scanResult = await scanSources({
    sourcesDir: config.sourcesDir,
    repoRoot,
  });
  // Files that are not in the menu (draft, or not in the overview of their module) are not built.
  const menuPlan = await planCourseMenu(config, [
    ...scanResult.markdownFiles,
    ...scanResult.quizFiles,
  ]);
  const hiddenOverviewSources: Record<string, string> = {};
  if (!skipReaders && !config.menu.overviewVisible) {
    for (const lead of menuPlan.leads) {
      hiddenOverviewSources[lead] = withoutOverviewSections(
        await Deno.readTextFile(lead),
        config.menu.overviewHeadings,
      );
    }
  }
  if (menuPlan.excluded.size) {
    const names = [...menuPlan.excluded].sort().map((file) =>
      relative(config.sourcesDir, file)
    );
    console.log(
      `Left out of the menu and the package (draft or not in an overview): ${
        names.join(", ")
      }`,
    );
    scanResult.markdownFiles = scanResult.markdownFiles.filter((file) =>
      !menuPlan.excluded.has(file)
    );
    scanResult.quizFiles = scanResult.quizFiles.filter((file) =>
      !menuPlan.excluded.has(file)
    );
  }

  // Reader scan from config.readersDir (null → skip without notice)
  let readerFiles: string[] = [];
  let pdfFiles: string[] = [];
  if (config.readersDir) {
    try {
      await Deno.stat(config.readersDir);
      console.log(
        `Scanning readers directory: ${relative(repoRoot, config.readersDir)}`,
      );
      const readersScan = await scanSources({
        sourcesDir: config.readersDir,
        repoRoot,
      });
      readerFiles = readersScan.readerFiles;
      pdfFiles = readersScan.pdfFiles;
    } catch {
      // Readers directory does not exist — no readers
    }
  }

  console.log(
    `Found: ${scanResult.markdownFiles.length} lesson files, ${scanResult.quizFiles.length} quiz files, ${readerFiles.length} reader files`,
  );

  if (!readersOnly) {
    // Phase 1: Convert lesson Markdown to HTML
    // Keep quiz-only courses packable even when no lesson creates this directory.
    await Deno.mkdir(contentOutputDir, { recursive: true });
    const teacherPage = config.teacherPage;
    if (
      teacherPage?.explicit &&
      !scanResult.markdownFiles.includes(teacherPage.path)
    ) {
      const err = new Error(
        `Teacher page not found: ${
          relative(repoRoot, teacherPage.path)
        }. Create it or correct 'teacherPage' in brightspacosaurus.config.json.`,
      );
      (err as Error & { exitCode: number }).exitCode = 3;
      throw err;
    }
    for (const mdFile of scanResult.markdownFiles) {
      const result = await convertMarkdown({
        sourcePath: mdFile,
        outputDir: contentOutputDir,
        repoRoot,
        baseDir: config.sourcesDir,
        version: config.version,
        packageVersion,
        customCssPath: config.customCss ?? undefined,
        diagrams: config.diagrams,
        flashcards: config.flashcards,
        admonitions: config.admonitions,
        learningObjectives: config.learningObjectives,
        hiddenOverviewHeadings:
          !config.menu.overviewVisible && menuPlan.leads.has(resolve(mdFile))
            ? config.menu.overviewHeadings
            : undefined,
        deckLinks: config.slides !== undefined,
        teacherPageVersions: mdFile === teacherPage?.path
          ? {
            courseName: config.courseName,
            courseVersion: config.version,
            bsoVersion: packageVersion,
          }
          : undefined,
        teacherDashboardSrc: mdFile === teacherPage?.path
          ? teacherDashboardSrc(config, mdFile)
          : undefined,
      });
      const relPath = relative(contentOutputDir, result.outputPath);
      console.log(`  ✓ ${relPath}`);
    }

    // Phase 2: Convert quiz Markdown to QTI XML
    for (const quizFile of scanResult.quizFiles) {
      const result = await convertQuiz({
        sourcePath: quizFile,
        outputDir: quizOutputDir,
        repoRoot,
        sourcesDir: config.sourcesDir,
        maxAttempts: config.quiz.maxAttempts,
        shuffleAnswers: config.quiz.shuffleAnswers,
        diagrams: config.diagrams,
        excluded: menuPlan.excluded,
        locale: config.quiz.locale,
        assignmentPrefix: config.quiz.assignmentPrefix,
        questionPrefix: config.quiz.questionPrefix,
        subquestionPrefix: config.quiz.subquestionPrefix,
      });
      const relPath = relative(quizOutputDir, result.outputPath);
      console.log(`  ✓ quiz/${relPath}`);
    }

    // Phase 2b: Teacher Dashboard (Voortgangsverkenner) if configured
    if (config.teacherDashboard) {
      await writeTeacherDashboard(join(contentOutputDir, "docenten"), config.teacherDashboard);
      console.log(`  ✓ content/docenten/voortgangsverkenner.html`);
    }
  }

  // Phase 2b: Render the configured Marp slides as one topic per lesson
  if (!readersOnly && config.slides && !skipSlides) {
    const { exportSlidesToContent } = await import("./slides-preview.ts");
    const exported = await exportSlidesToContent(
      config.slides,
      repoRoot,
      relative(repoRoot, config.sourcesDir) || ".",
      join(dirname(buildDir), "preview-static"),
      contentOutputDir,
      undefined,
      config.diagrams,
    );
    for (const href of exported) console.log(`  ✓ content/${href}`);
  }

  // Phase 3: Convert reader Markdown to PDF via pandoc
  if (skipReaders && readerFiles.length > 0) {
    console.log(`Skipping ${readerFiles.length} reader PDF(s) (--skip-readers).`);
  } else if (readerFiles.length > 0) {
    if (!pandocAvailable()) {
      console.warn(
        "⚠ pandoc not found — reader PDF conversion skipped. Install pandoc: https://pandoc.org/installing.html",
      );
    } else {
      console.log(`Converting ${readerFiles.length} reader(s) to PDF...`);
      let succeeded = 0;
      let failed = 0;
      const failedFiles: string[] = [];

      for (const readerFile of readerFiles) {
        try {
          const result = await convertReaderToPdf({
            sourcePath: readerFile,
            outputDir: readersOutputDir,
            repoRoot,
            courseName: config.courseName,
            courseVersion: config.version,
            coverLogoPath: config.readerCoverLogo ?? undefined,
            locale: config.diagrams.locale,
            chapterNewPage: config.readerChapterNewPage ?? true,
            krokiUrl: config.diagrams.krokiUrl,
            failOnError: config.diagrams.failOnError,
            hiddenOverviewSources,
          });
          console.log(`  ✓ readers/${result.filename}`);
          succeeded++;
        } catch (e) {
          failed++;
          const relPath = relative(repoRoot, readerFile);
          failedFiles.push(relPath);
          console.error(`  ✗ ${relPath}: ${(e as Error).message}`);
        }
      }

      // Summary
      console.log(
        `Readers: ${succeeded} of ${readerFiles.length} converted${
          failed > 0 ? `, ${failed} failed` : ""
        }`,
      );

      if (failed > 0) {
        const error = new Error(
          `Reader PDF conversion failed for: ${failedFiles.join(", ")}`,
        ) as Error & { exitCode?: number };
        error.exitCode = 3;
        throw error;
      }
    }
  }

  // Phase 3b: Copy pre-generated PDFs directly (no pandoc needed)
  if (pdfFiles.length > 0) {
    await Deno.mkdir(readersOutputDir, { recursive: true });
    for (const pdfFile of pdfFiles) {
      const filename = basename(pdfFile);
      const destPath = join(readersOutputDir, filename);
      await Deno.copyFile(pdfFile, destPath);
      console.log(`  ✓ readers/${filename} (pre-built)`);
    }
  }

  // Phase 4: Generate instructor manual as a combined PDF (null → skip without notice)
  if (config.teacherManual && !skipReaders && pandocAvailable()) {
    const dhConfig = config.teacherManual;
    const teacherOutputDir = dhConfig.outputDir;
    await Deno.remove(teacherOutputDir, { recursive: true }).catch(() =>
      undefined
    );

    // Check that all source files exist
    const existingFiles: string[] = [];
    for (const f of dhConfig.inputFiles) {
      try {
        await Deno.stat(f);
        existingFiles.push(f);
      } catch {
        console.warn(`  ⚠ Instructor file not found: ${relative(repoRoot, f)}`);
      }
    }

    if (existingFiles.length > 0) {
      await Deno.mkdir(teacherOutputDir, { recursive: true });
      const outputFile = join(teacherOutputDir, dhConfig.outputName);
      const today = new Date().toISOString().slice(0, 10);
      // Resource path: directory of the first source file
      const resourcePath = dirname(existingFiles[0]);

      console.log(
        `Generating instructor manual PDF (${existingFiles.length} source files)...`,
      );
      // Materialize BSO assets to temporary files (works locally and from JSR)
      const headerPath = await materializeAsset("reader-header.tex");
      const includeFilterPath = await materializeAsset("include-filter.lua");

      const temporaryInputs: string[] = [];
      const aliases: Record<string, string> = {};
      let overviewMap: string | undefined;
      let pandocOutput: Deno.CommandOutput;
      try {
        const inputs: string[] = [];
        for (const file of existingFiles) {
          const filtered = hiddenOverviewSources[resolve(file)];
          if (filtered === undefined) {
            inputs.push(file);
            continue;
          }
          const temp = await Deno.makeTempFile({
            dir: teacherOutputDir,
            prefix: ".bso-manual-source-",
            suffix: ".md",
          });
          temporaryInputs.push(temp);
          await Deno.writeTextFile(temp, filtered);
          aliases[temp] = resolve(file);
          inputs.push(temp);
        }
        overviewMap = await materializeHiddenOverviews(
          teacherOutputDir,
          hiddenOverviewSources,
          aliases,
        );
        const cmd = new Deno.Command("pandoc", {
        args: [
          ...inputs,
          "-o",
          outputFile,
          `--resource-path=${resourcePath}`,
          "--pdf-engine=xelatex",
          `-V`,
          "geometry:margin=2.5cm",
          "-V",
          "lang=nl",
          "-V",
          "documentclass=report",
          `-V`,
          `title=Docentenhandleiding ${config.courseName}`,
          "-V",
          `date=${today}`,
          `--include-in-header=${headerPath}`,
          `--lua-filter=${includeFilterPath}`,
          "--syntax-highlighting=tango",
          "--toc",
          "--toc-depth=2",
        ],
        stdout: "piped",
        stderr: "piped",
        ...(overviewMap ? { env: { BSO_HIDDEN_OVERVIEWS: overviewMap } } : {}),
      });
        pandocOutput = await cmd.output();
      } finally {
        if (overviewMap) await Deno.remove(overviewMap);
        for (const input of temporaryInputs) await Deno.remove(input);
      }
      if (pandocOutput.success) {
        console.log(`  ✓ ${relative(buildDir, outputFile)}`);
      } else {
        const stderr = new TextDecoder().decode(pandocOutput.stderr);
        console.warn(
          `  ⚠ Instructor manual PDF failed (non-blocking): ${
            stderr.slice(0, 200)
          }`,
        );
        // Non-blocking: the instructor manual is optional
        await Deno.remove(outputFile).catch(() => undefined);
      }
    }
  }

  // Phase 4b: Brightspacosaurus user manual as a separate PDF.
  // This section reads the user manual source from docs/ (not published to JSR)
  // and is therefore only meaningful when running from local source. If the
  // user manual source cannot be found as a local file (e.g. from the JSR cache),
  // we silently skip this phase.
  if (!skipReaders && pandocAvailable()) {
    const teacherOutputDir = config.teacherManual?.outputDir ??
      join(buildDir, "docenten");

    // Resolve the docs directory locally; from JSR there is no local docs/ path → skip.
    let bsoDocsDir: string | undefined;
    let bsoSource: string | undefined;
    try {
      const docsUrl = import.meta.resolve("../docs/user-manual.md");
      if (!docsUrl.startsWith("file:")) {
        throw new Error("docs not available locally (JSR)");
      }
      bsoSource = fromFileUrl(docsUrl);
      bsoDocsDir = dirname(bsoSource);
      // Confirm that the source actually exists
      await Deno.stat(bsoSource);
    } catch {
      bsoDocsDir = undefined;
      bsoSource = undefined;
    }

    if (bsoDocsDir && bsoSource) {
      try {
        // Make sure docs/images/ exists (copy PNG assets if needed)
        const bsoImagesDir = join(bsoDocsDir, "images");
        try {
          await Deno.stat(bsoImagesDir);
        } catch {
          await Deno.mkdir(bsoImagesDir, { recursive: true });
          // PNG assets live next to the docs directory under assets/; materializing is not
          // possible for binary files, so we only copy what exists locally.
          const bsoAssetsDir = resolve(bsoDocsDir, "..", "assets");
          try {
            for await (const entry of Deno.readDir(bsoAssetsDir)) {
              if (entry.isFile && entry.name.endsWith(".png")) {
                await Deno.copyFile(
                  join(bsoAssetsDir, entry.name),
                  join(bsoImagesDir, entry.name),
                );
              }
            }
          } catch {
            // assets directory not available locally — continue without images
          }
        }

        await Deno.mkdir(teacherOutputDir, { recursive: true });
        const bsoOutput = join(teacherOutputDir, "user-manual.pdf");
        console.log("Generating Brightspacosaurus user manual PDF...");
        const headerPath = await materializeAsset("reader-header.tex");
        const includeFilterPath = await materializeAsset("include-filter.lua");
        const detailsFilterPath = await materializeAsset("details-filter.lua");
        // The online feature pages are the source for how a feature works; the
        // manual appends them with their <details> blocks expanded.
        const featuresDir = resolve(bsoDocsDir, "..", "examples", "demo-course", "lessons", "features");
        const featureChapter = buildFeatureChapter(await loadFeaturePages(featuresDir));
        const featureSources: string[] = [];
        if (featureChapter) {
          const featureSource = join(buildDir, "user-manual-features.md");
          // The feature chapter follows the numbered chapters of the manual, and is numbered like them.
          const lastChapter = Math.max(
            0,
            ...[...(await Deno.readTextFile(bsoSource)).matchAll(/^## (\d+)\./gm)].map((m) => Number(m[1])),
          );
          await Deno.writeTextFile(featureSource, numberHeadings(featureChapter, lastChapter + 1));
          featureSources.push(featureSource);
        }
        // Cover page and chapter breaks come from the same helpers as the readers:
        // title, author and date lines from the manual's front matter and Git.
        const chapterFilterPath = await materializeAsset("chapter-filter.lua");
        const titleBlock = splitManualTitleBlock(await Deno.readTextFile(bsoSource));
        const manualMetadata = deriveReaderPdfMetadata(
          [
            "---",
            `title: ${titleBlock.title ?? "Brightspacosaurus User Manual"}`,
            ...(titleBlock.author ? [`author: ${titleBlock.author}`] : []),
            ...(titleBlock.version ? [`version: Version ${titleBlock.version}`] : []),
            "coverImage: images/brightspacosaurus-big.png",
            "---",
          ].join("\n"),
          basename(bsoSource),
          {
            courseName: "Brightspacosaurus",
            sourceDate: await gitLastCommitDate(bsoSource, bsoDocsDir),
            locale: "en",
          },
        );
        // The cover shows the title block; the PDF body starts at the first chapter.
        const manualBody = join(buildDir, "user-manual-body.md");
        await Deno.writeTextFile(manualBody, titleBlock.body);
        const coverHeaders: string[] = [];
        const datesHeader = coverDatesHeader(manualMetadata.coverLines);
        if (datesHeader) coverHeaders.push(datesHeader);
        const coverImagePath = manualMetadata.coverImage
          ? resolve(bsoDocsDir, manualMetadata.coverImage)
          : undefined;
        const imageHeader = coverImagePath ? coverImageHeader(coverImagePath) : null;
        if (imageHeader) coverHeaders.push(imageHeader);
        const coverHeaderPath = join(buildDir, "user-manual-cover.tex");
        await Deno.writeTextFile(coverHeaderPath, coverHeaders.join(""));
        const bsoCmd = new Deno.Command("pandoc", {
          args: [
            manualBody,
            ...featureSources,
            "-o",
            bsoOutput,
            `--resource-path=${bsoDocsDir}`,
            "--pdf-engine=xelatex",
            "-V",
            "geometry:margin=2.5cm",
            "-V",
            "lang=en",
            `--metadata=title:${manualMetadata.title}`,
            ...(manualMetadata.author ? [`--metadata=author:${manualMetadata.author}`] : []),
            `--metadata=date:${manualMetadata.date}`,
            `--include-in-header=${coverHeaderPath}`,
            `--include-in-header=${headerPath}`,
            `--lua-filter=${includeFilterPath}`,
            `--lua-filter=${detailsFilterPath}`,
            `--lua-filter=${chapterFilterPath}`,
            "--syntax-highlighting=tango",
            "--toc",
            "--toc-depth=2",
          ],
          // Raw LaTeX \includegraphics on the cover page resolves against the cwd, not --resource-path.
          cwd: bsoDocsDir,
          stdout: "piped",
          stderr: "piped",
        });
        const bsoResult = await bsoCmd.output();
        if (bsoResult.success) {
          console.log(`  ✓ ${relative(buildDir, bsoOutput)}`);
        } else {
          const bsoStderr = new TextDecoder().decode(bsoResult.stderr);
          console.warn(
            `  ⚠ Brightspacosaurus user manual PDF failed (non-blocking):`,
          );
          console.warn(`    ${bsoStderr.trim()}`);
          await Deno.remove(bsoOutput).catch(() => undefined);
        }
      } catch {
        // Brightspacosaurus user manual not found or error — skip
      }
    }
  }

  if (!readersOnly) {
    await writeManifestAndNavigation(
      config,
      scanResult.quizFiles,
      scanResult.markdownFiles,
    );
  }

  console.log(`Build complete.`);
}

function normalizePath(path: string): string {
  return path.split(/[\\/]/).join("/");
}

async function collectManifestEntries(
  config: ResolvedConfig,
): Promise<ManifestEntry[]> {
  const buildDir = config.outputDir;
  const entries: ManifestEntry[] = [];
  const contentDir = join(buildDir, "content");

  async function scanHtml(dir: string): Promise<void> {
    for await (const entry of Deno.readDir(dir)) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory) {
        await scanHtml(fullPath);
      } else if (entry.isFile && entry.name.endsWith(".html")) {
        const relPath = `content/${
          normalizePath(relative(contentDir, fullPath))
        }`;
        const id = "res_" + relPath.replace(/[^a-z0-9]/gi, "_");
        // HTML titles are already entity-escaped; decode before the manifest escapes XML.
        const html = await Deno.readTextFile(fullPath);
        // A slide deck names itself with a `bso-title` meta: its first h1 is a slide title.
        const metaTitle = html.match(/<meta name="bso-title" content="([^"]*)">/i);
        const h1Match = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
        const title = metaTitle
          ? decodeHtmlEntities(metaTitle[1].trim())
          : h1Match
          ? decodeHtmlEntities(h1Match[1].trim())
          : basename(fullPath, extname(fullPath));
        const assetRegex = /(?:src|href)="([^"]+)"/gi;
        const dependencies = new Set<string>();
        let match: RegExpExecArray | null;
        while ((match = assetRegex.exec(html)) !== null) {
          const assetSrc = match[1].split(/[?#]/, 1)[0];
          if (!assetSrc || /^(?:[a-z][a-z\d+.-]*:|\/|#)/i.test(assetSrc)) {
            continue;
          }
          let decodedPath: string;
          try {
            decodedPath = decodeURIComponent(assetSrc);
          } catch {
            continue;
          }
          const assetAbs = resolve(dirname(fullPath), decodedPath);
          const relativeAsset = relative(contentDir, assetAbs);
          if (
            !relativeAsset || relativeAsset === ".." ||
            relativeAsset.startsWith("../") ||
            relativeAsset.startsWith("..\\") || isAbsolute(relativeAsset) ||
            /\.(?:html?|md)$/i.test(relativeAsset)
          ) continue;
          try {
            if (!(await Deno.stat(assetAbs)).isFile) continue;
            dependencies.add(`content/${relativeAsset.replaceAll("\\", "/")}`);
          } catch {
            // Missing local files are reported by `bso lint`.
          }
        }

        const positionMatch = html.match(
          /<meta name="bso-sidebar-position" content="(-?\d+(?:\.\d+)?)">/,
        );
        // Slides are files that the lesson page opens, not items of the menu.
        const hidden = /<meta name="bso-hidden" content="slides">/i.test(html);
        entries.push({
          id,
          title,
          href: relPath,
          type: "webcontent",
          dependencies: [...dependencies].sort(),
          ...(hidden ? { hidden: true } : {}),
          ...(positionMatch ? { position: Number(positionMatch[1]) } : {}),
        });
      }
    }
  }
  await scanHtml(contentDir);

  const quizDir = join(buildDir, "quiz");
  try {
    await Deno.stat(quizDir);
    const scanQuiz = async (dir: string): Promise<void> => {
      for await (const entry of Deno.readDir(dir)) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory) {
          await scanQuiz(fullPath);
        } else if (entry.isFile && entry.name.endsWith(".xml")) {
          const relPath = `quiz/${normalizePath(relative(quizDir, fullPath))}`;
          const id = "res_" + relPath.replace(/[^a-z0-9]/gi, "_");
          const xml = await Deno.readTextFile(fullPath);
          const fallbackTitle = basename(fullPath, extname(fullPath)).replace(
            /^qti-/,
            "",
          );
          const title = extractAssessmentTitle(xml, fallbackTitle);
          const dependencies = new Set<string>();
          for (const [, source] of xml.matchAll(/src=&quot;([^&"]+)&quot;/gi)) {
            let assetPath = source;
            try {
              assetPath = decodeURIComponent(assetPath.split(/[?#]/, 1)[0]);
            } catch {
              continue;
            }
            // Links are package-relative (`quiz/week-2/assets/…`), because
            // Brightspace resolves them from the course root.
            const assetFullPath = assetPath.startsWith("quiz/")
              ? resolve(dirname(quizDir), assetPath)
              : resolve(dirname(fullPath), assetPath);
            const assetRelative = relative(quizDir, assetFullPath);
            if (assetRelative.startsWith("..")) continue;
            dependencies.add(`quiz/${normalizePath(assetRelative)}`);
          }
          // Brightspace only imports the files of web content resources as
          // course files, so the images of a quiz get a resource of their own.
          const assetFiles = [...dependencies];
          const assetsId = `${id}_assets`;
          if (assetFiles.length > 0) {
            entries.push({
              id: assetsId,
              title: `${title} (images)`,
              href: assetFiles[0],
              type: "webcontent",
              dependencies: assetFiles.slice(1),
              hidden: true,
            });
          }
          entries.push({
            id,
            title,
            href: relPath,
            type: "imsqti_xmlv1p2/imscc_xmlv1p3/assessment",
            resourceDependencies: assetFiles.length > 0 ? [assetsId] : undefined,
          });
        }
      }
    };
    await scanQuiz(quizDir);
  } catch {
    // No quiz directory
  }

  const readersDir = join(buildDir, "readers");
  try {
    await Deno.stat(readersDir);
    for await (const entry of Deno.readDir(readersDir)) {
      if (entry.isFile && entry.name.endsWith(".pdf")) {
        const relPath = `readers/${entry.name}`;
        entries.push({
          id: "res_" + relPath.replace(/[^a-z0-9]/gi, "_"),
          title: deriveReaderMenuTitle(entry.name),
          href: relPath,
          type: "webcontent",
        });
      }
    }
  } catch {
    // No readers directory — PDF conversion is optional
  }
  return entries;
}

/** The version of the package: the course version and a hash of the content (rules CV1 to CV7). */
async function contentVersionOf(config: ResolvedConfig): Promise<string> {
  const hash = await computeContentHash({
    buildDir: config.outputDir,
    sourceDirs: config.readersDir ? [config.readersDir] : [],
    bsoVersion: await loadPackageVersion(),
  });
  return withContentHash(config.version, hash);
}

async function writeManifestAndNavigation(
  config: ResolvedConfig,
  scannedQuizFiles?: string[],
  scannedMarkdownFiles?: string[],
): Promise<void> {
  const buildDir = config.outputDir;
  const teacherPageHref = config.teacherPage
    ? `content/${
      normalizePath(
        relative(config.sourcesDir, config.teacherPage.path).replace(
          /\.md$/,
          ".html",
        ),
      )
    }`
    : undefined;
  const collectedEntries = await collectManifestEntries(config);
  const sourceScan = scannedQuizFiles === undefined ||
      scannedMarkdownFiles === undefined
    ? await pathExists(config.sourcesDir)
      ? await scanSources({
        sourcesDir: config.sourcesDir,
        repoRoot: config.repoRoot,
      })
      : { quizFiles: [], markdownFiles: [] }
    : null;
  const quizFiles = scannedQuizFiles ?? sourceScan!.quizFiles;
  const markdownFiles = scannedMarkdownFiles ?? sourceScan!.markdownFiles;
  const sourcePathsByHref = new Map<string, string>();
  for (const sourcePath of markdownFiles) {
    const relativeSource = normalizePath(
      relative(config.sourcesDir, sourcePath),
    );
    sourcePathsByHref.set(
      `content/${relativeSource.replace(/\.md$/i, ".html")}`,
      sourcePath,
    );
  }
  for (const sourcePath of quizFiles) {
    const relativeSource = normalizePath(
      relative(config.sourcesDir, sourcePath),
    );
    const relativeDirectory = dirname(relativeSource);
    const ident = deriveQuizIdent(basename(sourcePath));
    const outputName = `qti-${ident.replace(/^quiz-/, "")}.xml`;
    const href = `quiz/${
      relativeDirectory === "." ? "" : `${relativeDirectory}/`
    }${outputName}`;
    sourcePathsByHref.set(
      href,
      sourcePath,
    );
  }
  // The order of the menu comes from the sources: the overview list of the lead
  // page, then `sidebar_position`, then the natural order of the file names.
  // The plan is made over all sources, also those that are left out of the build.
  const allSources = await pathExists(config.sourcesDir)
    ? await scanSources({
      sourcesDir: config.sourcesDir,
      repoRoot: config.repoRoot,
    })
    : { quizFiles: [], markdownFiles: [] };
  const menuPlan = await planCourseMenu(config, [
    ...allSources.markdownFiles,
    ...allSources.quizFiles,
  ]);
  // A slides topic made from a lesson (`<lesson>-slides.html`) follows its lesson.
  const sourceOfEntry = (entry: ManifestEntry): string | undefined => {
    const direct = sourcePathsByHref.get(entry.href);
    if (direct) return direct;
    const slidesOf = entry.href.match(/^(content\/.+)-slides\.html$/);
    return slidesOf ? sourcePathsByHref.get(`${slidesOf[1]}.html`) : undefined;
  };
  const orderedEntries = collectedEntries.map((entry) => {
    const sourcePath = sourceOfEntry(entry);
    if (!sourcePath) return entry;
    const listed = menuPlan.listed.get(sourcePath);
    const position = menuPlan.positions.get(sourcePath);
    const name = basename(sourcePath).replace(/\.md$/i, "");
    return {
      ...entry,
      sortName: sourcePathsByHref.has(entry.href) ? name : `${name}-slides`,
      ...(listed === undefined ? {} : { order: listed }),
      ...(position === undefined ? {} : { position }),
    };
  });
  const sortedEntries = sortManifestEntriesForNavigation(orderedEntries, {
    firstHref: teacherPageHref,
  });
  const implicit = implicitOrderProblems(orderedEntries, {
    firstHref: teacherPageHref,
  });
  if (implicit.length) {
    throw Object.assign(
      new Error(
        `The order of the menu changed: BSO no longer reads it from numbers in titles and file names. In ${
          implicit.map((problem) =>
            `${problem.module || "the source folder"} it was:\n${
              problem.before.map((href) => `    ${href}`).join("\n")
            }\n  and it is now:\n${
              problem.after.map((href) => `    ${href}`).join("\n")
            }`
          ).join("\n  In ")
        }\nKeep the old order with a list in the 'Overview' section of the lead page of the module, with 'sidebar_position' in the front matter of the files, or by renaming the files so that their natural order is the order you want (see the user manual, 8.2).`,
      ),
      { exitCode: 3 },
    );
  }
  const docIdForEntry = (entry: ManifestEntry): string | null => {
    if (entry.href.startsWith("readers/")) return null;
    const sourcePath = sourcePathsByHref.get(entry.href);
    if (!sourcePath) return null;
    const docPath = normalizePath(
      relative(
        config.docusaurusDocsDir ?? dirname(config.sourcesDir),
        sourcePath,
      ),
    );
    if (docPath === ".." || docPath.startsWith("../")) return null;
    return docPath.replace(/\.[^.]+$/, "");
  };
  const navigation = buildNavigationModel(sortedEntries, {
    readersModule: config.readersModule,
    docIdForEntry,
  });
  const manifestXml = buildManifest(
    config.courseName,
    sortedEntries,
    config.readersModule,
    { module: config.teacherDashboard?.module ?? null, teacherPageHref },
    {
      bsoVersion: await loadPackageVersion(),
      courseName: config.courseName,
      courseVersion: await contentVersionOf(config),
      buildTime: buildTimeFromEnv(),
    },
    navigation,
  );
  await Deno.writeTextFile(join(buildDir, "imsmanifest.xml"), manifestXml);
  await Deno.writeTextFile(
    join(buildDir, "navigation.json"),
    `${JSON.stringify(navigation, null, 2)}\n`,
  );
  await Deno.writeTextFile(
    join(buildDir, "docusaurus-sidebars.json"),
    `${JSON.stringify(buildDocusaurusSidebars(navigation), null, 2)}\n`,
  );
}

/**
 * Copies the packages and the pptx files into the publication folder when
 * `publishDir` is configured, and says what was copied and what was removed.
 */
async function publishIfConfigured(
  config: ResolvedConfig,
  packages: string[],
): Promise<void> {
  if (!config.publishDir) return;
  const result = await publishPackages({
    buildDir: config.outputDir,
    publishDir: config.publishDir,
    name: config.name,
    packages,
  });
  const folder = relative(config.repoRoot, config.publishDir);
  console.log(`Publishing to ${folder}/ ...`);
  for (const file of result.copied) console.log(`  ✓ ${folder}/${file}`);
  for (const file of result.removed) console.log(`  ✗ removed older ${folder}/${file}`);
}

/** Runs the `pack` command using an already resolved configuration. */
export async function runPack(
  config: ResolvedConfig,
  format = "imscc",
): Promise<void> {
  if (format !== "imscc" && format !== "brightspace") {
    const err = new Error(
      `Unknown pack format '${format}'. Use 'imscc' (default) or 'brightspace' (native package, experimental).`,
    );
    (err as Error & { exitCode: number }).exitCode = 2;
    throw err;
  }
  const repoRoot = config.repoRoot;
  const buildDir = config.outputDir;
  // Course version, not BSO version, and a hash of the content: it identifies the imported content.
  let outputPath = join(buildDir, `${config.name}.v${config.version}.imscc`);

  // Run build first if build/content/ does not exist
  try {
    await Deno.stat(join(buildDir, "content"));
  } catch {
    console.log(
      "build/brightspace/content/ not found, running build first...",
    );
    await runBuild(config, false);
  }

  // Generate the manifest and navigation formats from one sorted entry list.
  console.log("Generating imsmanifest.xml...");
  await writeManifestAndNavigation(config);
  console.log("  ✓ imsmanifest.xml");
  const versionWithHash = await contentVersionOf(config);
  outputPath = join(buildDir, `${config.name}.v${versionWithHash}.imscc`);
  console.log(`  content version ${versionWithHash}`);

  if (format === "brightspace") {
    // Experimental: a native Brightspace package, with module descriptions.
    console.log("Packaging into a native Brightspace package (experimental)...");
    const nativePath = join(buildDir, nativePackageName(config.name, versionWithHash));
    const result = await packNative({
      buildDir,
      outputPath: nativePath,
      courseName: config.courseName,
      language: config.diagrams.locale === "en" ? "en-us" : "nl-nl",
    });
    console.log(`  ✓ ${relative(repoRoot, nativePath)}`);
    console.log(
      `  ${result.modules} modules, ${result.topics} topics, ${result.files} files`,
    );
    if (result.quizzes > 0) {
      console.log(
        `  ${result.quizzes} quizzes (experimental: the quiz files are not verified with a real import yet)`,
      );
    }
    // Say what was left out: Brightspace does not resolve a link to a course file in a module description.
    for (const { module, removed } of result.descriptionLinks) {
      console.log(
        `  note: module '${module}': ${removed} link(s) to course files in the description are shown as plain text, because Brightspace does not find them there; the pages are in the menu of the module.`,
      );
    }
    await publishIfConfigured(config, [nativePath]);
    console.log("Pack complete.");
    return;
  }

  // Pack
  console.log("Packaging into .imscc...");
  await pack({ sourceDir: buildDir, outputPath });
  console.log(`  ✓ ${relative(repoRoot, outputPath)}`);
  await publishIfConfigured(config, [outputPath]);
  console.log("Pack complete.");
}

/** Runs the `preview` command using an already resolved configuration. */
/**
 * The npm arguments that install the Docusaurus dependencies before a preview,
 * or null when they are already installed. `npm ci` follows the lockfile; without
 * one, `npm install` is the only option.
 */
export function previewInstallArgs(
  hasNodeModules: boolean,
  hasLockfile: boolean,
): string[] | null {
  if (hasNodeModules) return null;
  return [hasLockfile ? "ci" : "install"];
}

/**
 * `NODE_PATH` for the preview. The Docusaurus config loads BSO's own `src/*.ts`
 * files, which import packages such as `remark-gfm`. From a checkout those are
 * not under `src/`, so Node also looks in the Docusaurus app's `node_modules`,
 * where they are installed.
 */
export function previewNodePath(
  docusaurusDir: string,
  existing?: string,
): string {
  const own = join(docusaurusDir, "node_modules");
  return existing ? `${own}${DELIMITER}${existing}` : own;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function runPreview(config: ResolvedConfig): Promise<void> {
  const repoRoot = config.repoRoot;

  if (!config.docusaurusDir) {
    const err = new Error(
      "preview requires a 'docusaurusDir' in brightspacosaurus.config.json. " +
        'Add a "docusaurusDir" field pointing to your Docusaurus directory (relative to Repo_Root).',
    ) as Error & { exitCode?: number };
    err.exitCode = 1;
    throw err;
  }

  try {
    const stat = await Deno.stat(config.docusaurusDir);
    if (!stat.isDirectory) {
      throw new Error("not a directory");
    }
  } catch {
    const err = new Error(
      `Docusaurus directory not found: ${config.docusaurusDir}`,
    ) as Error & { exitCode?: number };
    err.exitCode = 1;
    throw err;
  }

  if (!await pathExists(join(config.outputDir, "content"))) {
    await runBuild(config, false, { skipReaders: true });
  } else {
    await writeManifestAndNavigation(config);
  }

  console.log(
    `Starting Docusaurus dev server in ${
      relative(repoRoot, config.docusaurusDir)
    }...`,
  );

  // The app's custom.css imports this file; written before npm starts.
  await writePreviewStylesheet(config.docusaurusDir);
  console.log(
    `Wrote ${join(PREVIEW_GENERATED_DIR, PREVIEW_STYLESHEET)} for the preview styles.`,
  );

  // Dev/prod parity: the preview serves the same dashboard files as the
  // export, from a static directory next to the build directory, so `pack`
  // never includes them.
  // Reader PDFs from an earlier `build` are served too, so reader pages can
  // link to the PDF as in Brightspace.
  const staticDir = join(dirname(config.outputDir), "preview-static");
  let previewStaticDir = "";
  const downloadStaticDir = join(staticDir, "downloads");
  await Deno.remove(downloadStaticDir, { recursive: true }).catch(() =>
    undefined
  );
  const sources = await scanSources({
    sourcesDir: config.sourcesDir,
    repoRoot,
  });
  const copiedDownloadableCount = await copyDownloadableFiles(
    [...sources.markdownFiles, ...sources.quizFiles],
    config.sourcesDir,
    downloadStaticDir,
  );
  if (copiedDownloadableCount > 0) previewStaticDir = staticDir;
  const { renderPreviewSlides, findDocusaurusFavicon } = await import("./slides-preview.ts");
  const slides = await renderPreviewSlides(config.slides, repoRoot, config.sourcesDir, staticDir, undefined, config.diagrams, await findDocusaurusFavicon(config.docusaurusDir));
  if (Object.keys(slides).length) previewStaticDir = staticDir;
  if (config.teacherDashboard) {
    previewStaticDir = staticDir;
    await writeTeacherDashboard(join(staticDir, "docenten"), config.teacherDashboard);
  }
  try {
    for await (const entry of Deno.readDir(join(config.outputDir, "readers"))) {
      if (!entry.isFile || !entry.name.endsWith(".pdf")) continue;
      await Deno.mkdir(join(staticDir, "readers"), { recursive: true });
      await Deno.copyFile(join(config.outputDir, "readers", entry.name), join(staticDir, "readers", entry.name));
      previewStaticDir = staticDir;
    }
  } catch {
    // No reader PDFs built yet: reader pages show only the web version.
  }

  const installArgs = previewInstallArgs(
    await pathExists(join(config.docusaurusDir, "node_modules")),
    await pathExists(join(config.docusaurusDir, "package-lock.json")),
  );
  if (installArgs) {
    console.log(
      `Installing the Docusaurus dependencies first (npm ${installArgs[0]}); this happens once.`,
    );
    const install = await new Deno.Command("npm", {
      args: installArgs,
      cwd: config.docusaurusDir,
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    if (!install.success) {
      const err = new Error(
        `npm ${installArgs[0]} failed in ${config.docusaurusDir}; fix the error above and run the preview again.`,
      ) as Error & { exitCode?: number };
      err.exitCode = install.code || 1;
      throw err;
    }
  }

  const cmd = new Deno.Command("npm", {
    args: ["start"],
    env: {
      NODE_PATH: previewNodePath(
        config.docusaurusDir,
        Deno.env.get("NODE_PATH"),
      ),
      BSO_PREVIEW_STATIC_DIR: previewStaticDir,
      BSO_PREVIEW_SOURCES_DIR: config.sourcesDir,
      BSO_PREVIEW_SLIDES: JSON.stringify(slides),
      BSO_PREVIEW_QUIZ_CONFIG: JSON.stringify(config.quiz),
      BSO_PREVIEW_FLASHCARDS_CONFIG: JSON.stringify(config.flashcards ?? {}),
      BSO_PREVIEW_ADMONITIONS_CONFIG: JSON.stringify(config.admonitions ?? {}),
      BSO_PREVIEW_OBJECTIVES_CONFIG: JSON.stringify(config.learningObjectives ?? {}),
      BSO_PREVIEW_MENU_HEADINGS: JSON.stringify(config.menu.overviewHeadings),
      BSO_PREVIEW_MENU_VISIBLE: JSON.stringify(config.menu.overviewVisible),
      BSO_PREVIEW_READERS_MODULE: JSON.stringify(config.readersModule),
      BSO_PREVIEW_TEACHER_PAGE: JSON.stringify({
        path: config.teacherPage?.path ?? null,
        courseName: config.courseName,
        courseVersion: config.version,
        bsoVersion: await loadPackageVersion(),
        dashboardSrc: config.teacherDashboard ? "/docenten/voortgangsverkenner.html" : null,
      }),
    },
    cwd: config.docusaurusDir,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  });
  const child = cmd.spawn();
  const status = await child.status;
  if (!status.success) {
    const err = new Error(
      `Docusaurus dev server exited with code ${status.code}`,
    ) as Error & { exitCode?: number };
    err.exitCode = status.code || 1;
    throw err;
  }
}

/** Report authoring diagnostics without generating course output. */
export async function runLint(config: ResolvedConfig): Promise<void> {
  const result = await lintCourse(config);
  const navigationPath = join(config.outputDir, "navigation.json");
  const sidebarsPath = join(config.outputDir, "docusaurus-sidebars.json");
  const manifestPath = join(config.outputDir, "imsmanifest.xml");
  const hasNavigation = await pathExists(navigationPath);
  const hasSidebars = await pathExists(sidebarsPath);
  const hasManifest = await pathExists(manifestPath);
  if (hasNavigation || hasSidebars || hasManifest) {
    let message: string | null = null;
    if (!hasNavigation || !hasSidebars || !hasManifest) {
      message = [
        !hasNavigation && "navigation.json",
        !hasSidebars && "docusaurus-sidebars.json",
        !hasManifest && "imsmanifest.xml",
      ].filter(Boolean).join(", ") +
        " missing from generated navigation outputs.";
    }
    if (message) {
      result.diagnostics.push({
        sourceFile: navigationPath,
        line: 1,
        column: 1,
        severity: "error",
        rule: "navigation-output",
        message,
      });
    }
  }
  const color = shouldColorLint(Deno.stderr.isTerminal(), Deno.env);
  for (const line of formatLintScope(result)) console.log(line);
  for (const diagnostic of result.diagnostics) {
    console.error(formatLintDiagnostic(diagnostic, config.repoRoot, color));
  }
  // A blank line separates the diagnostics from the summary.
  if (result.diagnostics.length) console.log();
  const errors =
    result.diagnostics.filter((diagnostic) => diagnostic.severity === "error")
      .length;
  const warnings = result.diagnostics.length - errors;
  console.log(
    `Checked ${result.filesChecked} Markdown files: ${errors} errors, ${warnings} warnings.`,
  );
  if (errors) {
    throw Object.assign(
      new Error(
        "Course lint failed. Fix the reported errors before exporting.",
      ),
      { exitCode: 1 },
    );
  }
}

// --- Main ---

async function main(): Promise<void> {
  const args = Deno.args;
  const version = await loadPackageVersion();

  // Unknown command → explicit error plus a pointer to --help, exit 1.
  // Checked first, so --help or --version never hide the error.
  const unknown = unknownCommandMessage(args);
  if (unknown) {
    console.error(unknown);
    Deno.exit(1);
  }

  // Version and help intents are handled before command parsing.
  // --version / -v → version to stdout, exit 0.
  if (args.includes("--version") || args.includes("-v")) {
    console.log(`brightspacosaurus v${version}`);
    Deno.exit(0);
  }
  // --help / -h → usage to stdout, exit 0.
  if (args.includes("--help") || args.includes("-h")) {
    printUsage(version, "stdout");
    Deno.exit(0);
  }

  const parsed = parseArgs(args);

  if (!parsed) {
    // No arguments or an invalid command → usage to stderr, exit 1.
    printUsage(version, "stderr");
    Deno.exit(1);
  }

  // repoRoot = the directory from which deno run is invoked (working directory)
  // This makes brightspacosaurus location-independent: the tool can live anywhere.
  const repoRoot = Deno.cwd();

  if (parsed.command === "init") {
    try {
      const options = args.slice(1);
      const unsupported = options.filter((arg) => arg !== "--yes" && arg !== "-y");
      if (unsupported.length) {
        throw new Error(`Unknown init option: ${unsupported.join(", ")}. Use 'bso init [--yes|-y]'.`);
      }
      await runInit(repoRoot, { yes: options.length > 0 });
    } catch (error) {
      console.error(`Error: ${(error as Error).message}`);
      Deno.exit(1);
    }
    return;
  }

  // Load configuration via the config-loading flow:
  // findConfigFile → loadConfig → resolveConfig
  // With a fallback to CLI-only when there is no config file but --sources is given.
  let resolvedConfig: ResolvedConfig;

  try {
    const configPath = await findConfigFile(
      repoRoot,
      parsed.config || undefined,
    );

    if (configPath) {
      // Config file found: load, validate and merge with CLI overrides
      const config = await loadConfig(configPath);
      checkBsoVersion(config, version, configPath);
      resolvedConfig = resolveConfig(
        config,
        {
          sources: parsed.sources || undefined,
          output: parsed.output || undefined,
          readersOnly: parsed.readersOnly,
          config: parsed.config || undefined,
        },
        repoRoot,
      );
    } else if (parsed.sources) {
      // No config file, but --sources is given: fall back to CLI-only
      resolvedConfig = resolveFromCliOnly(
        {
          sources: parsed.sources,
          output: parsed.output || undefined,
          readersOnly: parsed.readersOnly,
        },
        repoRoot,
      );
    } else {
      // No config file and no --sources: show error message + example
      console.error(
        "Error: no brightspacosaurus.config.json found and no --sources argument.",
      );
      console.error("Create a configuration file. Example:\n");
      console.error(EXAMPLE_CONFIG);
      Deno.exit(1);
    }
  } catch (e) {
    const error = e as Error & { exitCode?: number };
    console.error(`Error: ${error.message}`);
    Deno.exit(error.exitCode ?? 1);
  }

  try {
    if (parsed.command === "build") {
      await runBuild(resolvedConfig, parsed.readersOnly, {
        skipReaders: parsed.skipReaders,
        skipSlides: parsed.skipSlides,
      });
    } else if (parsed.command === "pack") {
      await runPack(resolvedConfig, parsed.format || "imscc");
    } else if (parsed.command === "preview") {
      await runPreview(resolvedConfig);
    } else if (parsed.command === "lint") {
      await runLint(resolvedConfig);
    }
  } catch (e) {
    const error = e as Error & { exitCode?: number };
    console.error(`Error: ${error.message}`);
    Deno.exit(error.exitCode ?? 1);
  }
}

if (import.meta.main) {
  main();
}
