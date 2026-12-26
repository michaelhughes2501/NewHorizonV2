// Vercel Function for every /api/* request (see vercel.json rewrites).
// The Express app in server.ts handles routing; the built client is served by Vercel's CDN.
import app from "../server.ts";

export default app;
