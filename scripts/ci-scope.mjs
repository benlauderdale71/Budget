import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export function classify(paths, mode = "auto") {
  const result = { web: false, api: false, domain: false, container: false, security: false, native: false };
  const full = () => Object.assign(result, {web:true, api:true, domain:true, container:true, security:true, native:true});
  if (mode === "full" || paths === null) { full(); return result; }
  if (mode === "security") { result.security = true; return result; }
  for (const path of paths) {
    if (/^(docs\/|AGENTS\.md$|README\.md$|LICENSE(?:\.|$))/.test(path) || /^(ios|android)\/README\.md$/.test(path)) continue;
    if (/^(?:.*\/)?package(?:-lock)?\.json$/.test(path) || /^(?:\.npmrc|\.github\/workflows\/|\.github\/scripts\/|scripts\/ci-scope)/.test(path)) { full(); continue; }
    if (/^(Dockerfile$|\.dockerignore$|docker\/)/.test(path)) { full(); continue; }
    if (/^apps\/web\//.test(path)) { result.web = true; continue; }
    if (/^(apps\/api\/|packages\/|scripts\/)/.test(path)) {
      result.web = result.api = result.domain = true; continue;
    }
    if (/^(ios\/|android\/)/.test(path)) { result.native = true; continue; }
    full();
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2] ?? "auto";
  let paths = [];
  if (mode === "auto") {
    try {
      paths = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD"], {encoding:"utf8", maxBuffer: 16 * 1024 * 1024}).split("\0").filter(Boolean);
    } catch { paths = null; }
  }
  const result = classify(paths, mode);
  for (const [key, value] of Object.entries(result)) console.log(key + "=" + value);
}
