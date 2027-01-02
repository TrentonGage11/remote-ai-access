import "dotenv/config";
import { extractAppStateArchive, inspectAppStateArchive } from "./app-state-backup.js";

// Usage: node src/app-state-restore.js check <backup>
//        node src/app-state-restore.js extract <backup> <new-folder>
// The key comes from WORKSPACE_BACKUP_ENCRYPTION_KEY, never from an argument.

const [action, file, target, ...extra] = process.argv.slice(2);
const passphrase = String(process.env.WORKSPACE_BACKUP_ENCRYPTION_KEY || "").trim();

try {
  const valid = file && !extra.length && ((action === "check" && !target) || (action === "extract" && target));
  if (!valid) throw new Error("Use: app-state-restore.js check <backup> | extract <backup> <new-folder>");
  if (!passphrase) throw new Error("Set WORKSPACE_BACKUP_ENCRYPTION_KEY to the key the backup was made with");
  const result = action === "check"
    ? await inspectAppStateArchive(file, { passphrase })
    : await extractAppStateArchive(file, target, { passphrase });
  console.log(`Backup made ${result.createdAt}: ${result.files.length} file(s)`);
  for (const item of result.files) console.log(`  ${item.name} (${item.size} bytes)`);
  for (const item of result.omitted) console.log(`Not in this backup, over the size limit: ${item.name} (${item.size} bytes)`);
  for (const name of result.damaged) console.log(`Already damaged or missing when it was backed up: ${name}`);
  for (const note of result.notes || []) console.log(note);
  if (action === "extract") console.log(`Extracted to ${target}. Live data was not changed.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
