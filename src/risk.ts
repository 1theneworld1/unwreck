import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import { canonicalPath } from "./paths.js";

export interface Risk {
  /**
   * remote: changes a database, cloud or remote repo. outside: touches files outside the project.
   * git: removes data inside .git (stashes, reflog). ignored: deletes gitignored files, which
   * unwreck then saves with a deep snapshot.
   */
  kind: "remote" | "outside" | "git" | "ignored";
  reason: string;
}

interface Rule {
  kind: Risk["kind"];
  re: RegExp;
  reason: string;
}

const RULES: Rule[] = [
  // Databases
  {
    kind: "remote",
    re: /\bdrop\s+(table|database|schema|index|view)\b/i,
    reason: "drops a database object",
  },
  { kind: "remote", re: /\btruncate\s+(table\s+)?[`"\w]/i, reason: "truncates a database table" },
  {
    kind: "remote",
    re: /\bdelete\s+from\s+[`"\w.]+\s*(;|$|["'])/i,
    reason: "deletes every row of a table",
  },
  { kind: "remote", re: /\bdropdb\b/, reason: "drops a PostgreSQL database" },
  { kind: "remote", re: /\b(flushall|flushdb)\b/i, reason: "wipes a Redis database" },
  { kind: "remote", re: /\bdropDatabase\s*\(/, reason: "drops a MongoDB database" },
  {
    kind: "remote",
    re: /\bprisma\s+(migrate\s+reset|db\s+push\b[^\n]*--(force-reset|accept-data-loss))/,
    reason: "resets or force-pushes a Prisma database",
  },
  {
    kind: "remote",
    re: /\bdrizzle-kit\s+push\b[^\n]*--force/,
    reason: "force-pushes a Drizzle schema",
  },
  { kind: "remote", re: /\bsupabase\s+db\s+reset\b/, reason: "resets a Supabase database" },
  {
    kind: "remote",
    re: /\b(rails|rake)\s+db:(drop|reset|schema:load)\b/,
    reason: "drops or resets a Rails database",
  },
  { kind: "remote", re: /\bmanage\.py\s+(flush|reset_db)\b/, reason: "wipes a Django database" },
  {
    kind: "remote",
    re: /\bartisan\s+(migrate:(fresh|reset|refresh)|db:wipe)\b/,
    reason: "wipes a Laravel database",
  },
  // Infrastructure and cloud
  {
    kind: "remote",
    re: /\bterraform\s+(destroy|apply\b[^\n]*-destroy)\b/,
    reason: "destroys Terraform-managed infrastructure",
  },
  { kind: "remote", re: /\bpulumi\s+destroy\b/, reason: "destroys Pulumi-managed infrastructure" },
  { kind: "remote", re: /\bkubectl\s+delete\b/, reason: "deletes Kubernetes resources" },
  { kind: "remote", re: /\bhelm\s+(uninstall|delete)\b/, reason: "uninstalls a Helm release" },
  {
    kind: "remote",
    re: /\baws\s+s3\s+(rm|rb)\b|\baws\s+s3\s+sync\b[^\n]*--delete/,
    reason: "deletes S3 data",
  },
  {
    kind: "remote",
    re: /\baws\s+\S+\s+(delete|terminate|remove)-\S+/,
    reason: "deletes AWS resources",
  },
  {
    kind: "remote",
    re: /\bgcloud\b[^\n]*\s(delete|remove)\b/,
    reason: "deletes Google Cloud resources",
  },
  { kind: "remote", re: /\bgsutil\s+(-m\s+)?(rm|rb)\b/, reason: "deletes Cloud Storage data" },
  { kind: "remote", re: /\baz\b[^\n]*\sdelete\b/, reason: "deletes Azure resources" },
  {
    kind: "remote",
    re: /\b(fly|flyctl)\s+(apps\s+destroy|destroy|volumes\s+(destroy|delete))\b/,
    reason: "destroys a Fly.io app or volume",
  },
  { kind: "remote", re: /\bvercel\s+(rm|remove)\b/, reason: "removes a Vercel deployment" },
  {
    kind: "remote",
    re: /\bdocker\s+(volume\s+(rm|prune)|system\s+prune)\b/,
    reason: "deletes Docker volumes",
  },
  {
    kind: "remote",
    re: /\bcurl\b[^\n]*(-X\s*DELETE|--request\s+DELETE)\b/i,
    reason: "sends an HTTP DELETE",
  },
  // Remote git
  {
    kind: "remote",
    re: /\bgit\s+push\b[^\n]*(\s-f\b|--force\b|--force-with-lease\b|\s\+\S)/,
    reason: "force-pushes to a remote",
  },
  {
    kind: "remote",
    re: /\bgit\s+push\b[^\n]*(--delete\b|\s:\S)/,
    reason: "deletes a remote branch",
  },
  { kind: "remote", re: /\bgh\s+repo\s+delete\b/, reason: "deletes a GitHub repository" },
  // Gitignored files: unwreck takes a deep snapshot first
  {
    kind: "ignored",
    re: /\bgit\s+clean\b[^\n]*-[a-zA-Z]*x/,
    reason: "deletes gitignored files (unwreck saved them first)",
  },
  // Data inside .git that unwreck does not snapshot
  {
    kind: "git",
    re: /\bgit\s+stash\s+(drop|clear)\b/,
    reason: "drops git stashes, which live in .git and are not snapshotted",
  },
  {
    kind: "git",
    re: /\bgit\s+(reflog\s+expire|gc\b[^\n]*--prune=now)/,
    reason: "removes git history that unwreck does not snapshot",
  },
];

const WRITE_CMDS = /(^|[;&|(]\s*|\bsudo\s+)(rm|rmdir|mv|cp|dd|truncate|shred|chmod|chown|ln)\s/;

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  return p;
}

/**
 * Look for path arguments of file-changing commands (rm, mv, ...) that point outside the project.
 * Heuristic: it reads simple words, not full shell syntax.
 */
function outsideTargets(command: string, root: string, cwd: string): string[] {
  const hits: string[] = [];
  for (const rawSegment of command.split(/&&|\|\||;|\|/)) {
    const segment = rawSegment.trim();
    const m = segment.match(WRITE_CMDS);
    if (!m) continue;
    const words = segment
      .slice((m.index ?? 0) + m[0].length)
      .trim()
      .split(/\s+/);
    for (const raw of words) {
      const w = raw.replace(/^["']|["']$/g, "");
      if (!w || w.startsWith("-") || w.includes("$(") || w.startsWith("$")) continue;
      if (!(isAbsolute(w) || w.startsWith("~") || w.startsWith(".."))) continue;
      const abs = canonicalPath(resolve(cwd, expandHome(w)));
      const rel = relative(canonicalPath(root), abs);
      if (rel.startsWith("..") || isAbsolute(rel)) hits.push(w);
    }
  }
  return hits;
}

export function classifyCommand(command: string, root: string, cwd: string = root): Risk | null {
  for (const rule of RULES) {
    if (rule.re.test(command)) return { kind: rule.kind, reason: rule.reason };
  }
  const outside = outsideTargets(command, root, cwd);
  if (outside.length > 0) {
    return {
      kind: "outside",
      reason: `changes files outside this project (${outside.slice(0, 3).join(", ")})`,
    };
  }
  return null;
}

const DELETE_CMDS = /(^|\bsudo\s+)(rm|rmdir|shred|truncate)\s/;

/**
 * Paths inside the project that a simple rm/rmdir/shred/truncate command would delete, relative to
 * the project root. Heuristic: plain words only, no globs or variables.
 */
export function deletionTargets(command: string, root: string, cwd: string = root): string[] {
  const out: string[] = [];
  for (const rawSegment of command.split(/&&|\|\||;|\|/)) {
    const segment = rawSegment.trim();
    const m = segment.match(DELETE_CMDS);
    if (!m) continue;
    const words = segment
      .slice((m.index ?? 0) + m[0].length)
      .trim()
      .split(/\s+/);
    for (const raw of words) {
      const w = raw.replace(/^["']|["']$/g, "");
      if (!w || w.startsWith("-") || w.includes("$") || /[*?[\]{}]/.test(w)) continue;
      const abs = canonicalPath(resolve(cwd, expandHome(w)));
      const rel = relative(canonicalPath(root), abs);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
      out.push(rel.split("\\").join("/"));
    }
  }
  return out;
}
