import "dotenv/config";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { uploadImage } from "../config/imagekit.js";
import mongoose from "mongoose";
import Product from "../models/product.js";
import Order from "../models/order.js";

export async function inventory(products, orders, cloudName) {
  const assets = new Set();
  const counts = {
    products: 0, orders: 0, productReferences: 0, orderReferences: 0,
    otherReferences: 0, needsReview: 0,
  };

  function visit(value, counter) {
    if (!value) return;
    let url;
    try {
      url = new URL(value);
    } catch {
      counts.needsReview++;
      return;
    }
    if (url.hostname !== "res.cloudinary.com") {
      counts.otherReferences++;
      return;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        url.search || url.hash || !cloudName ||
        !url.pathname.startsWith(`/${cloudName}/image/upload/`) ||
        !/^v\d+\/.+/.test(url.pathname.slice(`/${cloudName}/image/upload/`.length))) {
      counts.needsReview++;
      return;
    }
    counts[counter]++;
    assets.add(value);
  }

  for await (const product of products) {
    counts.products++;
    for (const image of product.images ?? []) visit(image, "productReferences");
  }
  for await (const order of orders) {
    counts.orders++;
    for (const item of order.items ?? []) visit(item.image, "orderReferences");
  }
  return { counts: { ...counts, uniqueCloudinaryUrls: assets.size }, assets };
}

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifestPath = "migration-backups/imagekit-mapping.jsonl";

async function planCutover(assets) {
  const entries = (await readFile(manifestPath, "utf8")).trim().split("\n").map(JSON.parse);
  const mapping = new Map(entries.map((entry) => [entry.oldUrl, entry]));
  const base = new URL(process.env.IMAGEKIT_URL_ENDPOINT).href.replace(/\/$/, "");
  for (const oldUrl of assets) {
    const entry = mapping.get(oldUrl);
    if (!entry?.newUrl.startsWith(base + "/toy-store/migrated-cloudinary/")) {
      throw new Error("A Cloudinary URL is missing a mapping for this ImageKit endpoint");
    }
  }
  const replace = (url) => assets.has(url) ? mapping.get(url).newUrl : url;
  const changes = [];
  for (const [model, field] of [[Product, "images"], [Order, "items"]]) {
    for await (const document of model.collection.find({ [field]: { $exists: true } })) {
      const before = document[field];
      const after = field === "images" ? before.map(replace) : before.map((item) => {
        const image = replace(item.image);
        return image === item.image ? item : { ...item, image };
      });
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        changes.push({ collection: model.collection.name, field, document, after });
      }
    }
  }
  const covered = new Set(changes.flatMap(({ field, document }) =>
    field === "images" ? document.images : document.items.map((item) => item.image)));
  if ([...assets].some((url) => !covered.has(url))) {
    throw new Error("Image references changed during planning. Rerun the inventory.");
  }
  return { changes, mapping };
}

async function writeChanges(changes, rollback = false) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      for (const { collection, field, document, after } of changes) {
        const before = document[field];
        const [expected, replacement] = rollback ? [after, before] : [before, after];
        const records = mongoose.connection.db.collection(collection);
        const result = await records.updateOne(
          { _id: document._id, [field]: expected },
          { $set: { [field]: replacement } },
          { session },
        );
        if (!result.matchedCount && !await records.findOne(
          { _id: document._id, [field]: replacement }, { session, projection: { _id: 1 } },
        )) {
          throw new Error(`Concurrent change in ${collection}/${document._id}. Transaction aborted.`);
        }
      }
    }, { writeConcern: { w: "majority" } });
  } finally {
    await session.endSession();
  }
}

async function cutover(mode, assets) {
  const { changes, mapping } = await planCutover(assets);
  console.log(`Cutover plan: ${changes.length} records, ${assets.size} unique source URLs`);
  if (mode === "--plan-db" || !changes.length) return;

  for (const url of assets) {
    const { newUrl, sha256 } = mapping.get(url);
    if (hash((await verifyDelivery(newUrl)).bytes) !== sha256) {
      throw new Error("ImageKit checksum verification failed. Database update cancelled.");
    }
  }
  const path = `migration-backups/cutover-${randomUUID()}.json`;
  const backup = await open(path, "wx");
  try {
    await backup.writeFile(mongoose.mongo.BSON.EJSON.stringify({
      database: mongoose.connection.name, changes,
    }, { relaxed: false }));
    await backup.sync();
  } finally {
    await backup.close();
  }
  console.log(`Rollback backup: ${path}`);
  await writeChanges(changes);
  console.log(`Cutover committed: ${changes.length} records`);
}

async function getImage(url) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    const error = new Error(`Image download from ${new URL(url).hostname} failed (HTTP ${response.status})`);
    error.status = response.status;
    throw error;
  }
  const type = response.headers.get("content-type")?.split(";")[0];
  if (!type?.startsWith("image/")) throw new Error("Response is not an image");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Image is empty");
  return { bytes, type };
}

function verifyDelivery(url) {
  const fresh = new URL(url);
  fresh.searchParams.set("tr", "orig-true");
  fresh.searchParams.set("migration_verify", randomUUID());
  return getImage(fresh);
}

async function copyAssets(assets) {
  const endpoint = new URL(process.env.IMAGEKIT_URL_ENDPOINT);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || !process.env.IMAGEKIT_PRIVATE_KEY) {
    throw new Error("Set a valid ImageKit HTTPS endpoint and private key");
  }
  const base = endpoint.href.replace(/\/$/, "");
  const folder = "/toy-store/migrated-cloudinary";
  await mkdir("migration-backups", { recursive: true });
  const lock = await open("migration-backups/copy.lock", "wx");
  try {
    const existing = await readFile(manifestPath, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const completed = new Map(existing.split("\n").filter(Boolean).map((line) => {
      const entry = JSON.parse(line);
      return [entry.oldUrl, entry];
    }));
    const manifest = await open(manifestPath, "a");
    let index = 0;
    let failures = 0;
    try {
      for (const oldUrl of assets) {
        index++;
        try {
          const previous = completed.get(oldUrl);
          if (previous?.newUrl.startsWith(base + folder + "/")) {
            const delivered = await verifyDelivery(previous.newUrl);
            if (hash(delivered.bytes) !== previous.sha256) throw new Error("Stored checksum mismatch");
            console.log(`[${index}/${assets.size}] Already verified`);
            continue;
          }
          const source = await getImage(oldUrl);
          const sha256 = hash(source.bytes);
          const extension = source.type.split("/")[1];
          if (!/^[a-z0-9]+$/.test(extension)) throw new Error("Unsupported image content type");
          const name = `${hash(oldUrl)}.${extension}`;
          const newUrl = `${base}${folder}/${name}`;
          let uploaded;
          let delivered;
          try {
            delivered = await verifyDelivery(newUrl);
          } catch (error) {
            if (error.status !== 404) throw error;
            uploaded = await uploadImage(source.bytes, name, source.type, { folder, deterministic: true });
            delivered = await verifyDelivery(newUrl);
          }
          if (hash(delivered.bytes) !== sha256) throw new Error("ImageKit checksum mismatch");
          await manifest.appendFile(JSON.stringify({
            oldUrl, newUrl, fileId: uploaded?.fileId ?? null,
            path: `${folder}/${name}`, sha256, bytes: source.bytes.length,
          }) + "\n");
          await manifest.sync();
          console.log(`[${index}/${assets.size}] Verified`);
        } catch (error) {
          failures++;
          console.error(`[${index}/${assets.size}] ${oldUrl}: ${error.message}`);
        }
      }
    } finally {
      await manifest.close();
    }
    if (failures) throw new Error(`${failures} image(s) failed verification. Rerun to resume.`);
  } finally {
    await lock.close();
    const { unlink } = await import("node:fs/promises");
    await unlink("migration-backups/copy.lock");
  }
}

async function main() {
  const [mode, backupPath, ...extra] = process.argv.slice(2);
  if (extra.length || (mode === "--rollback" ? !backupPath : backupPath) ||
      !["--dry-run", "--copy", "--copy-one", "--plan-db", "--apply-db", "--rollback"].includes(mode)) {
    throw new Error("Usage: npm run migrate:images -- --dry-run|--copy-one|--copy|--plan-db|--apply-db|--rollback <backup>");
  }
  const { MONGO_URI, CLOUDINARY_CLOUD_NAME } = process.env;
  if (!MONGO_URI || !CLOUDINARY_CLOUD_NAME) {
    throw new Error("Set MONGO_URI and CLOUDINARY_CLOUD_NAME before running the inventory");
  }
  try {
    await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
    if (mode === "--rollback") {
      const backup = mongoose.mongo.BSON.EJSON.parse(await readFile(backupPath, "utf8"));
      if (backup.database !== mongoose.connection.name) throw new Error("Backup database does not match");
      await writeChanges(backup.changes, true);
      console.log(`Rollback complete: ${backup.changes.length} records`);
      return;
    }
    const { counts, assets } = await inventory(
      Product.find({}, { images: 1 }).lean().cursor(),
      Order.find({}, { "items.image": 1 }).lean().cursor(),
      CLOUDINARY_CLOUD_NAME,
    );
    console.log(JSON.stringify(counts, null, 2));
    if (counts.needsReview) throw new Error("Review unsupported image URLs before copying");
    if (mode === "--copy-one") await copyAssets(new Set([...assets].slice(0, 1)));
    if (mode === "--copy") await copyAssets(assets);
    if (mode === "--plan-db" || mode === "--apply-db") await cutover(mode, assets);
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.name === "MongooseServerSelectionError"
      ? "Could not connect to MongoDB. Check access and network settings."
      : error.message);
    process.exitCode = 1;
  });
}
