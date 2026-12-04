const profiles = {
  thumbnail: [160, 320],
  card: [320, 640, 960],
  gallery: [480, 768, 960],
};

export function cloudinaryImage(src, profile, sizes) {
  const widths = profiles[profile];
  if (!widths || !src) return { src: src || undefined };

  try {
    const endpoint = new URL(import.meta.env.VITE_IMAGEKIT_URL_ENDPOINT || "https://ik.imagekit.io");
    const image = new URL(src);
    const prefix = endpoint.pathname.replace(/\/$/, "") + "/";
    if (image.origin === endpoint.origin && image.pathname.startsWith(prefix) &&
        !image.search && !image.pathname.split("/").some((part) => part.startsWith("tr:"))) {
      const url = (width) => {
        const variant = new URL(image);
        variant.searchParams.set("tr", `w-${width},c-at_max`);
        return variant.href;
      };
      return { src: url(widths[0]), srcSet: widths.map((w) => `${url(w)} ${w}w`).join(", "), sizes };
    }
  } catch {
    // Relative URLs continue through the existing fallback.
  }

  // Uploads use versioned delivery URLs. Leave signed or already transformed URLs alone.
  const match = typeof src === "string" && src.match(
    /^(https?:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(v\d+\/.+)$/,
  );
  if (!match) return { src: src || undefined };

  const url = (width) => `${match[1]}f_auto,q_auto,c_limit,w_${width}/${match[2]}`;

  return {
    src: url(widths[0]),
    srcSet: widths.map((width) => `${url(width)} ${width}w`).join(", "),
    sizes,
  };
}
