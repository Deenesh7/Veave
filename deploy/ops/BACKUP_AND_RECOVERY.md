 # Veave database backup and recovery

Operator guide for the MongoDB backup system (Work Package 1). Everything here runs from `backend/` on the API host as the `veave`
user. Values in `<angle brackets>` are placeholders: never paste real credentials into this file, a ticket or a chat.

**Status of this document:** the code, tests and unit files are in the repository. Nothing below has been applied to real AWS or EC2
infrastructure yet: the steps marked **[infra]** must be done, and then verified, before backups can be called production-ready.

---

## 1. Architecture

```
systemd timer (daily) ─► scripts/backup.cjs run --scheduled
                           │  1. lease lock in MongoDB (one backup at a time, on any host)
                           │  2. mongodump --archive --gzip  ─►  owner-only temp file, SHA-256 while writing
                           │  3. archive read end to end: magic number, every BSON document, every collection's end marker + CRC-64
                           │  4. upload to S3: SSE encryption, per-part SHA-256 checked by S3, If-None-Match (never overwrites)
                           │     then HEAD: size + S3 checksum + encryption compared
                           │  5. manifest.json written LAST, status VERIFIED  ─►  temp file removed
                           │  6. retention applied (GFS), interrupted uploads cleaned
                           └► failure: retried; final failure recorded (backupruns) + critical admin alert + exit 1
systemd timer (hourly) ─► scripts/backup.cjs check   ─► alert + exit 2 if the newest verified backup is too old
```

* **Format:** native `mongodump` archive, gzip. BSON is stored as BSON: ObjectId, Date, Binary, Decimal128, Int32/Int64, Timestamp,
  regular expressions, nested documents and arrays are byte-identical after restore. Indexes (including unique, sparse, partial and TTL)
  and collection options (validators, collation) are in the archive's metadata and restored by `mongorestore`.
* **Why the archive is read in full:** `mongorestore --dryRun` reads only the archive's prelude and exits 0 for truncated or corrupt
  archives (verified while building this). `src/services/backup/archiveInspector.js` streams the whole archive (constant memory) and checks
  the CRC-64 that mongodump stores for each collection.
* **Layout in S3:** `<BACKUP_S3_PREFIX>/<YYYY>/<MM>/<DD>/<backupId>/archive.gz` and `.../manifest.json`. A folder without a manifest is an
  interrupted upload: never restored, removed by retention after `BACKUP_ORPHAN_HOURS`.
* **Manifest:** backup ID, type (scheduled/manual/pre-restore), UTC created/completed times, database name and hosts (no credentials),
  format and archive version, MongoDB server and tools versions, size, SHA-256, S3 checksum and version ID, per-collection document counts,
  CRC-64 and index definitions, status, retention expiry, verification checks. No document contents.
* **Source of truth:** S3 (manifests). The `backupruns` collection is run history for alerting; it would be lost with the database.
* **Code:** `backend/src/config/backupConfig.js`, `backend/src/services/backup/*`, `backend/src/models/BackupRun.js`,
  `backend/scripts/backup.cjs`. Tests: `backend/test/backupUnits.test.js`, `backend/test/backupIntegration.test.js`.
* **No application API** reaches any of this: there is no HTTP route for backup or restore.

## 2. Configuration (backend/.env.production)

| Variable | Required | Meaning |
|---|---|---|
| `BACKUP_S3_BUCKET` | yes | Dedicated private backup bucket (recommended), or the asset bucket with a separate prefix |
| `BACKUP_S3_PREFIX` | yes | Key prefix, e.g. `database-backups`. Refused if it overlaps `S3_PREFIX` in the same bucket |
| `BACKUP_S3_SSE` | yes | `aws:kms` (recommended) or `AES256` |
| `BACKUP_S3_KMS_KEY_ID` | with aws:kms | KMS key ARN or alias for backups |
| `BACKUP_S3_REGION` | no | Defaults to `S3_REGION` / `AWS_REGION` |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_FORCE_PATH_STYLE` | no | Only for S3-compatible storage (e.g. MinIO in a test lab) |
| `BACKUP_MONGODB_URI` | no | Database to back up; defaults to `MONGODB_URI`. Its path must name the database |
| `BACKUP_TOOLS_MONGODB_URI` | no | Connection string as seen by the tools, if different (container mode) |
| `BACKUP_TOOLS_DIR` | no | Folder with `mongodump`/`mongorestore`; default: `PATH` |
| `BACKUP_TOOLS_CONTAINER` | no | Development only: run the tools with `docker exec` in this container |
| `BACKUP_WORK_DIR` | no | Temp space for one archive (needs ~1× compressed DB size free). Default: OS temp dir. On EC2 point it at the data volume, not a small tmpfs |
| `BACKUP_RETENTION_DAILY` / `_WEEKLY` / `_MONTHLY` | no | 14 / 8 / 6 |
| `BACKUP_RETENTION_MANUAL_DAYS` | no | 30: minimum life of manual and pre-restore backups |
| `BACKUP_RETENTION_ENFORCE` | no | `true`: prune after each successful backup |
| `BACKUP_ORPHAN_HOURS` | no | 24: age after which an interrupted upload is removed |
| `BACKUP_MAX_AGE_HOURS` | no | 26: freshness alert threshold |
| `BACKUP_RETRY_ATTEMPTS` / `BACKUP_RETRY_DELAY_MS` | no | 3 / 30000 (delay grows per attempt) |
| `BACKUP_LOCK_LEASE_MS` | no | 600000 (renewed every third of it) |
| `BACKUP_DUMP_TIMEOUT_MS` / `BACKUP_RESTORE_TIMEOUT_MS` | no | 6 h each |
| `BACKUP_MULTIPART_PART_MB` | no | 64 (minimum 5) |
| `BACKUP_OPLOG` | no | `true` only on a replica set: point-in-time-consistent dump (`--oplog`, whole instance) |
| `BACKUP_SAMPLE_PER_COLLECTION` | no | 25: documents per collection compared byte for byte after a restore |
| `BACKUP_RESTORE_MONGODB_URI` | for restores | Server to restore INTO (no database in the path needed) |
| `BACKUP_RESTORE_TOOLS_MONGODB_URI` | no | Same, as seen by the tools |
| `BACKUP_PROTECTED_DATABASES` | no | Extra databases a restore may never target (the live database, `admin`, `local`, `config` are always protected) |
| `BACKUP_REQUIRED_COLLECTIONS` | no | Collections that must exist after a restore, e.g. `users,projects,credittransactions` |

**Credentials:** the backup uses the same `MONGODB_URI` user as the API (read access to the database is enough for `mongodump`; the
restore user needs write access to the *target* database only). The connection string is never put on a command line: it goes into an
owner-only temporary YAML file passed with `--config` and deleted afterwards. AWS credentials come from the instance role only.

## 3. Infrastructure setup [infra] — BLOCKED until done and verified

### 3.1 MongoDB Database Tools on the host
Install `mongodb-database-tools` (100.x, matching the server's supported range; 100.19.1 was used in testing) from MongoDB's package
repository so `mongodump --version` works for the `veave` user, or set `BACKUP_TOOLS_DIR`. Check: `npm run backup -- list` runs and
`mongodump --version` prints `100.`.

### 3.2 Backup bucket (dedicated, private)
```bash
aws s3api create-bucket --bucket <backup-bucket> --region <region> --create-bucket-configuration LocationConstraint=<region>
aws s3api put-public-access-block --bucket <backup-bucket> --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-versioning --bucket <backup-bucket> --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket <backup-bucket> --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms","KMSMasterKeyID":"<kms-key-arn>"},"BucketKeyEnabled":true}]}'
aws s3api put-bucket-ownership-controls --bucket <backup-bucket> --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
```
Lifecycle (safety net under the application's own retention: removes unfinished multipart uploads, and keeps deleted/overwritten versions
for 30 days so a mistaken prune can be undone):
```json
{ "Rules": [
  { "ID": "abort-incomplete-uploads", "Status": "Enabled", "Filter": { "Prefix": "<prefix>/" }, "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 2 } },
  { "ID": "expire-noncurrent-versions", "Status": "Enabled", "Filter": { "Prefix": "<prefix>/" }, "NoncurrentVersionExpiration": { "NoncurrentDays": 30 } }
] }
```
```bash
aws s3api put-bucket-lifecycle-configuration --bucket <backup-bucket> --lifecycle-configuration file://lifecycle.json
```
Optional, stronger: S3 Object Lock (governance mode, e.g. 7 days) on a new bucket protects backups even from a compromised host role.
Optional: replicate the bucket to a second region (Cross-Region Replication) for region loss.

Bucket policy: deny any non-TLS access (`aws:SecureTransport = false`) and deny `s3:PutObject` without server-side encryption.

### 3.3 IAM — use the EC2 instance role, no access keys
`backend/.env.production` currently contains static AWS access keys (production audit finding F-INF3). Backups must not add to that.
Attach an instance profile to the EC2 instance with this least-privilege policy (plus the asset-bucket permissions the API already needs),
then remove the static keys from the env file in a separate, approved change.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "BackupObjects", "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
      "Resource": "arn:aws:s3:::<backup-bucket>/<prefix>/*" },
    { "Sid": "BackupRetentionDelete", "Effect": "Allow",
      "Action": ["s3:DeleteObject"],
      "Resource": "arn:aws:s3:::<backup-bucket>/<prefix>/*" },
    { "Sid": "BackupList", "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:ListBucketMultipartUploads"],
      "Resource": "arn:aws:s3:::<backup-bucket>",
      "Condition": { "StringLike": { "s3:prefix": ["<prefix>/*"] } } },
    { "Sid": "BackupKms", "Effect": "Allow",
      "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
      "Resource": "<kms-key-arn>" }
  ]
}
```
* Upload: `PutObject` (+ multipart parts), `AbortMultipartUpload`. Read: `GetObject(Version)`. List: `ListBucket` on the prefix.
* Delete (`DeleteObject`) is needed only for retention. With versioning on, it leaves a delete marker; the old version stays for 30 days.
  `s3:DeleteObjectVersion` is deliberately NOT granted: the host cannot destroy versions.
* Check: `aws sts get-caller-identity` on the host shows the role; `npm run backup -- list` works with the access keys removed from the env.

### 3.4 Scheduling (systemd)
Files: `deploy/ops/veave-backup.service`, `veave-backup.timer`, `veave-backup-check.service`, `veave-backup-check.timer`.
```bash
sudo cp deploy/ops/veave-backup*.service deploy/ops/veave-backup*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now veave-backup.timer veave-backup-check.timer
systemctl list-timers 'veave-backup*'
```
* Daily at 02:15 UTC (+ up to 10 min random delay); `Persistent=true` runs a missed backup after downtime.
* Why systemd and not a timer inside the API: it runs even when the API is down or restarting, it is not duplicated when the API runs
  more than one process, and its logs and exit status are in journald. The MongoDB lease lock still prevents overlap if two hosts run the
  timer; a second scheduled run on the same UTC day is skipped once one is VERIFIED.
* Exit code 3 (another backup holds the lock) is treated as success by the unit.
* Logs: `journalctl -u veave-backup.service`. To page someone on failure, add an `OnFailure=` unit (email, Slack or SNS) — the script
  already raises a critical in-app admin alert, which is not enough on its own (see the production audit, F-MON1).

### 3.5 First run checklist (record the results)
1. `npm run backup -- run` → exit 0, prints a backupId with status VERIFIED.
2. `npm run backup -- list` shows it; `aws s3api head-object` on the archive shows `ServerSideEncryption` and a `VersionId`.
3. `npm run backup -- verify <backupId>` → VERIFIED.
4. Isolated restore drill into a scratch server (section 5) → report status VERIFIED. **Record the time taken: it is the measured RTO input.**
5. `npm run backup -- check` → exit 0.

## 4. Commands

```bash
npm run backup -- run                    # manual backup now (retained BACKUP_RETENTION_MANUAL_DAYS)
npm run backup -- run --scheduled        # what the timer runs
npm run backup -- list                   # catalogue: verified backups, invalid manifests, interrupted uploads
npm run backup -- verify <backupId>      # download + SHA-256 + full archive check + manifest comparison
npm run backup -- prune                  # retention report only
npm run backup -- prune --apply          # apply retention
npm run backup -- check                  # freshness: exit 2 + alert if too old
npm run backup -- restore --backup-id <id> --target-db <new_db> [--allow-unverified]
npm run backup -- verify-restore --backup-id <id> --target-db <db>
npm run backup -- recover-production --backup-id <id> --target-db <new_db> --confirm-target <new_db> --approved-by "<name>" --maintenance-window "<window>"
```
Exit codes: 0 success, 1 failure, 2 backup out of date, 3 skipped (lock held).

## 5. Isolated restore (Mode A, the default)

Used for restore drills, forensics, and as step 1 of any recovery.

```bash
export BACKUP_RESTORE_MONGODB_URI='<mongodb://user:password@scratch-host:27017>'   # a scratch server for drills
npm run backup -- list
npm run backup -- restore --backup-id <backupId> --target-db veave_restore_<yyyymmdd>
```
What it does, and refuses:
* refuses an invalid or unknown backup ID, a missing manifest (interrupted upload), an invalid manifest, an UNVERIFIED backup (unless
  `--allow-unverified`, isolated mode only, for forensics; the archive is still checksum-verified);
* downloads to an owner-only temp file and refuses on any size or SHA-256 mismatch, or if the archive is incomplete/corrupt or differs
  from the manifest;
* refuses if the target server is an older major MongoDB version than the source, or `mongorestore` is a different major tools version;
* refuses if the target database is the live database, `admin`/`local`/`config`, listed in `BACKUP_PROTECTED_DATABASES`, or **already
  exists with any collection** (checked before the download and again right before writing);
* runs `mongorestore` with namespace remapping into the new database, **no `--drop`**, `--stopOnError`;
* then verifies: collection list, exact document counts, every index definition (name, key, unique, sparse, partial filter, TTL),
  `BACKUP_REQUIRED_COLLECTIONS`, and up to `BACKUP_SAMPLE_PER_COLLECTION` documents per collection **byte for byte** against the archive;
  lists the application's collections the backup does not contain (normal for never-written collections; review them).
* Prints a JSON report. Only `"status": "VERIFIED"` is a successful restore.
* If a restore is interrupted, the command fails and says the target database is incomplete. It is never reused (a second run refuses the
  non-empty target). Review it, then drop it by hand (`db.getSiblingDB('<target>').dropDatabase()`) — no tool ever drops a database.

## 6. Production recovery (Mode B, restricted)

Never run from the application, never by one person alone. The live database is never overwritten: the backup is restored into a NEW
database, verified twice, and the API is switched to it. Rolling back is switching back.

**Preconditions:** an incident ticket; an approved maintenance window; two operators (A runs, B verifies); a VERIFIED backup chosen by
its `createdAt` (newest before the incident); free disk on the MongoDB host for a second copy of the database.

1. **Announce and freeze writes.** Put the site in maintenance (stop the API: `sudo systemctl stop veave-backend`). Stop the backup timer
   during the window: `sudo systemctl stop veave-backup.timer`.
2. **Operator A — restore with gates** (takes a fresh verified `pre-restore` backup of the current live database first, then restores
   into the new database and verifies it):
   ```bash
   export BACKUP_RESTORE_MONGODB_URI='<mongodb://restore-user:password@production-mongo:27017>'
   npm run backup -- recover-production --backup-id <backupId> --target-db veave_recovered_<yyyymmdd> \
     --confirm-target veave_recovered_<yyyymmdd> --approved-by "<approver name>" --maintenance-window "<date, start-end UTC>"
   ```
   Save the JSON report (it names the `preRestoreBackupId`). Stop here if it is not VERIFIED.
3. **Operator B — independent verification:**
   ```bash
   npm run backup -- verify-restore --backup-id <backupId> --target-db veave_recovered_<yyyymmdd>
   ```
   Also spot-check by hand: newest users, projects and credit transactions look right for the chosen time.
4. **Cutover:** in `backend/.env.production` change only the database name in `MONGODB_URI` from `<live_db>` to
   `veave_recovered_<yyyymmdd>` (keep a copy of the old line). Start the API: `sudo systemctl start veave-backend`. Check `/readyz`,
   log in, open a project, and watch the logs for 15 minutes.
5. **Rollback plan:** if anything is wrong, stop the API, put the old database name back, start the API. The old database was never
   modified. The `pre-restore` backup is a second safety net.
6. **After:** re-enable the backup timer (`sudo systemctl start veave-backup.timer`); run `npm run backup -- run` so the new live database
   has a backup; add the old database to `BACKUP_PROTECTED_DATABASES` and keep it until the incident review says it can go (dropping it
   is a manual, separately approved step). Note: data written between the backup and the incident is not in the restored database; the
   pre-restore backup holds it for manual recovery.
7. **S3 assets:** project files and images are stored in S3 by content hash and are not part of the database backup. A restored
   database references them by key; keep asset-bucket versioning on and never bulk-delete asset objects, or restored projects lose files.

## 7. Retention

Grandfather-father-son by UTC calendar: the newest verified backup of each of the last 14 days, 8 ISO weeks and 6 months is kept. Also
always kept: the newest verified backup (whatever its age), any backup before its own `retainUntil` (scheduled: +14 days, manual and
pre-restore: +30 days), and anything not VERIFIED. A verified backup is deleted only if a newer verified backup exists, so retention can
never remove the only one. Deletion removes the manifest first, then the archive; with versioning both remain recoverable for 30 days.
`prune` without `--apply` shows the plan.

## 8. Failure handling

| Failure | What happens |
|---|---|
| mongodump fails, is killed or times out | Attempt fails (a stopped tool is a failure even if `docker exec` exits 0); retried; temp files removed |
| Archive damaged / truncated | Detected by the full archive read (CRC-64, end markers); never uploaded; retried |
| S3 throttling / 5xx / network | Retried with growing delay; a failed multipart upload is aborted |
| S3 access denied, missing bucket, bad config | Not retried; fails at once with the reason |
| Upload does not match (size, checksum, encryption) | Not marked VERIFIED; no manifest; retried |
| Process killed mid-backup | Lock lease expires; next run takes over, removes stale temp folders; interrupted upload pruned after 24 h; S3 lifecycle aborts multipart uploads after 2 days |
| Two backups at once | Second one exits 3 (skipped) |
| Final failure | `backupruns` record FAILED with the error, critical admin notification (one per day), exit 1 → systemd marks the unit failed |
| No backup for > `BACKUP_MAX_AGE_HOURS` | Hourly check exits 2 and raises a critical admin notification |

## 9. Monitoring and alerting

* In-app: admin notifications "Database backup failed" and "Database backup is out of date" (severity critical).
* journald: `journalctl -u veave-backup.service -u veave-backup-check.service`.
* Exit codes for any external monitor; `systemctl --failed`.
* **Gap:** there is no external paging yet (production audit F-MON1). Until there is, add `OnFailure=` to both units, or have an external
  uptime/cron monitor run `npm run backup -- check`.

## 10. Recovery objectives (targets, not measured guarantees)

| Objective | Target | What achieves it | What would break it |
|---|---|---|---|
| **RPO** (data loss) | ≤ 24 h | Daily verified backup + hourly freshness alert (fires at 26 h) | A failed backup nobody acts on; a standalone MongoDB (no oplog) |
| **RTO** (time to restore service) | ≤ 4 h | Tools pre-installed, runbook above, restore into a new DB on the same host, measured drills | Untested runbook; a DB larger than the drill showed; no spare disk |

* RTO ≈ download time (archive size ÷ bandwidth) + `mongorestore` time + verification + cutover (~30 min). It must be **measured** with a
  drill on a copy of production-sized data (checklist step 3.5.4) and re-measured quarterly. Not measured yet.
* Better RPO needs MongoDB as a replica set (then `BACKUP_OPLOG=true` for consistent dumps, and continuous oplog archiving or a managed
  service such as Atlas with point-in-time restore), or more frequent backups (the timer can run several times a day; only the first
  scheduled run per UTC day is deduplicated, so use `run` without `--scheduled` for extra intra-day runs).
* The current production MongoDB appears to be self-hosted on the same host (production audit). Losing the instance loses the database:
  off-host S3 backups are the only copy. Cross-region replication of the backup bucket protects against region loss.

## 11. Responsibilities

* **On-call operator:** watch backup alerts daily; act on any failure the same day; run `check` after infrastructure changes.
* **Monthly:** `npm run backup -- verify <latest>`; quarterly: full isolated restore drill with timing, recorded in the ops log.
* **Change control:** production recovery (section 6) needs an approver; dropping any database or changing retention needs approval.
* **Security:** never copy archives to laptops; restore drills use a scratch server, which is wiped afterwards; never disable bucket
  encryption, versioning or public-access blocking.

## 12. Migration from the old scripts

* `npm run dump:db` (`scripts/dump-db.cjs`) is now marked as a **lossy JSON export for inspection**, not a backup. Its output under `dump/`
  is untouched and not deleted.
* `npm run restore:db` (`scripts/restore-db.cjs`) **deletes every document of each collection** before loading JSON and guesses types from
  field names. It now refuses to run unless the target database is named with `--i-understand-this-deletes-data=<db>`, and never with
  `NODE_ENV=production`. Do not use it for recovery.
* Old JSON exports cannot be converted into verified backups (their BSON types are already lost). To keep one as a historical record, load
  it into a disposable development database with the legacy script, review it, and take a new backup from there if needed.
* No automatic migration of production data is performed.
