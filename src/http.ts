import type { NextFunction, Request, RequestHandler, Response } from "express";
import { MulterError } from "multer";
import { ZodError } from "zod";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: "Endpoint tidak ditemukan" });
};

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) {
    return res.status(400).json({
      error: "Input tidak valid",
      details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  if (err instanceof MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "Ukuran foto terlalu besar", code: "PHOTO_TOO_LARGE" });
    return res.status(400).json({ error: "Upload tidak valid", code: "INVALID_UPLOAD" });
  }
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  // body JSON rusak, dll. dari body-parser
  const status = (err as { status?: number })?.status;
  if (status && status >= 400 && status < 500) {
    return res.status(status).json({ error: "Request tidak valid" });
  }
  console.error(err);
  return res.status(500).json({ error: "Terjadi kesalahan pada server" });
}
