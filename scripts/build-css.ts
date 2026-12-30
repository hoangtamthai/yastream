import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import tailwindcss from "@tailwindcss/postcss";
import postcss from "postcss";

const inputPath = path.resolve(process.cwd(), "public/css/tailwind.css");
const outputPath = path.resolve(process.cwd(), "public/css/tailwind-style.css");

const inputCss = await readFile(inputPath, "utf8");
const result = await postcss([
  tailwindcss({ optimize: { minify: true } }),
]).process(inputCss, { from: inputPath });

await mkdir(path.dirname(outputPath), { recursive: true });
await writeFile(outputPath, result.css, "utf8");
console.log(`Built ${outputPath} (${result.css.length} bytes)`);
