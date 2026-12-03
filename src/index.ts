// Titik masuk Express untuk Vercel (zero-config: file ini mengekspor app Express).
// Untuk menjalankan di komputer sendiri pakai src/local.ts (npm run dev).
import type express from "express";
import { createApp } from "./app";
import { createRuntimeDeps } from "./bootstrap";

const app: express.Express = createApp(createRuntimeDeps());

export default app;
