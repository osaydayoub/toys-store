import express from "express";
import multer from "multer";
import { uploadImage } from "../config/imagekit.js";
import { protect, adminOnly } from "../middleware/authMiddleware.js";

const router = express.Router();

const storage = multer.memoryStorage();
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

router.post(
  "/",
  protect,
  adminOnly,
  upload.single("image"),
  async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: "No image file provided",
        });
      }

      if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(req.file.mimetype)) {
        return res.status(415).json({ success: false, message: "Unsupported image type" });
      }
      const uploadResult = await uploadImage(
        req.file.buffer, req.file.originalname, req.file.mimetype,
      );

      res.status(201).json({
        success: true,
        data: {
          url: uploadResult.url,
          fileId: uploadResult.fileId,
          filePath: uploadResult.filePath,
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
