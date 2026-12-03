import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import { config } from "./config";
import type { Db } from "./db";
import { errorHandler, notFound } from "./http";
import { makeAuth } from "./middleware/auth";
import type { PushSender } from "./services/notifier";
import type { PhotoStorage } from "./storage/photoStorage";
import { attendanceRouter } from "./routes/attendance";
import { authRouter } from "./routes/auth";
import { catalogRouter } from "./routes/catalog";
import { internalRouter } from "./routes/internal";
import { leaderboardRouter } from "./routes/leaderboard";
import { pointsRouter } from "./routes/points";
import { pushRouter } from "./routes/push";
import { redemptionsRouter } from "./routes/redemptions";
import { reportsRouter } from "./routes/reports";
import { siteRouter } from "./routes/site";

export function createApp(deps: { db: Db; loginMaxAttempts?: number; now?: () => Date; push?: PushSender | null; storage?: PhotoStorage | null }) {
  const { db, loginMaxAttempts = 10, now = () => new Date(), push = null, storage = null } = deps;
  const auth = makeAuth(db);
  const app = express();

  if (config.TRUST_PROXY > 0) app.set("trust proxy", config.TRUST_PROXY);
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(cors({ origin: config.CORS_ORIGIN.split(",").map((s) => s.trim()), credentials: true }));
  app.use(express.json({ limit: "100kb" }));
  app.use(cookieParser());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.use("/auth", authRouter(db, auth, { loginMaxAttempts }));
  app.use("/attendance", attendanceRouter(db, auth, now));
  app.use("/internal", internalRouter(db, push, now));
  app.use("/reports", reportsRouter(db, auth, storage, now));
  app.use("/points", pointsRouter(db, auth, now));
  app.use("/leaderboard", leaderboardRouter(db, auth, now));
  app.use("/redemptions", redemptionsRouter(db, auth, push, now));
  app.use("/push", pushRouter(db, auth, push));
  app.use(siteRouter(db, auth));
  app.use(catalogRouter(db, auth)); // harus terakhir: router ini memasang auth untuk semua path yang sampai ke sini

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
