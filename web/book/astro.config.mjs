// @ts-check
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

const section = (label, directory) => ({ label, items: [{ autogenerate: { directory } }] });

export default defineConfig({
  site: "https://anomalyco.github.io",
  base: "/tear-docs",
  trailingSlash: "always",
  integrations: [
    starlight({
      title: "tear",
      description: "Find the bugs unit tests miss: model-based testing, deterministic systems, and property-based testing for real products.",
      logo: { dark: "./src/assets/mark-dark.svg", light: "./src/assets/mark-light.svg", alt: "" },
      favicon: "/favicon.svg",
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/anomalyco/tear" }],
      editLink: { baseUrl: "https://github.com/anomalyco/tear/edit/revamp/web/book/" },
      lastUpdated: false,
      pagination: true,
      tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 3 },
      customCss: [
        "@fontsource-variable/inter",
        "@fontsource-variable/jetbrains-mono",
        "./src/styles/theme.css",
        "./src/styles/content.css",
        "./src/styles/home.css",
      ],
      expressiveCode: {
        themes: ["github-dark-default", "github-light"],
        styleOverrides: {
          borderRadius: "10px",
          borderColor: "var(--tear-line)",
          codeFontFamily: "var(--__sl-font-mono)",
          codeFontSize: "0.8125rem",
          codeLineHeight: "1.7",
          uiFontFamily: "var(--__sl-font)",
          codePaddingInline: "1.15rem",
          codePaddingBlock: "0.95rem",
          frames: {
            shadowColor: "transparent",
            editorActiveTabIndicatorTopColor: "var(--sl-color-accent)",
            editorActiveTabIndicatorBottomColor: "transparent",
            editorTabBarBorderBottomColor: "var(--tear-line)",
            terminalTitlebarBorderBottomColor: "var(--tear-line)",
            frameBoxShadowCssValue: "none",
          },
        },
      },
      head: [
        { tag: "meta", attrs: { name: "theme-color", content: "#07090d" } },
      ],
      sidebar: [
        section("Start here", "start"),
        {
          label: "Model-based testing",
          items: [
            "mbt/overview",
            "mbt/writing-tests",
            "mbt/hosts",
            "mbt/mobile",
            "mbt/systems",
            "mbt/components",
            "mbt/adapters",
            "mbt/browser",
            "mbt/cloudflare",
            "mbt/dst-runners",
            "mbt/external-services",
            "mbt/concurrency",
            "mbt/databases",
            "mbt/failures",
            "mbt/guided-runs",
            "mbt/visualizer",
          ],
        },
        section("Property-based testing", "pbt"),
        section("Guides", "guides"),
        {
          label: "Reference",
          items: [
            "reference/cli",
            "reference/examples",
            "reference/failure-identities",
            "reference/glossary",
            "reference/host-protocol",
            "reference/rust-api",
          ],
        },
        section("Project", "project"),
      ],
    }),
  ],
});
