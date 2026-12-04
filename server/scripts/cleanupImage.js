import "dotenv/config";
import mongoose from "mongoose";
import Product from "../models/product.js";
import Order from "../models/order.js";
import { deleteImage, getImageDetails } from "../config/imagekit.js";

function matchesPath(value, asset) {
  if (!value) return false;
  try {
    const url = new URL(value);
    const pathname = url.pathname.split("/").filter((part) => !part.startsWith("tr:")).join("/");
    return url.origin === asset.origin &&
      decodeURIComponent(pathname) === decodeURIComponent(asset.pathname);
  } catch {
    return false;
  }
}

async function main() {
  const [fileId, mode, ...extra] = process.argv.slice(2);
  if (!/^[a-f0-9]{24}$/i.test(fileId ?? "") || extra.length ||
      (mode && mode !== "--delete-during-maintenance")) {
    throw new Error("Usage: npm run cleanup:image -- <fileId> [--delete-during-maintenance]");
  }
  const file = await getImageDetails(fileId);
  const endpoint = new URL(process.env.IMAGEKIT_URL_ENDPOINT);
  const base = endpoint.href.replace(/\/$/, "");
  const folder = (process.env.IMAGEKIT_UPLOAD_FOLDER || "/toy-store/products").replace(/\/$/, "");
  if (!file.filePath?.startsWith(folder + "/")) {
    throw new Error("Only files under the app upload folder are eligible for cleanup");
  }
  const asset = new URL(base + file.filePath);
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
  try {
    for await (const product of Product.find({}, { images: 1 }).lean().cursor()) {
      if (product.images?.some((url) => matchesPath(url, asset))) {
        throw new Error("A product still references this file");
      }
    }
    for await (const order of Order.find({}, { "items.image": 1 }).lean().cursor()) {
      if (order.items?.some((item) => matchesPath(item.image, asset))) {
        throw new Error("An order still references this file");
      }
    }
    if (mode === "--delete-during-maintenance") {
      // Suspend other catalog and checkout writes before running this command.
      await deleteImage(fileId);
      console.log("Unreferenced ImageKit upload deleted");
    } else {
      console.log("No product or order references found. Run deletion only while catalog and checkout writes are paused.");
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(error.name === "MongooseServerSelectionError" ? "Could not connect to MongoDB" : error.message);
  process.exitCode = 1;
});
