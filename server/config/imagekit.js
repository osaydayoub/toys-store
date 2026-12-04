import "dotenv/config";

async function request(url, options) {
  const key = process.env.IMAGEKIT_PRIVATE_KEY;
  if (!key) throw new Error("IMAGEKIT_PRIVATE_KEY is required");
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const error = new Error(`ImageKit request failed (HTTP ${response.status})`);
    error.statusCode = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

export function uploadImage(bytes, name, type, { folder, deterministic = false } = {}) {
  const body = new FormData();
  body.set("file", new Blob([bytes], { type }), name);
  body.set("fileName", name);
  body.set("folder", folder || process.env.IMAGEKIT_UPLOAD_FOLDER || "/toy-store/products");
  body.set("isPrivateFile", "false");
  if (deterministic) {
    body.set("useUniqueFileName", "false");
    body.set("overwriteFile", "false");
  }
  return request("https://upload.imagekit.io/api/v1/files/upload", { method: "POST", body });
}

export function getImageDetails(fileId) {
  return request(`https://api.imagekit.io/v1/files/${encodeURIComponent(fileId)}/details`);
}

export function deleteImage(fileId) {
  return request(`https://api.imagekit.io/v1/files/${encodeURIComponent(fileId)}`, {
    method: "DELETE",
  });
}
