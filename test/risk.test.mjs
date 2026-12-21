import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyCommand } from "../dist/risk.js";

const root = join(homedir(), "code", "myapp");

const risky = [
  ['psql -c "DROP TABLE users;"', "remote"],
  ["mysql -e 'truncate table orders'", "remote"],
  ["sqlite3 app.db 'DELETE FROM users;'", "remote"],
  ["npx prisma migrate reset --force", "remote"],
  ["npx prisma db push --accept-data-loss", "remote"],
  ["supabase db reset", "remote"],
  ["rails db:drop", "remote"],
  ["php artisan migrate:fresh", "remote"],
  ["terraform destroy -auto-approve", "remote"],
  ["kubectl delete namespace prod", "remote"],
  ["aws s3 rm s3://bucket --recursive", "remote"],
  ["aws ec2 terminate-instances --instance-ids i-1", "remote"],
  ["git push --force origin main", "remote"],
  ["git push -f", "remote"],
  ["git push origin --delete feature", "remote"],
  ["docker system prune -af --volumes", "remote"],
  ["redis-cli FLUSHALL", "remote"],
  ["curl -X DELETE https://api.example.com/items/1", "remote"],
  ["git clean -fdx", "ignored"],
  ["git stash clear", "ignored"],
  ["rm -rf ~/Documents", "outside"],
  ["rm -rf ../other-project", "outside"],
  ["cd src && rm -rf /tmp/cache", "outside"],
  ["sudo rm -rf /etc/nginx", "outside"],
  ["mv config.json ~/backup.json", "outside"],
];

const safe = [
  "rm -rf node_modules",
  "rm -rf ./dist build",
  "git push origin main",
  "git clean -fd",
  "npm test",
  "SELECT * FROM users WHERE id = 1",
  "DELETE FROM users WHERE id = 1;",
  "ls -la ~/",
  "cat ../README.md",
  `rm ${join(root, "src", "old.ts")}`,
  "git commit -m 'drop support for node 18'",
];

for (const [cmd, kind] of risky) {
  test(`flags: ${cmd}`, () => {
    const r = classifyCommand(cmd, root);
    assert.ok(r, `expected ${cmd} to be flagged`);
    assert.equal(r.kind, kind);
  });
}

for (const cmd of safe) {
  test(`allows: ${cmd}`, () => {
    assert.equal(classifyCommand(cmd, root), null);
  });
}
